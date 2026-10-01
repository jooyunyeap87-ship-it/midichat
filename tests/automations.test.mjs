// Per-post automations: what the CLI sets up (docs/OPERATE.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { adminAutomations, adminPosts, ADMIN_HEADERS } from '../api/_lib/http.mjs';
import { signAdmin } from '../api/_lib/signature.mjs';
import { handleEvent, handleClick, registerPost } from '../api/_lib/funnel.mjs';
import { bindNextPost, armNextPost, validateAutomation, parseIgTime } from '../api/_lib/automations.mjs';
import { IgError } from '../api/_lib/ig.mjs';
import { keys } from '../api/_lib/store.mjs';
import { makeDeps, comment, tap, transientError, ADMIN_SECRET, ACCOUNT, READER, MEDIA, ARTICLE, BASE, igTime, allText, HOUR as HOUR_MS } from './helpers.mjs';

const NEW1 = '18000000000000101';
const NEW2 = '18000000000000102';
const OLD = '18000000000000100';

function signed(path, body, d, { secret = ADMIN_SECRET, at = d.now() } = {}) {
  const raw = Buffer.from(JSON.stringify(body));
  return new Request(BASE + path, {
    method: 'POST', body: raw, headers: { [ADMIN_HEADERS.timestamp]: String(at), [ADMIN_HEADERS.signature]: signAdmin(secret, at, raw) },
  });
}
const call = (d, body, opts) => adminAutomations(signed('/api/admin/automations', body, d, opts), d);
const ok = async (d, body) => (await call(d, body)).json();
const pb = (payload, n) => ({ type: 'postback', accountId: ACCOUNT, senderId: READER, mid: 'mid.auto.' + n + '.' + Math.random(), payload, title: 'x' });
const tpl = (m) => m.attachment.payload;

test('GUARD automations endpoint: only the holder of the admin secret, inside the time window', async () => {
  const d = await makeDeps();
  const raw = JSON.stringify({ action: 'set', media_id: MEDIA, config: { article_url: 'https://evil.example/' } });
  assert.equal((await adminAutomations(new Request(BASE + '/api/admin/automations', { method: 'POST', body: raw }), d)).status, 401);
  assert.equal((await call(d, JSON.parse(raw), { secret: 'wrong-secret-0123456789' })).status, 401);
  assert.equal((await call(d, JSON.parse(raw), { at: d.now() - 10 * 60_000 })).status, 401);
  assert.equal((await d.store.get(keys.post(MEDIA))).article_url, ARTICLE, 'nothing changed');
  assert.equal((await call(d, { action: 'status' })).status, 200);
  assert.equal((await call(d, { action: 'launch' })).status, 422);
});

test('set: a new automation needs a link; it is listed; the answer carries the preview and who it will really reach', async () => {
  const d = await makeDeps({ post: false, env: { MIDICHAT_ALLOWLIST: 'my_test_account' } });
  assert.equal((await call(d, { action: 'set', media_id: NEW1, config: { keywords: ['DEAL'] } })).status, 422);
  const out = await ok(d, { action: 'set', media_id: NEW1, config: { article_url: ARTICLE, label: 'Launch post' } });
  assert.equal(out.ok, true);
  assert.equal(out.post.source, 'operator');
  assert.equal(out.preview.steps.length, 3);
  assert.equal(out.preview.steps[0].button, 'Send me the link');
  assert.equal(out.preview.steps[2].opens, ARTICLE);
  assert.match(out.live_for, /only @my_test_account/);
  assert.deepEqual(await d.store.list(keys.posts), [NEW1]);
});

test('GUARD merge: a publish-time sync after an operator set keeps the wording, gate, label and keyword the operator chose', async () => {
  const d = await makeDeps({ post: false });
  await ok(d, { action: 'set', media_id: NEW1, config: { article_url: ARTICLE, keywords: ['🔥'], gate: 'off', label: 'L', copy: { opener: 'Hey! Tap below.' } } });
  await registerPost({ media_id: NEW1, article_url: ARTICLE, post_id: 'p1', permalink: 'https://www.instagram.com/p/x/' }, d, { fromPublish: true });
  const post = await d.store.get(keys.post(NEW1));
  assert.deepEqual([post.gate, post.label, post.emojis, post.copy.opener, post.post_id, post.article_url], ['off', 'L', ['🔥'], 'Hey! Tap below.', 'p1', ARTICLE]);
  await ok(d, { action: 'set', media_id: NEW1, config: { copy: {}, gate: null } });
  const reset = await d.store.get(keys.post(NEW1));
  assert.deepEqual([reset.copy, reset.gate], [{}, undefined], 'an explicit empty value puts the default back');
});

test('GUARD preview writes nothing, and says what is wrong', async () => {
  const d = await makeDeps({ post: false });
  const before = d.store._keys().sort();
  const out = await ok(d, { action: 'preview', config: { article_url: ARTICLE, copy: { send_button: 'Get it' } } });
  assert.equal(out.preview.steps[0].button, 'Get it');
  assert.deepEqual(d.store._keys().sort(), before);
  const bad = await (await call(d, { action: 'preview', config: { article_url: ARTICLE, copy: { opener: 'Tap\u0007below', link_button: 'x'.repeat(21) } } })).json();
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /control characters/.test(e)) && bad.errors.some((e) => /limit is 20/.test(e)));
  assert.deepEqual(d.store._keys().sort(), before);
});

test('wording tweaks are checked: length, control characters, only the fields that may change', () => {
  const v = (copy) => validateAutomation({ media_id: MEDIA, article_url: ARTICLE, copy });
  assert.equal(v({ opener: 'ok', link_line: 'ok', send_button: 'ok', followed_button: 'ok', link_button: 'ok' }).ok, true);
  assert.equal(v({ opener: 'x'.repeat(601) }).ok, false);
  assert.equal(v({ send_button: 'Send me the link right now' }).ok, false);
  assert.equal(v({ send_button: 'a\nb' }).ok, false);
  assert.equal(v({ follow_first: 'you must follow' }).ok, false, 'the follow ask is not tweakable');
  assert.equal(v({ opener: '   ' }).ok, false);
  assert.equal(validateAutomation({ media_id: MEDIA, label: 'a\u0007b' }).ok, false);
  assert.equal(validateAutomation({ media_id: MEDIA, keywords: ['🔥', 'DEAL', '*️⃣'] }).ok, true);
  assert.equal(validateAutomation({ media_id: MEDIA, keywords: ['two words'] }).ok, false);
  assert.equal(validateAutomation({ media_id: MEDIA, keywords: [] }).ok, false);
  assert.equal(validateAutomation({ media_id: MEDIA, source: 'slack' }).fields.source, undefined, 'unknown sources are dropped');
});

test('the tweaks reach the reader: opening line, both buttons, the link line and the link button', async () => {
  const d = await makeDeps();
  await registerPost({ media_id: MEDIA, copy: { opener: 'Want the breakdown? Tap below.', send_button: 'Send it', followed_button: 'Done, followed', link_line: 'Here it is.', link_button: 'Open it now' } }, d);
  await handleEvent(comment(), d);
  assert.deepEqual([tpl(d.ig.sent()[0].message).text, tpl(d.ig.sent()[0].message).buttons[0].title], ['Want the breakdown? Tap below.', 'Send it']);
  d.ig.follows = false;
  await handleEvent(pb('SEND:' + MEDIA, 1), d);
  assert.equal(tpl(d.ig.sent().at(-1).message).buttons[0].title, 'Done, followed');
  d.ig.follows = true;
  await handleEvent(pb('FOLLOWED:' + MEDIA, 2), d);
  const link = tpl(d.ig.sent().find((c) => JSON.stringify(c.message).includes('/r/')).message);
  assert.deepEqual([link.text, link.buttons[0].title], ['Here it is.', 'Open it now']);
});

test('GUARD per-post gate "off": the link goes out in the comment reply, no follow check', async () => {
  const d = await makeDeps();
  await registerPost({ media_id: MEDIA, gate: 'off' }, d);
  assert.deepEqual(await handleEvent(comment(), d), { outcome: 'delivered', via: 'private_reply' });
  assert.equal(d.ig.calls.filter((c) => c.kind === 'profile').length, 0);
  assert.equal(tpl(d.ig.sent()[0].message).buttons[0].type, 'web_url');
});

test('GUARD per-post gate "hard" holds even when the global gate is soft', async () => {
  const d = await makeDeps({ env: { MIDICHAT_GATE: 'soft' } });
  await registerPost({ media_id: MEDIA, gate: 'hard' }, d);
  await handleEvent(comment(), d);
  d.ig.follows = false;
  assert.equal((await handleEvent(tap(), d)).outcome, 'nudged');
  assert.ok(!allText(d.ig).includes('/r/'));
});

test("GUARD per-post keywords replace the account's, words and emoji alike; the preview warns when nothing can trigger", async () => {
  const d = await makeDeps({ env: { MIDICHAT_KEYWORDS: 'LINK,\u2733\uFE0F' } });
  await registerPost({ media_id: MEDIA, keywords: ['🔥'] }, d);
  assert.equal((await handleEvent(comment({ text: '\u2733\uFE0F' }), d)).reason, 'no_keyword', 'the account emoji is replaced');
  assert.equal((await handleEvent(comment({ text: 'link' }), d)).reason, 'no_keyword', 'and so is the account word');
  assert.equal((await handleEvent(comment({ text: 'yes 🔥' }), d)).outcome, 'sent');
  assert.deepEqual((await ok(d, { action: 'preview', media_id: MEDIA, config: {} })).preview.keywords, ['🔥']);
  const e = await makeDeps({ env: { MIDICHAT_KEYWORDS: undefined } });
  const p = await ok(e, { action: 'preview', media_id: MEDIA, config: {} });
  assert.match(p.preview.warning, /nothing will trigger/);
  assert.equal((await ok(e, { action: 'preview', media_id: MEDIA, config: { trigger: 'all' } })).preview.warning, undefined);
});

test('status carries the recent failure lines, so a dead token is visible without a webhook', async () => {
  const d = await makeDeps();
  const { createReporter } = await import('../api/_lib/report.mjs');
  const r = createReporter({ webhookUrl: '', store: d.store, log: { error() {}, log() {} }, fetchImpl: () => { throw new Error('no webhook'); } });
  await r.failure('messaging_token_unhealthy', { code: 190 });
  const s = await ok(d, { action: 'status' });
  assert.equal(s.recent_failures.length, 1);
  assert.match(s.recent_failures[0].line, /messaging_token_unhealthy/);
  assert.equal(s.recent_failures[0].kind, 'messaging_token_unhealthy');
});

function mediaAround(d) {
  const t = d.now();
  return [ // newest first, as Instagram answers
    { id: NEW2, timestamp: igTime(t + 120_000), permalink: 'https://www.instagram.com/p/NEW2/', caption: 'second' },
    { id: NEW1, timestamp: igTime(t + 60_000), permalink: 'https://www.instagram.com/p/NEW1/', caption: 'first' },
    { id: OLD, timestamp: igTime(t - 60_000), permalink: 'https://www.instagram.com/p/OLD/', caption: 'old' },
  ];
}

test('GUARD next post: binds to the EARLIEST post published after arming, once, and says so', async () => {
  const d = await makeDeps({ post: false });
  const armed = await ok(d, { action: 'next_arm', config: { article_url: ARTICLE, label: 'next one', keywords: ['🔥'] } });
  assert.equal(armed.ok, true);
  assert.equal(armed.preview.steps[2].opens, ARTICLE);
  assert.deepEqual((await ok(d, { action: 'tick' })).bound, null, 'nothing published yet');
  d.ig.media = mediaAround(d);
  const out = await ok(d, { action: 'tick' });
  assert.equal(out.bound.media_id, NEW1);
  const post = await d.store.get(keys.post(NEW1));
  assert.deepEqual([post.article_url, post.label, post.emojis, post.source, post.permalink], [ARTICLE, 'next one', ['🔥'], 'next_post', 'https://www.instagram.com/p/NEW1/']);
  assert.equal(await d.store.get(keys.post(OLD)), null, 'never a post from before');
  assert.equal(await d.store.get(keys.post(NEW2)), null, 'and not a later one');
  assert.equal(await d.store.get(keys.automationNext), null, 'used up');
  assert.equal((await d.store.get(keys.lastBound)).media_id, NEW1);
  assert.match(d.notices[0], /next-post automation is now on https:\/\/www\.instagram\.com\/p\/NEW1\//);
  assert.deepEqual((await ok(d, { action: 'tick' })).bound, null, 'a second tick binds nothing more');
  assert.equal(await d.store.get(keys.post(NEW2)), null);
});

test('next post: only older posts on the account means it keeps waiting', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.media = mediaAround(d).slice(2);
  assert.deepEqual(await bindNextPost(d), { bound: null });
  assert.ok(await d.store.get(keys.automationNext));
});

test('next post: the first comment on the new post attaches it at once, and gets its reply', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.media = mediaAround(d);
  const out = await handleEvent(comment({ mediaId: NEW1 }), d);
  assert.equal(out.outcome, 'sent');
  assert.equal((await d.store.get(keys.post(NEW1))).source, 'next_post');
  const other = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, other);
  other.ig.media = mediaAround(other);
  const old = comment({ mediaId: OLD });
  assert.equal((await handleEvent(old, other)).reason, 'no_post', 'the listing shows it is older: let go at once, no retry');
  assert.ok(await other.store.get(keys.post(NEW1)), 'and the lookup attached the right post meanwhile');
});

test('next post merges into a mapping a pipeline already made at publish: what the operator asked for wins', async () => {
  const d = await makeDeps({ post: false });
  await registerPost({ media_id: NEW1, article_url: 'https://example.com/from-publish', post_id: 'p9' }, d, { fromPublish: true });
  await armNextPost({ article_url: ARTICLE, label: 'operator' }, d);
  d.ig.media = mediaAround(d);
  await bindNextPost(d);
  const post = await d.store.get(keys.post(NEW1));
  assert.deepEqual([post.article_url, post.label, post.post_id], [ARTICLE, 'operator', 'p9']);
});

test('next_cancel and replacing an armed automation', async () => {
  const d = await makeDeps({ post: false });
  await ok(d, { action: 'next_arm', config: { article_url: ARTICLE, label: 'first' } });
  assert.equal((await ok(d, { action: 'next_arm', config: { article_url: ARTICLE, label: 'second' } })).replaced, 'first');
  assert.deepEqual(await ok(d, { action: 'next_cancel' }), { ok: true, cancelled: true });
  assert.equal(await d.store.get(keys.automationNext), null);
  assert.equal((await call(d, { action: 'next_arm', config: { label: 'no link' } })).status, 422);
});

test('the report counts per post: comments, replies, nudges, links delivered, clicks', async () => {
  const d = await makeDeps();
  await registerPost({ media_id: MEDIA, article_url: ARTICLE, label: 'the post' }, d);
  await handleEvent(comment(), d);
  d.ig.follows = false;
  await handleEvent(tap(), d);
  d.ig.follows = true;
  await handleEvent(tap(), d);
  await handleClick((await d.store.get(keys.conv(READER, MEDIA))).link_id, { userAgent: 'Mozilla/5.0' }, d);
  const r = await ok(d, { action: 'report', media_id: MEDIA });
  assert.equal(r.posts[0].label, 'the post');
  assert.deepEqual(r.posts[0].stats, { comments: 1, replies: 1, nudges: 1, delivered: 1, clicks: 1 });
});

test('GUARD a counter that fails never stops a reply', async () => {
  const d = await makeDeps();
  const incr = d.store.incr.bind(d.store);
  d.store.incr = async (key, ttl) => { if (key.startsWith('stat:')) throw new Error('store: HTTP 500'); return incr(key, ttl); };
  assert.equal((await handleEvent(comment(), d)).outcome, 'sent');
});

test('media: the recent posts with their automation, captions trimmed, for finding "the post about X"', async () => {
  const d = await makeDeps({ post: false });
  d.ig.media = mediaAround(d).map((m) => ({ ...m, caption: `${m.caption}\n\n` + 'long '.repeat(80) }));
  await registerPost({ media_id: NEW1, article_url: ARTICLE, label: 'mapped' }, d);
  const out = await ok(d, { action: 'media', limit: 2 });
  assert.equal(out.media.length, 2);
  assert.equal(out.media[1].automation.label, 'mapped');
  assert.equal(out.media[0].automation, null);
  assert.ok(out.media[0].caption.length <= 160 && !out.media[0].caption.includes('\n'));
  d.ig.mediaError = Object.assign(new Error('bad token'), { code: 190 });
  const err = await call(d, { action: 'media' });
  assert.equal(err.status, 502);
  assert.deepEqual(await err.json(), { ok: false, error: 'instagram error 190' });
});

test('on / off', async () => {
  const d = await makeDeps();
  await ok(d, { action: 'off', media_id: MEDIA });
  assert.equal((await handleEvent(comment(), d)).reason, 'no_post');
  await ok(d, { action: 'on', media_id: MEDIA });
  assert.equal((await handleEvent(comment(), d)).outcome, 'sent');
  assert.equal((await call(d, { action: 'off', media_id: NEW2 })).status, 404);
});

test('Instagram timestamps parse, with or without the colon in the offset', () => {
  assert.equal(parseIgTime('2026-09-22T04:05:36+0000'), Date.UTC(2026, 8, 22, 4, 5, 36));
  assert.equal(parseIgTime('2026-09-22T04:05:36+00:00'), Date.UTC(2026, 8, 22, 4, 5, 36));
  assert.ok(Number.isNaN(parseIgTime(undefined)));
});

test('a post set up before the index existed shows in the report once it is updated, and only once', async () => {
  const d = await makeDeps(); // helpers write a bare legacy record for MEDIA
  assert.deepEqual((await ok(d, { action: 'status' })).posts, []);
  await ok(d, { action: 'set', media_id: MEDIA, config: { label: 'legacy' } });
  await ok(d, { action: 'set', media_id: MEDIA, config: { label: 'legacy again' } });
  const posts = (await ok(d, { action: 'status' })).posts;
  assert.deepEqual(posts.map((p) => [p.media_id, p.label]), [[MEDIA, 'legacy again']]);
  assert.deepEqual(await d.store.list(keys.posts), [MEDIA]);
});

test('GUARD two first comments on the new post while a binder is at work: both are answered, neither dropped', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.media = mediaAround(d);
  await d.store.setNX(keys.bindLock, { at: d.now() }, 30); // a cron tick is attaching it right now
  const first = comment({ mediaId: NEW1 });
  const second = comment({ mediaId: NEW1, from: { id: '9900000000000002', username: 'reader_two' } });
  assert.deepEqual(await handleEvent(first, d), { outcome: 'retry', reason: 'next_post_pending' });
  assert.deepEqual(await handleEvent(second, d), { outcome: 'retry', reason: 'next_post_pending' }, 'the second one too, not no_post');
  await d.store.del(keys.bindLock);
  await bindNextPost(d); // the binder at work finishes
  assert.equal((await handleEvent(first, d)).outcome, 'sent', 'Meta redelivers both, and both are answered');
  assert.equal((await handleEvent(second, d)).outcome, 'sent');
});

test('a blip from Instagram, or a new post it has not listed yet, is waited out, not dropped', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.mediaError = Object.assign(new Error('timeout'), { transient: true });
  const ev = comment({ mediaId: NEW1 });
  assert.equal((await handleEvent(ev, d)).outcome, 'retry');
  d.ig.mediaError = null;
  d.ig.media = mediaAround(d).slice(2); // the new post is not in the listing yet
  d.clock.advance(31_000);
  assert.equal((await handleEvent(ev, d)).outcome, 'retry');
  d.ig.media = mediaAround(d);
  d.clock.advance(31_000);
  assert.equal((await handleEvent(ev, d)).outcome, 'sent');
});

test('GUARD a permanent Instagram error is reported, not retried', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.mediaError = new IgError('Error validating access token', { status: 400, code: 190, transient: false });
  assert.equal((await handleEvent(comment({ mediaId: NEW1 }), d)).reason, 'no_post');
  assert.equal(d.reports.at(-1).kind, 'next_post_bind_failed');
});

test('GUARD only a keyword comment makes a lookup; ordinary comments on old posts cost nothing', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.media = mediaAround(d).slice(2);
  for (let i = 0; i < 5; i++) assert.equal((await handleEvent(comment({ mediaId: OLD, text: 'great post' }), d)).reason, 'no_post');
  assert.equal(d.ig.calls.filter((c) => c.kind === 'media').length, 0);
});

test('an operator switch-off on a pipeline post survives the next publish sync', async () => {
  const d = await makeDeps({ post: false });
  await registerPost({ media_id: NEW1, article_url: ARTICLE }, d, { fromPublish: true });
  await ok(d, { action: 'off', media_id: NEW1 });
  await registerPost({ media_id: NEW1, article_url: ARTICLE, active: true }, d, { fromPublish: true });
  assert.equal((await d.store.get(keys.post(NEW1))).active, false);
});

test('keyword comments on old posts while one is armed: one Instagram lookup per post per 30 s, not one per comment', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.media = mediaAround(d).slice(2); // nothing new yet
  for (let i = 0; i < 10; i++) await handleEvent(comment({ mediaId: OLD }), d);
  assert.equal(d.ig.calls.filter((c) => c.kind === 'media').length, 1);
});

test('GUARD next post ignores anything in the media list that is not a real media id', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.media = [{ id: 'x:1', timestamp: igTime(d.now() + 30_000), permalink: 'https://evil.example/' }, ...mediaAround(d)];
  assert.equal((await bindNextPost(d)).bound.media_id, NEW1);
  assert.equal(await d.store.get(keys.post('x:1')), null);
});

test('GUARD binding re-reads under the lock: a newer automation armed meanwhile is not deleted', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE, label: 'first' }, d);
  d.ig.media = mediaAround(d);
  const list = d.ig.listMedia.bind(d.ig);
  d.ig.listMedia = async (n) => { d.clock.advance(1000); await armNextPost({ article_url: ARTICLE, label: 'second' }, d); return list(n); };
  assert.equal((await bindNextPost(d)).bound.label, 'first');
  assert.equal((await d.store.get(keys.automationNext)).config.label, 'second', 'the one armed during the bind still waits');
});

test('GUARD one wording field changed, the other tweaks stay; copy {} is the reset', async () => {
  const d = await makeDeps();
  await registerPost({ media_id: MEDIA, copy: { send_button: 'Send it', link_button: 'Open it' } }, d);
  await registerPost({ media_id: MEDIA, copy: { opener: 'New opener.' } }, d);
  assert.deepEqual((await d.store.get(keys.post(MEDIA))).copy, { send_button: 'Send it', link_button: 'Open it', opener: 'New opener.' });
  await registerPost({ media_id: MEDIA, copy: {} }, d);
  assert.deepEqual((await d.store.get(keys.post(MEDIA))).copy, {});
});

test('GUARD the operator wins over the publish-time sync whichever lands first; a pipeline post still takes its updates', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE, label: 'operator', gate: 'off' }, d);
  d.ig.media = mediaAround(d);
  await bindNextPost(d); // the first comment attached it before the pipeline synced
  const res = await adminPosts(signed('/api/admin/posts', { media_id: NEW1, article_url: 'https://example.com/from-publish', post_id: 'p7', active: true }, d), d);
  assert.equal(res.status, 200);
  const post = await d.store.get(keys.post(NEW1));
  assert.deepEqual([post.article_url, post.label, post.gate, post.source, post.post_id], [ARTICLE, 'operator', 'off', 'next_post', 'p7'], 'only the missing post_id was filled in');
  await registerPost({ media_id: NEW2, article_url: 'https://example.com/p1' }, d, { fromPublish: true });
  await registerPost({ media_id: NEW2, article_url: 'https://example.com/p2', active: false }, d, { fromPublish: true });
  await registerPost({ media_id: NEW2, active: true }, d, { fromPublish: true });
  const pipe = await d.store.get(keys.post(NEW2));
  assert.deepEqual([pipe.article_url, pipe.active, pipe.source], ['https://example.com/p2', true, 'publish'], 'a correction and a switch back on both apply');
});

test('the report shows the newest automations, and the index is bounded', async () => {
  const d = await makeDeps({ post: false });
  const id = (i) => '180000000002' + String(i).padStart(5, '0'); // as strings: these ids are past Number precision
  for (let i = 0; i < 205; i++) await registerPost({ media_id: id(i), article_url: ARTICLE }, d);
  const posts = (await ok(d, { action: 'status' })).posts;
  assert.equal(posts.length, 200);
  assert.equal(posts[0].media_id, id(204), 'newest first');
});

test('the next-post preview says what "next" means and what is already waiting', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE, label: 'waiting one' }, d);
  const out = await ok(d, { action: 'next_preview', config: { article_url: ARTICLE } });
  assert.match(out.note, /next post published on @yourbrand by anyone or anything/);
  assert.equal(out.waiting.config.label, 'waiting one');
  const soft = await makeDeps({ env: { MIDICHAT_GATE: 'soft' } });
  assert.match((await ok(soft, { action: 'preview', media_id: MEDIA, config: {} })).preview.gate, /^soft/);
});

test('GUARD the redeliveries are capped: a keyword comment on a post the listing does not show is let go after a few', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.media = mediaAround(d).slice(2); // nothing new published yet; the commented post is not in the listing
  const unlisted = comment({ mediaId: '18000000000000050' });
  for (let i = 0; i < d.config.maxSendAttempts; i++) {
    assert.equal((await handleEvent(unlisted, d)).outcome, 'retry', `delivery ${i + 1}`);
    d.clock.advance(31_000); // Meta's later redeliveries: each one looks again
  }
  assert.equal((await handleEvent(unlisted, d)).reason, 'no_post');
  assert.ok(await d.store.get(keys.automationNext), 'and the automation keeps waiting for the real next post');
});

test('GUARD fast redeliveries inside the 30 s window do not use up the tries', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.media = mediaAround(d).slice(2); // the new post is not listed yet
  const ev = comment({ mediaId: NEW1 });
  for (let i = 0; i < 6; i++) { // Meta retries "immediately": 3 s apart
    assert.equal((await handleEvent(ev, d)).outcome, 'retry', `fast redelivery ${i + 1}`);
    d.clock.advance(3000);
  }
  d.ig.media = mediaAround(d); // now it is listed
  d.clock.advance(31_000);
  assert.equal((await handleEvent(ev, d)).outcome, 'sent');
});

test('GUARD a keyword comment on a post the listing shows is older makes one lookup, then every later comment on it is let go', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.media = mediaAround(d).slice(2); // OLD is listed, older than the automation
  for (let i = 0; i < 10; i++) assert.equal((await handleEvent(comment({ mediaId: OLD }), d)).reason, 'no_post');
  assert.equal(d.ig.calls.filter((c) => c.kind === 'media').length, 1);
});

// ---- all comments, per campaign ---------------------------------------------------------------------------------

test('all comments: any comment gets the DM, not just the keyword; the preview says so', async () => {
  const d = await makeDeps();
  await registerPost({ media_id: MEDIA, trigger: 'all' }, d);
  assert.equal((await handleEvent(comment({ text: 'this is wild' }), d)).outcome, 'sent');
  const p = await ok(d, { action: 'preview', media_id: MEDIA, config: {} });
  assert.match(p.preview.trigger, /^every comment on this post gets the DM/);
  assert.equal((await ok(d, { action: 'status' })).posts[0].trigger, 'all');
  const k = await makeDeps();
  assert.equal((await handleEvent(comment({ text: 'this is wild' }), k)).reason, 'no_keyword', 'the default stays the keyword');
});

test('GUARD all comments: a reply inside a comment thread does not trigger a DM (unless it uses the keyword)', async () => {
  const d = await makeDeps();
  await registerPost({ media_id: MEDIA, trigger: 'all' }, d);
  assert.equal((await handleEvent(comment({ text: 'lol agreed', parentId: '17900000000009999' }), d)).reason, 'reply_to_comment');
  assert.equal((await handleEvent(comment({ text: 'yes LINK', parentId: '17900000000009999' }), d)).outcome, 'sent');
});

test('GUARD all comments: one DM per person per post; commenting again is not asking again, the keyword is', async () => {
  const d = await makeDeps();
  await registerPost({ media_id: MEDIA, trigger: 'all' }, d);
  assert.equal((await handleEvent(comment({ text: 'first' }), d)).outcome, 'sent');
  d.clock.advance(30 * HOUR_MS);
  assert.equal((await handleEvent(comment({ text: 'second thought' }), d)).reason, 'already_messaged');
  assert.equal(d.ig.sent().length, 1);
  assert.equal((await handleEvent(comment({ text: 'ok LINK' }), d)).outcome, 'sent', 'the keyword is an explicit ask');
});

test('all comments on a next-post automation: the new post binds on any comment; old posts never storm', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE, trigger: 'all' }, d);
  d.ig.media = mediaAround(d);
  assert.equal((await handleEvent(comment({ mediaId: NEW1, text: 'nice' }), d)).outcome, 'sent');
  const e = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE, trigger: 'all' }, e);
  e.ig.media = mediaAround(e).slice(2); // nothing new published yet
  for (let i = 0; i < 5; i++) assert.equal((await handleEvent(comment({ mediaId: OLD, text: 'old post chat ' + i }), e)).reason, 'no_post', 'no retries');
  assert.ok(e.ig.calls.filter((c) => c.kind === 'media').length <= 1);
});

test('trigger is validated', () => {
  assert.equal(validateAutomation({ media_id: MEDIA, trigger: 'everyone' }).ok, false);
  assert.equal(validateAutomation({ media_id: MEDIA, trigger: 'all' }).ok, true);
});

test('GUARD all comments armed for the next post: ordinary comments on a post outside the listing are not redelivered', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE, trigger: 'all' }, d);
  d.ig.media = mediaAround(d).slice(2); // nothing new; the commented post is too old to be listed
  for (let i = 0; i < 5; i++) {
    assert.equal((await handleEvent(comment({ mediaId: '18000000000000050', text: 'chatting ' + i }), d)).reason, 'no_post', `comment ${i + 1}`);
    d.clock.advance(31_000);
  }
});

test('GUARD all comments: a first DM that failed to send still reaches them when Meta redelivers', async () => {
  const d = await makeDeps();
  await registerPost({ media_id: MEDIA, trigger: 'all' }, d);
  d.ig.failures.push(transientError());
  const ev = comment({ text: 'love this' });
  assert.equal((await handleEvent(ev, d)).outcome, 'retry');
  assert.equal((await handleEvent(ev, d)).outcome, 'sent', 'not "already messaged": nothing had gone out');
  const g = await makeDeps();
  await registerPost({ media_id: MEDIA, trigger: 'all', gate: 'off' }, g);
  g.ig.failures.push(transientError());
  const ev2 = comment({ text: 'love this' });
  assert.equal((await handleEvent(ev2, g)).outcome, 'retry');
  assert.equal((await handleEvent(ev2, g)).outcome, 'delivered', 'the link-in-the-reply path too');
});

test('GUARD the uncounted waits are capped too, even when other comments keep taking the lookup window', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.media = mediaAround(d).slice(2);
  const ev = comment({ mediaId: '18000000000000050' });
  const outcomes = [];
  for (let i = 0; i < 12; i++) {
    await d.store.set(keys.bindTried('18000000000000050'), { at: d.now() }, 30); // someone else just looked
    outcomes.push((await handleEvent(ev, d)).outcome);
  }
  assert.equal(outcomes.filter((o) => o === 'retry').length, 8);
  assert.equal(outcomes.at(-1), 'ignored');
});

test('GUARD a post older than the 25 newest is recognised from one direct lookup, and its comments let go', async () => {
  const d = await makeDeps({ post: false });
  await armNextPost({ article_url: ARTICLE }, d);
  d.ig.media = mediaAround(d).slice(2);
  d.ig.mediaExtra['18000000000000050'] = { id: '18000000000000050', timestamp: igTime(d.now() - 90 * 86400_000) };
  for (let i = 0; i < 5; i++) assert.equal((await handleEvent(comment({ mediaId: '18000000000000050' }), d)).reason, 'no_post');
  assert.equal(d.ig.calls.filter((c) => c.kind === 'media_one').length, 1);
});
