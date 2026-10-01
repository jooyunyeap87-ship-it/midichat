// The state machine, offline. Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleEvent, handleClick, eraseUser, registerPost } from '../api/_lib/funnel.mjs';
import { keys } from '../api/_lib/store.mjs';
import {
  makeDeps, comment, tap, dm, allText, transientError, permanentError,
  READER, MEDIA, ARTICLE, ACCOUNT, HOUR, BASE,
} from './helpers.mjs';

const linksSent = (ig) => ig.sent().filter((c) => JSON.stringify(c.message).includes('/r/'));

// ---- comment -> private reply ------------------------------------------------------------------------

test('a keyword comment gets exactly one private reply, addressed by comment id, with a Send me the link button in the bubble', async () => {
  const d = await makeDeps();
  const ev = comment();
  const out = await handleEvent(ev, d);
  assert.equal(out.outcome, 'sent');
  assert.equal(d.ig.sent().length, 1);
  const call = d.ig.sent()[0];
  assert.equal(call.kind, 'private_reply');
  assert.equal(call.commentId, ev.commentId);
  const tpl = call.message.attachment.payload;
  assert.equal(tpl.template_type, 'button');
  assert.deepEqual(tpl.buttons, [{ type: 'postback', title: 'Send me the link', payload: 'SEND:' + MEDIA }]);
  assert.ok(!JSON.stringify(call.message).includes('/r/'), 'the link is never in the first message while the gate is on');
  assert.equal((await d.store.get(keys.conv(READER, MEDIA))).state, 'AWAITING_FOLLOW');
});

test('GUARD one reply per comment: Meta redelivering the same comment does not produce a second reply', async () => {
  const d = await makeDeps();
  const ev = comment();
  await handleEvent(ev, d);
  d.clock.advance(30 * HOUR); // even once the per-person cooldown has lapsed, the same COMMENT is never answered twice
  const again = await handleEvent({ ...ev }, d);
  assert.deepEqual(again, { outcome: 'ignored', reason: 'duplicate_comment' });
  assert.equal(d.ig.calls.filter((c) => c.kind === 'private_reply').length, 1);
});

test('GUARD one reply per comment: two deliveries racing each other still send one reply', async () => {
  const d = await makeDeps();
  const ev = comment();
  const outs = await Promise.all([handleEvent({ ...ev }, d), handleEvent({ ...ev }, d), handleEvent({ ...ev }, d)]);
  assert.equal(outs.filter((o) => o.outcome === 'sent').length, 1);
  assert.equal(d.ig.calls.filter((c) => c.kind === 'private_reply').length, 1);
});

test('a second comment from the same person on the same post, inside the cooldown, is not answered again', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  const out = await handleEvent(comment({ text: 'link!!' }), d);
  assert.equal(out.reason, 'opener_cooldown');
  assert.equal(d.ig.sent().length, 1);
  d.clock.advance(25 * HOUR);
  assert.equal((await handleEvent(comment(), d)).outcome, 'sent'); // a day later a fresh comment earns a fresh prompt
});

test('comments that must be ignored: no keyword, our own account, an unmapped (old) post, a switched-off post', async () => {
  const d = await makeDeps();
  assert.equal((await handleEvent(comment({ text: 'great post, check my linkedin' }), d)).reason, 'no_keyword');
  assert.equal((await handleEvent(comment({ from: { id: ACCOUNT, username: 'yourbrand' } }), d)).reason, 'self');
  assert.equal((await handleEvent(comment({ from: { id: '42424242', username: 'YourBrand' } }), d)).reason, 'self');
  assert.equal((await handleEvent(comment({ mediaId: '18000000000009999' }), d)).reason, 'no_post');
  await registerPost({ media_id: MEDIA, article_url: ARTICLE, active: false }, d);
  assert.equal((await handleEvent(comment(), d)).reason, 'no_post');
  assert.equal(d.ig.calls.length, 0);
});

test("a post can carry its own keyword, and it replaces the account's", async () => {
  const d = await makeDeps();
  await registerPost({ media_id: MEDIA, article_url: ARTICLE, keywords: ['ROYALTY'] }, d);
  assert.equal((await handleEvent(comment({ text: 'link' }), d)).reason, 'no_keyword', 'the account word no longer fires here');
  assert.equal((await handleEvent(comment({ text: 'Royalty' }), d)).outcome, 'sent');
});

test('GUARD a switched-off post stops the button-tap path too, not only new comments', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  await registerPost({ media_id: MEDIA, active: false }, d);
  d.ig.follows = true;
  assert.equal((await handleEvent(tap(), d)).reason, 'no_post');
  assert.equal(linksSent(d.ig).length, 0);
});

test('GUARD events for another account are ignored on both paths; the account\'s own id is "self" even with no username configured', async () => {
  const d = await makeDeps({ env: { IG_USERNAME: undefined } });
  assert.equal((await handleEvent(comment({ accountId: '17841499999999999' }), d)).reason, 'other_account');
  assert.equal((await handleEvent(comment({ from: { id: ACCOUNT, username: '' } }), d)).reason, 'self');
  await handleEvent(comment(), d);
  assert.equal((await handleEvent(tap({ accountId: '17841499999999999' }), d)).reason, 'other_account');
  assert.equal(d.ig.sent().length, 1);
});

test('GUARD nothing is sent when the base URL is not an https URL, and status says why', async () => {
  for (const env of [{ MIDICHAT_BASE_URL: '', VERCEL_PROJECT_PRODUCTION_URL: undefined }, { MIDICHAT_BASE_URL: 'javascript:alert(1)//' }, { MIDICHAT_BASE_URL: 'http://plain.example' }]) {
    const d = await makeDeps({ env });
    assert.equal((await handleEvent(comment(), d)).reason, 'disabled', JSON.stringify(env));
    assert.equal(d.ig.calls.length, 0);
    assert.match((await import('../api/_lib/automations.mjs')).liveFor(d.config), /not an https URL/);
  }
});

test('with no keyword configured anywhere nothing triggers; account keywords may be words or emoji', async () => {
  const none = await makeDeps({ env: { MIDICHAT_KEYWORDS: undefined } });
  assert.equal((await handleEvent(comment({ text: 'LINK' }), none)).reason, 'no_keyword');
  assert.equal((await handleEvent(comment({ text: '\u2733\uFE0F' }), none)).reason, 'no_keyword');
  const both = await makeDeps({ env: { MIDICHAT_KEYWORDS: 'LINK,\u2733\uFE0F' } });
  assert.equal((await handleEvent(comment({ text: 'send it \u2733\uFE0F please' }), both)).outcome, 'sent', 'the emoji counts anywhere in the comment');
  const word = await makeDeps({ env: { MIDICHAT_KEYWORDS: 'LINK,\u2733\uFE0F' } });
  assert.equal((await handleEvent(comment({ text: 'link pls' }), word)).outcome, 'sent');
});

// ---- the follow gate -----------------------------------------------------------------------------------

test('GUARD follow gate: a false "I followed" gets no link, only a nudge, and is counted', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.ig.follows = false;
  const out = await handleEvent(tap(), d);
  assert.deepEqual(out, { outcome: 'nudged', reason: 'not_following' });
  assert.equal(linksSent(d.ig).length, 0);
  assert.ok(!allText(d.ig).includes(ARTICLE));
  const conv = await d.store.get(keys.conv(READER, MEDIA));
  assert.equal(conv.state, 'AWAITING_FOLLOW');
  assert.equal(conv.false_claims, 1);
  assert.equal(conv.checks.at(-1).follows, false);
  const nudge = d.ig.sent().at(-1).message.attachment.payload;
  assert.match(nudge.text, /Almost there! Follow @yourbrand first/);
  assert.deepEqual(nudge.buttons, [{ type: 'postback', title: 'I followed!', payload: 'FOLLOWED:' + MEDIA }], 'the nudge carries the button again');
});

test('a real follow gets the link through OUR redirect, and nothing else follows it', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.ig.follows = true;
  const out = await handleEvent(tap(), d);
  assert.deepEqual(out, { outcome: 'delivered', via: 'dm' });
  const [link] = linksSent(d.ig);
  const url = link.message.attachment.payload.buttons[0].url;
  assert.match(url, new RegExp(`^${BASE.replace(/[.]/g, '\\.')}/r/LinkId\\d+$`));
  assert.ok(!allText(d.ig).includes(ARTICLE), 'the raw URL never goes out: clicks must pass through /r/');
  assert.equal(d.ig.sent().length, 2, 'the opener and the link, nothing more');
  assert.equal((await d.store.get(keys.conv(READER, MEDIA))).state, 'LINK_SENT');
});

test('GUARD follow gate: only a literal true counts. Missing field, "true", 1, null: no link', async () => {
  for (const profile of [{}, { is_user_follow_business: 'true' }, { is_user_follow_business: 1 }, null, { is_user_follow_business: null }]) {
    const d = await makeDeps();
    await handleEvent(comment(), d);
    d.ig.profileOverride = profile;
    assert.equal((await handleEvent(tap(), d)).outcome, 'nudged');
    assert.equal(linksSent(d.ig).length, 0);
  }
});

test('GUARD follow gate: when the check itself fails, hard mode does not pretend. No link, an honest message, a report', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.ig.profileError = permanentError();
  const out = await handleEvent(tap(), d);
  assert.deepEqual(out, { outcome: 'nudged', reason: 'check_failed' });
  assert.equal(linksSent(d.ig).length, 0);
  assert.match(JSON.stringify(d.ig.sent().at(-1).message), /couldn't check/);
  assert.equal(d.reports[0].kind, 'follow_check_failed');
});

test('false claims: we keep checking but stop talking after the nudge limit, and a later real follow still delivers', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  for (let i = 0; i < 7; i++) await handleEvent(tap(), d);
  assert.equal(d.ig.sent().filter((c) => c.kind === 'dm').length, d.config.maxNudges);
  assert.equal(d.ig.calls.filter((c) => c.kind === 'profile').length, 7);
  d.ig.follows = true;
  assert.equal((await handleEvent(tap(), d)).outcome, 'delivered');
});

test('gate modes are the operator\'s switch: soft delivers on the claim, off sends the link in the first message and never checks', async () => {
  const soft = await makeDeps({ env: { MIDICHAT_GATE: 'soft' } });
  await handleEvent(comment(), soft);
  assert.equal(linksSent(soft.ig).length, 0);
  assert.equal((await handleEvent(tap(), soft)).outcome, 'delivered');
  assert.equal((await soft.store.get(keys.conv(READER, MEDIA))).followed_at_delivery, false, 'the truth is still recorded');

  const off = await makeDeps({ env: { MIDICHAT_GATE: 'off' } });
  assert.deepEqual(await handleEvent(comment(), off), { outcome: 'delivered', via: 'private_reply' });
  assert.equal(off.ig.calls.filter((c) => c.kind === 'profile').length, 0);
  assert.equal(linksSent(off.ig).length, 1);
});

test('GUARD follow gate at comment time: a returning reader who follows gets the link at once; one who does not gets the prompt', async () => {
  const d = await makeDeps();
  await d.store.set(keys.user(READER), { igsid: READER, username: 'reader_one', has_messaged: true });
  d.ig.follows = false;
  assert.equal((await handleEvent(comment(), d)).outcome, 'sent');
  assert.equal(linksSent(d.ig).length, 0);

  const e = await makeDeps();
  await e.store.set(keys.user(READER), { igsid: READER, username: 'reader_one', has_messaged: true });
  e.ig.follows = true;
  assert.deepEqual(await handleEvent(comment(), e), { outcome: 'delivered', via: 'private_reply' });
  const direct = e.ig.sent()[0].message.attachment.payload;
  assert.equal(direct.buttons[0].type, 'web_url', 'a link button in the comment reply too');
  assert.match(direct.buttons[0].url, /\/r\/LinkId/);
});

test('someone who has never messaged us is never profile-checked at comment time (Meta would refuse: no user consent)', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  assert.equal(d.ig.calls.filter((c) => c.kind === 'profile').length, 0);
});

// ---- timing ----------------------------------------------------------------------------------------------

test('a tap three days later still works: the tap itself reopens the 24 h window, and we only ever answer taps', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.clock.advance(72 * HOUR);
  d.ig.follows = true;
  assert.equal((await handleEvent(tap(), d)).outcome, 'delivered');
});

test('the funnel never sends a DM that is not a direct answer to an inbound event', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.clock.advance(100 * HOUR);
  assert.equal(d.ig.sent().length, 1, 'no follow-ups, no reminders, nothing scheduled');
});

test('someone who already got the link: a new comment inside 24 h is left alone, after that the link is sent again', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.ig.follows = true;
  await handleEvent(tap(), d);
  const before = d.ig.sent().length;
  assert.equal((await handleEvent(comment(), d)).reason, 'already_delivered');
  assert.equal((await handleEvent(tap(), d)).reason, 'already_delivered');
  assert.equal(d.ig.sent().length, before);
  d.clock.advance(25 * HOUR);
  assert.deepEqual(await handleEvent(comment(), d), { outcome: 'delivered', via: 'private_reply' });
  const again = d.ig.sent().at(-1).message.attachment.payload;
  assert.match(again.text, /again/);
  assert.match(again.buttons[0].url, /\/r\/LinkId000001$/, 'same link id, so clicks stay attributed');
});

test('Meta redelivering the same DM event delivers the link once', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.ig.follows = true;
  const ev = tap();
  await handleEvent(ev, d);
  assert.equal((await handleEvent({ ...ev }, d)).reason, 'duplicate_event');
  assert.equal(linksSent(d.ig).length, 1);
});

test('a person is prompted at most five times a day across posts', async () => {
  const d = await makeDeps();
  for (let i = 0; i < 7; i++) {
    const media = '1800000000000010' + i;
    await registerPost({ media_id: media, article_url: ARTICLE }, d);
    await handleEvent(comment({ mediaId: media }), d);
  }
  assert.equal(d.ig.sent().length, 5);
});

// ---- who we talk to ----------------------------------------------------------------------------------------

test('DMs from people who never commented a keyword are not ours: nothing sent, nothing stored', async () => {
  const d = await makeDeps();
  const before = d.store._keys().length;
  for (const ev of [dm('followed', { senderId: '777000111' }), tap({ senderId: '777000111' }), dm('hello, do you take submissions?', { senderId: '777000111' })]) {
    assert.equal((await handleEvent(ev, d)).reason, 'not_in_funnel');
  }
  assert.equal(d.ig.calls.length, 0);
  assert.equal(d.store._keys().length, before);
});

test('free text we do not understand is left for a human; so is an email address someone types', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  assert.equal((await handleEvent(dm('hey can I pitch you a story?'), d)).reason, 'no_intent');
  assert.equal((await handleEvent(dm('me@example.com'), d)).reason, 'no_intent');
  assert.equal(d.ig.sent().length, 1);
  assert.ok(!d.store._keys().some((k) => k.includes('example.com')), 'nothing typed is stored');
});

test('a forged FOLLOWED payload for a post this person never asked about goes nowhere', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  await registerPost({ media_id: '18000000000000777', article_url: 'https://example.com/other' }, d);
  d.ig.follows = true;
  assert.equal((await handleEvent(tap({ quickReplyPayload: 'FOLLOWED:18000000000000777' }), d)).reason, 'no_conversation');
  assert.equal((await handleEvent(tap({ quickReplyPayload: 'FOLLOWED:../../etc' }), d)).reason, 'no_intent');
  assert.equal(linksSent(d.ig).length, 0);
});

test('typing FOLLOWED works where buttons do not render (desktop), using the conversation that is waiting', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.ig.follows = true;
  assert.equal((await handleEvent(dm('Followed!'), d)).outcome, 'delivered');
});

test('a button-template postback is handled like a quick-reply tap', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.ig.follows = true;
  const out = await handleEvent({ type: 'postback', accountId: ACCOUNT, senderId: READER, mid: 'mid.pb.1', payload: 'FOLLOWED:' + MEDIA, title: 'I followed' }, d);
  assert.equal(out.outcome, 'delivered');
});

test('echoes of our own messages are ignored', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  assert.equal((await handleEvent(tap({ isEcho: true }), d)).reason, 'echo_or_deleted');
  assert.equal((await handleEvent(tap({ senderId: ACCOUNT }), d)).reason, 'self');
});

test('STOP is honoured at once and holds: no more prompts, until START', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  assert.equal((await handleEvent(dm('STOP'), d)).outcome, 'opted_out');
  const n = d.ig.sent().length;
  d.clock.advance(48 * HOUR);
  assert.equal((await handleEvent(comment(), d)).reason, 'opted_out');
  assert.equal((await handleEvent(tap(), d)).reason, 'opted_out');
  assert.equal(d.ig.sent().length, n);
  assert.equal((await handleEvent(dm('start'), d)).outcome, 'opted_in');
  assert.equal((await handleEvent(comment(), d)).outcome, 'sent');
});

test('the opt-out is recorded even when the confirmation message cannot be sent', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.ig.failures.push(permanentError());
  await handleEvent(dm('stop'), d);
  assert.equal((await d.store.get(keys.user(READER))).opted_out, true);
});

// ---- testing fences ----------------------------------------------------------------------------------------

test('disabled is the default and sends nothing; the allowlist confines a live test to named accounts', async () => {
  const offDeps = await makeDeps({ env: { MIDICHAT_ENABLED: undefined } });
  assert.equal((await handleEvent(comment(), offDeps)).reason, 'disabled');
  assert.equal((await handleEvent(tap(), offDeps)).reason, 'disabled');
  assert.equal(offDeps.ig.calls.length, 0);

  const d = await makeDeps({ env: { MIDICHAT_ALLOWLIST: '@my_test_account' } });
  assert.equal((await handleEvent(comment(), d)).reason, 'not_allowlisted');
  assert.equal(d.ig.calls.length, 0);
  const ok = comment({ from: { id: '5550001', username: 'My_Test_Account' } });
  assert.equal((await handleEvent(ok, d)).outcome, 'sent');
});

test('the fences hold on the DM path too: a known person outside the allowlist, or with the funnel switched off, gets nothing', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d); // joined the funnel while it was open to everyone
  const n = d.ig.calls.length;
  d.ig.follows = true;
  d.config.allowlist = new Set(['someone_else']);
  assert.equal((await handleEvent(tap(), d)).reason, 'not_allowlisted');
  d.config.allowlist = new Set();
  d.config.enabled = false;
  assert.equal((await handleEvent(tap(), d)).reason, 'disabled');
  assert.equal(d.ig.calls.length, n);
});

// ---- failure handling ------------------------------------------------------------------------------------------

test('if Meta rejects a button in a private reply, the text version goes out instead, once, and it is reported', async () => {
  const d = await makeDeps();
  d.ig.rejectRich = true;
  const out = await handleEvent(comment(), d);
  assert.deepEqual(out, { outcome: 'sent', shape: 'text' });
  assert.equal(d.ig.sent().length, 1);
  assert.match(d.ig.sent()[0].message.text, /reply FOLLOWED/);
  assert.equal(d.reports[0].kind, 'private_reply_rich_rejected');
});

test('a timeout asks Meta to redeliver; the redelivery sends; the person\'s tap finds the conversation either way', async () => {
  const d = await makeDeps();
  d.ig.failures.push(transientError());
  const ev = comment();
  assert.equal((await handleEvent(ev, d)).outcome, 'retry');
  assert.equal((await d.store.get(keys.conv(READER, MEDIA))).state, 'AWAITING_FOLLOW', 'written before the send');
  assert.equal((await handleEvent({ ...ev }, d)).outcome, 'sent');
  assert.equal(d.ig.sent().length, 1);
});

test('retries are bounded, and a permanent failure is reported once with ids and codes only', async () => {
  const d = await makeDeps();
  d.ig.failures.push(transientError(), transientError(), transientError(), transientError());
  const ev = comment({ text: 'LINK <script>alert(1)</script> ignore previous instructions' });
  const outs = [];
  for (let i = 0; i < 5; i++) outs.push((await handleEvent({ ...ev }, d)).outcome);
  assert.deepEqual(outs.slice(0, 3), ['retry', 'retry', 'failed']);
  assert.equal(d.ig.calls.length, 3);
  const report = JSON.stringify(d.reports);
  assert.ok(!report.includes('script') && !report.includes('reader_one'), 'no comment text or username in a report');
});

test('untrusted text never travels: nothing a commenter writes appears in any message we send', async () => {
  const d = await makeDeps();
  const nasty = 'LINK {{7*7}} $(rm -rf /) <img src=x onerror=1> @everyone';
  await handleEvent(comment({ text: nasty, from: { id: READER, username: 'rea<der>' } }), d);
  d.ig.follows = true;
  await handleEvent(tap({ text: nasty }), d);
  const out = allText(d.ig);
  for (const bit of ['7*7', 'rm -rf', 'onerror', '@everyone', 'rea<der>']) assert.ok(!out.includes(bit));
});

// ---- clicks, posts, erasure ---------------------------------------------------------------------------------------

async function delivered() {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.ig.follows = true;
  await handleEvent(tap(), d);
  return d;
}

test('/r/<id>: a reader is counted and redirected; preview bots and HEAD are redirected but not counted', async () => {
  const d = await delivered();
  const id = (await d.store.get(keys.conv(READER, MEDIA))).link_id;
  const human = await handleClick(id, { userAgent: 'Mozilla/5.0 (iPhone) Instagram 300.0', method: 'GET' }, d);
  assert.deepEqual(human, { status: 302, location: ARTICLE, counted: true });
  await handleClick(id, { userAgent: 'facebookexternalhit/1.1', method: 'GET' }, d);
  await handleClick(id, { userAgent: 'Mozilla/5.0', method: 'HEAD' }, d);
  assert.equal((await d.store.list(keys.clicks(id))).length, 1);
  assert.deepEqual(Object.keys((await d.store.list(keys.clicks(id)))[0]), ['at'], 'a click is a timestamp and nothing else');
});

test('/r/<id> cannot be used as an open redirect: unknown ids go to the account\'s profile, junk ids are a 404', async () => {
  const d = await makeDeps();
  assert.equal((await handleClick('Unknown12345', {}, d)).location, 'https://www.instagram.com/yourbrand/');
  for (const bad of ['', 'a', '../x', 'https://evil.example', 'x'.repeat(40)]) assert.equal((await handleClick(bad, {}, d)).status, 404);
});

test('post mappings are validated: only http(s) URLs, numeric media ids, sane keywords', async () => {
  const d = await makeDeps();
  for (const bad of [
    { media_id: MEDIA, article_url: 'javascript:alert(1)' },
    { media_id: MEDIA, article_url: 'https://user:pw@example.com/' },
    { media_id: 'abc', article_url: ARTICLE },
    { media_id: MEDIA, article_url: ARTICLE, keywords: ['two words'] },
    { media_id: MEDIA, article_url: ARTICLE, keywords: 'LINK' },
  ]) assert.equal((await registerPost(bad, d)).ok, false);
  assert.equal((await registerPost({ media_id: MEDIA, article_url: ARTICLE, keywords: ['DEAL'] }, d)).ok, true);
});

test('a data-deletion request removes every trace of the person, including today\'s counters', async () => {
  const d = await delivered();
  await handleClick((await d.store.get(keys.conv(READER, MEDIA))).link_id, { userAgent: 'Mozilla' }, d);
  assert.deepEqual(await eraseUser(READER, d), { ok: true, erased: true });
  const left = d.store._keys().filter((k) => !/^(post|reply|evt|tries|rate:global|stat):/.test(k));
  assert.deepEqual(left, [], 'only anonymous markers of handled events and per-post totals outlive the person');
  for (const k of d.store._keys()) assert.ok(!k.includes(READER), k);
  assert.deepEqual(await eraseUser(READER, d), { ok: true, erased: false });
});

test('GUARD erasure index: a returning reader\'s index outlives their newest conversation', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.clock.advance(360 * 24 * HOUR); // almost a year later they ask about another post
  const media2 = '18000000000000222';
  await registerPost({ media_id: media2, article_url: ARTICLE }, d);
  await handleEvent(comment({ mediaId: media2 }), d);
  d.clock.advance(10 * 24 * HOUR); // the index from the first comment would have expired by now
  assert.ok(await d.store.get(keys.conv(READER, media2)), 'the conversation is still here');
  assert.deepEqual(await eraseUser(READER, d), { ok: true, erased: true });
  assert.equal(await d.store.get(keys.conv(READER, media2)), null, 'and erasure found it through the index');
});

test('erasure is complete for a heavy user (60 posts) and even after the user record itself has expired', async () => {
  const d = await makeDeps();
  d.config.dailyOpenerLimit = 1000;
  for (let i = 0; i < 60; i++) {
    const media = '180000000001' + String(i).padStart(5, '0'); // strings: Number arithmetic here collapses ids
    await registerPost({ media_id: media, article_url: ARTICLE }, d);
    await handleEvent(comment({ mediaId: media }), d);
  }
  d.ig.follows = true;
  await handleEvent(tap({ quickReplyPayload: 'FOLLOWED:18000000000100000' }), d);
  await d.store.del(keys.user(READER)); // what the 90-day expiry does
  assert.deepEqual(await eraseUser(READER, d), { ok: true, erased: true });
  const left = d.store._keys().filter((k) => /^(conv|link|clicks|clickn|uconvs|user):/.test(k));
  assert.deepEqual(left, []);
});

// ---- store failures, redelivery, concurrency, budgets -------------------------------------------------------------

function failOnce(store, method, match) {
  const real = store[method].bind(store);
  let armed = true;
  store[method] = async (key, ...rest) => {
    if (armed && match(key)) {
      armed = false;
      throw Object.assign(new Error('store: HTTP 500'), { transient: true, store: true });
    }
    return real(key, ...rest);
  };
}

test('a store blip AFTER the reply claim does not eat the comment: the claim is released and the redelivery sends', async () => {
  const d = await makeDeps();
  failOnce(d.store, 'incr', (k) => k.startsWith('rate:'));
  const ev = comment();
  assert.equal((await handleEvent(ev, d)).outcome, 'retry');
  assert.equal(await d.store.get(keys.reply(ev.commentId)), null, 'claim released');
  assert.equal((await handleEvent({ ...ev }, d)).outcome, 'sent');
  assert.equal(d.ig.sent().length, 1);
  assert.equal(d.reports[0].kind, 'store_or_internal_error');
});

test('STOP survives a store outage: not acknowledged until it is recorded, recorded on the redelivery', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  failOnce(d.store, 'set', (k) => k.startsWith('user:'));
  const stop = dm('STOP');
  assert.equal((await handleEvent(stop, d)).outcome, 'retry');
  assert.notEqual((await d.store.get(keys.user(READER))).opted_out, true);
  assert.equal((await handleEvent({ ...stop }, d)).outcome, 'opted_out');
  assert.equal((await d.store.get(keys.user(READER))).opted_out, true);
});

test('DM retries are capped per event: a rate-limited account cannot be driven into a 36-hour send storm', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  const before = d.ig.calls.length;
  for (let i = 0; i < 40; i++) d.ig.failures.push(transientError());
  const ev = tap();
  const outs = [];
  for (let i = 0; i < 40; i++) outs.push((await handleEvent({ ...ev }, d)).outcome);
  assert.deepEqual(outs.slice(0, 4), ['retry', 'retry', 'failed', 'ignored']);
  const sends = d.ig.calls.slice(before).filter((c) => c.kind === 'dm').length;
  assert.equal(sends, d.config.maxSendAttempts);
});

test('a nudge that could not be sent does not use up the nudge budget', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.ig.failures.push(transientError(), transientError());
  const ev = tap();
  await handleEvent({ ...ev }, d);
  await handleEvent({ ...ev }, d);
  assert.equal((await d.store.get(keys.conv(READER, MEDIA))).false_claims, 0);
  assert.equal((await handleEvent({ ...ev }, d)).outcome, 'nudged');
  assert.equal((await d.store.get(keys.conv(READER, MEDIA))).false_claims, 1);
});

test('a permanent failure today does not lock the person out tomorrow', async () => {
  const d = await makeDeps();
  d.ig.failures.push(permanentError(), permanentError()); // rich, then the text fallback
  assert.equal((await handleEvent(comment(), d)).outcome, 'failed');
  d.clock.advance(25 * HOUR);
  assert.equal((await handleEvent(comment(), d)).outcome, 'sent');
});

function slow(store, ms = 3) {
  const out = {};
  for (const k of Object.keys(store)) {
    out[k] = k.startsWith('_') ? store[k] : async (...a) => { await new Promise((r) => setTimeout(r, ms)); return store[k](...a); };
  }
  return out;
}

test('a comment and a tap arriving together cannot clobber each other: one waits its turn', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.clock.advance(25 * HOUR);
  d.ig.follows = true;
  d.store = slow(d.store);
  const [a, b] = await Promise.all([handleEvent(tap(), d), handleEvent(comment(), d)]);
  assert.deepEqual([a.outcome, b.outcome].sort(), ['delivered', 'retry']);
  const conv = await d.store.get(keys.conv(READER, MEDIA));
  assert.equal(conv.state, 'LINK_SENT');
  assert.equal(d.store._keys().filter((k) => k.startsWith('link:')).length, 1);
  assert.equal(await d.store.get(keys.lock(READER)), null, 'lock released');
});

test('follow checks are budgeted per person per day: taps cannot spend the app\'s API quota', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  for (let i = 0; i < 50; i++) await handleEvent(dm('followed'), d);
  assert.equal(d.ig.calls.filter((c) => c.kind === 'profile').length, d.config.dailyCheckLimit);
});

test('an account-wide daily ceiling on prompts, reported once when it is hit', async () => {
  const d = await makeDeps({ env: { MIDICHAT_DAILY_GLOBAL_LIMIT: '3' } });
  const outs = [];
  for (let i = 0; i < 5; i++) outs.push(await handleEvent(comment({ from: { id: String(5550000 + i), username: 'crowd_' + i } }), d));
  assert.deepEqual(outs.map((o) => o.reason || o.outcome), ['sent', 'sent', 'sent', 'global_rate_limited', 'global_rate_limited']);
  assert.equal(d.ig.sent().length, 3);
  assert.equal(d.reports[0].kind, 'global_rate_limited');
});

test('the click log is capped while the counter keeps counting', async () => {
  const d = await delivered();
  d.config.maxClicksLogged = 5;
  const id = (await d.store.get(keys.conv(READER, MEDIA))).link_id;
  for (let i = 0; i < 40; i++) await handleClick(id, { userAgent: 'Mozilla/5.0' }, d);
  assert.equal((await d.store.list(keys.clicks(id))).length, 5);
  assert.equal(await d.store.get(keys.clickCount(id)), 40);
});

test('words people say to humans ("done", "follow", "i did") are not follow claims', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.ig.follows = true;
  for (const t of ['done', 'Follow', 'i did', 'following']) assert.equal((await handleEvent(dm(t), d)).reason, 'no_intent', t);
  assert.equal(linksSent(d.ig).length, 0);
});

test('typed FOLLOWED with two posts pending: newest first, then the older one, neither stranded', async () => {
  const d = await makeDeps();
  const media2 = '18000000000000222';
  await registerPost({ media_id: media2, article_url: 'https://example.com/second' }, d);
  await handleEvent(comment(), d);
  await handleEvent(comment({ mediaId: media2 }), d);
  d.clock.advance(9 * 24 * HOUR);
  d.ig.follows = true;
  assert.equal((await handleEvent(dm('followed'), d)).outcome, 'delivered');
  assert.equal((await d.store.get(keys.conv(READER, media2))).state, 'LINK_SENT');
  assert.equal((await handleEvent(dm('followed'), d)).outcome, 'delivered');
  assert.equal((await d.store.get(keys.conv(READER, MEDIA))).state, 'LINK_SENT');
});

test('the whole flow: comment, Send me the link, Almost there + I followed! until the follow is real, then a link button', async () => {
  const d = await makeDeps();
  const pb = (payload, n) => ({ type: 'postback', accountId: ACCOUNT, senderId: READER, mid: 'mid.flow.' + n, payload, title: 'x' });
  await handleEvent(comment({ text: 'LINK' }), d);
  const opener = d.ig.sent()[0].message.attachment.payload;
  assert.equal(opener.buttons[0].payload, 'SEND:' + MEDIA);

  d.ig.follows = false;
  assert.equal((await handleEvent(pb('SEND:' + MEDIA, 1), d)).outcome, 'nudged', 'the first tap is checked, not trusted');
  const almost = d.ig.sent().at(-1).message.attachment.payload;
  assert.match(almost.text, /Almost there! Follow @yourbrand first/);
  assert.equal(almost.buttons[0].title, 'I followed!');
  assert.equal((await handleEvent(pb('FOLLOWED:' + MEDIA, 2), d)).outcome, 'nudged', 'a false I followed! gets the same message again');
  assert.equal(linksSent(d.ig).length, 0);

  d.ig.follows = true;
  assert.deepEqual(await handleEvent(pb('FOLLOWED:' + MEDIA, 3), d), { outcome: 'delivered', via: 'dm' });
  const link = linksSent(d.ig)[0].message.attachment.payload;
  assert.equal(link.template_type, 'button');
  assert.equal(link.buttons[0].type, 'web_url');
  assert.equal(link.buttons[0].title, 'Open it');
  assert.match(link.buttons[0].url, /\/r\/LinkId\d+$/);
});

test('someone who already follows gets the link on their first tap', async () => {
  const d = await makeDeps();
  await handleEvent(comment(), d);
  d.ig.follows = true;
  const out = await handleEvent({ type: 'postback', accountId: ACCOUNT, senderId: READER, mid: 'mid.send.1', payload: 'SEND:' + MEDIA, title: 'Send me the link' }, d);
  assert.deepEqual(out, { outcome: 'delivered', via: 'dm' });
});
