// The conversation state machine. No network, no clock, no randomness of its own: everything arrives in
// `deps` = { store, ig, report, config, now(), newId() }, so the whole funnel runs offline under test.
// The guards the mutation check deletes (tests/mutate.mjs) are marked GUARD.
//
// Every handler returns { outcome, reason?, ... }. outcome === 'retry' asks the HTTP layer to answer 500
// so that Meta redelivers; every other outcome is final for that event.

import { createHash } from 'node:crypto';
import { keys, TTL } from './store.mjs';
import { matchKeyword, classifyDmText } from './keyword.mjs';
import { IgError } from './ig.mjs';
import { bindNextPost, bump, registerPost } from './automations.mjs';
import { copyFor, followPrompt, linkMessage, parseArticlePayload } from './copy.mjs';
import { scheduleFollowUp } from './delay.mjs';

const ignored = (reason) => ({ outcome: 'ignored', reason });
/** A post's own keywords (words or emoji) replace the account's entirely; with none of its own, the account's apply. */
export const triggersFor = (post, config) => (post?.keywords?.length || post?.emojis?.length
  ? { words: post.keywords || [], emojis: post.emojis || [] }
  : { words: config.words, emojis: config.emojis });
/** A post may set its own gate ('hard' or 'off'); otherwise the account-wide MIDICHAT_GATE decides. */
export const gateFor = (post, config) => (post?.gate === 'hard' || post?.gate === 'off' ? post.gate : config.gate);
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const sha = (s) => createHash('sha256').update(s).digest('hex');

function allowed(config, igsid, username) {
  if (config.allowlist.size === 0) return true;
  return config.allowlist.has(String(igsid).toLowerCase()) || (!!username && config.allowlist.has(username.toLowerCase()));
}

function errInfo(e) {
  return { code: e?.code ?? null, subcode: e?.subcode ?? null, status: e?.status ?? null, error: e?.message ?? 'error' };
}

async function saveUser(store, user) {
  await store.set(keys.user(user.igsid), user, TTL.user);
}

/** Send `rich`; if Meta definitely rejects it (not a timeout), send `plain` once instead. */
async function sendWithFallback(send, rich, plain) {
  try {
    return { result: await send(rich), shape: 'rich' };
  } catch (e) {
    if (e?.transient || !plain || JSON.stringify(plain) === JSON.stringify(rich)) throw e;
    return { result: await send(plain), shape: 'text', richError: errInfo(e) };
  }
}

// --------------------------------------------------------------------------------------------------
// GUARD (follow gate). The ONLY place that decides whether someone may have the link. It asks Instagram;
// it never takes the person's word for it, and anything other than a literal `true` counts as not following.
// A failed check is not a pass in 'hard' mode. 'soft' asks for the follow but delivers on the claim anyway;
// 'off' does not check at all. The mode is the operator's decision (MIDICHAT_GATE, or per post).
// --------------------------------------------------------------------------------------------------
export async function followGate(igsid, deps, { onClaim, gate = deps.config.gate }) {
  const { ig } = deps;
  if (gate === 'off') return { pass: true, follows: null, error: null };
  let follows = false;
  let error = null;
  try {
    const profile = await ig.getProfile(igsid);
    follows = profile?.is_user_follow_business === true;
  } catch (e) {
    error = e;
  }
  if (follows) return { pass: true, follows: true, error: null };
  if (gate === 'soft' && onClaim) return { pass: true, follows: false, error };
  return { pass: false, follows: false, error };
}

async function ensureLink(igsid, mediaId, post, conv, deps) {
  const { store, now, newId, config } = deps;
  if (!conv.link_id) {
    conv.link_id = newId();
    await store.set(keys.link(conv.link_id), { igsid, media_id: mediaId, url: post.article_url, created_at: now() }, TTL.link);
  }
  return `${config.baseUrl}/r/${conv.link_id}`;
}

// --------------------------------------------------------------------------------------------------
// Plumbing shared by both handlers.
// --------------------------------------------------------------------------------------------------

/**
 * One handler at a time per person. Meta delivers a comment and a tap as separate, unordered POSTs, and
 * both read-modify-write the same user and conversation records. Whoever loses the lock asks for redelivery.
 */
async function withUserLock(igsid, deps, fn) {
  const { store, now } = deps;
  if (!(await store.setNX(keys.lock(igsid), { at: now() }, TTL.lock))) return { outcome: 'retry', reason: 'busy' };
  try {
    return await fn();
  } finally {
    await store.del(keys.lock(igsid)).catch(() => {});
  }
}

/**
 * What to do when handling a claimed event threw. Anything that is not a definite "no" from Instagram
 * (a timeout, a rate limit, a store outage, a bug) releases the claim so Meta's redelivery can try again,
 * but only `maxSendAttempts` times per event: redelivery runs for 36 hours, and an uncapped retry is a DM
 * storm. `tries` is undefined when the store failed before the attempt could even be counted.
 */
async function afterFailure(e, { claimKey, tries, kind, detail }, deps) {
  const { store, report, config } = deps;
  const retryable = e?.transient === true || !(e instanceof IgError);
  if (retryable && (tries === undefined || tries < config.maxSendAttempts)) {
    await store.del(claimKey).catch(() => {});
    if (!(e instanceof IgError)) await report.failure('store_or_internal_error', { error: e?.message, during: kind });
    return { outcome: 'retry', reason: e instanceof IgError ? 'transient_send_error' : 'internal_error' };
  }
  await report.failure(kind, { ...errInfo(e), ...detail });
  return { outcome: 'failed', reason: kind };
}

/** A DM with a plain-text fallback; reports when Instagram refuses the rich shape. */
async function sendDm(igsid, rich, plain, what, deps) {
  const sent = await sendWithFallback((m) => deps.ig.sendMessage(igsid, m), rich, plain);
  if (sent.richError) await deps.report.failure('dm_rich_rejected', { ...sent.richError, what });
  return sent;
}

// --------------------------------------------------------------------------------------------------
// A comment arrived.
// --------------------------------------------------------------------------------------------------
/**
 * A keyword comment on a post with no automation, while one is waiting for the next post: this may be that
 * post. Attach it now, so the first commenters are not left for the cron. Returns 'retry' when Meta should
 * redeliver the comment (a binder is at work, Instagram is slow to list the new post, or it blinked), at most
 * a few times per comment; after that it is taken to be an older post.
 */
async function bindForComment(ev, deps) {
  const { store, config, report, now } = deps;
  const armed = await store.get(keys.automationNext);
  if (!armed) return null;
  const c = armed.config || {};
  const triggers = triggersFor(c, config);
  const everyComment = c.trigger === 'all';
  const keyworded = matchKeyword(ev.text, triggers).matched;
  // GUARD (lookups): only a comment that would trigger the waiting automation is worth a call to Instagram.
  if ((!everyComment && !keyworded) || (everyComment && ev.parentId && !keyworded)) return null;
  if (!allowed(config, ev.from.id, ev.from.username)) return null;
  if (await store.get(keys.bindOld(ev.mediaId))) return null; // the listing already showed this post is older
  let looked = false;
  if (await store.setNX(keys.bindTried(ev.mediaId), { at: now() }, 30)) { // one lookup per post per 30 s
    looked = true;
    try {
      const out = await bindNextPost(deps, { about: ev.mediaId });
      if (out.about === 'older') {
        // GUARD (old posts): published before the automation was armed, so never the next post: stop here.
        await store.set(keys.bindOld(ev.mediaId), { at: now() }, 86400);
        return null;
      }
    } catch (e) {
      if (e instanceof IgError && !e.transient) {
        await report.failure('next_post_bind_failed', errInfo(e)); // a dead token is not fixed by retrying
        return null;
      }
      await store.del(keys.bindTried(ev.mediaId)).catch(() => {}); // a blip: the next redelivery may look again
    }
  }
  if (await store.get(keys.post(ev.mediaId))) return null; // attached, by us or by the binder at work
  const busy = !!(await store.get(keys.bindLock));
  // An all-comments automation matches every comment on every older post too: wait only while a binder is
  // actually at work, or ordinary comments on old posts would each be redelivered.
  if (everyComment && !keyworded && !busy) return null;
  // Inside the 30 s window, with nobody at work: wait for the next lookup without spending a try, but not
  // forever (another commenter can keep taking the window).
  if (!looked && !busy) return (await store.incr(keys.tries('w', ev.commentId), TTL.event)) <= 8 ? 'retry' : null;
  // GUARD (never drop, never storm): redelivery, capped per comment (only deliveries that looked, or found a binder at work, count).
  const tries = await store.incr(keys.tries('b', ev.commentId), TTL.event);
  return tries <= config.maxSendAttempts ? 'retry' : null;
}

export async function handleComment(ev, deps) {
  const { store, config } = deps;
  if (!config.enabled) return ignored('disabled');
  if (!ev.commentId || !ev.from?.id || !ev.mediaId) return ignored('malformed');
  if (config.accountId && ev.accountId && ev.accountId !== config.accountId) return ignored('other_account');
  const igsid = ev.from.id;
  if (igsid === config.accountId || (!!config.ownUsername && (ev.from.username || '').toLowerCase() === config.ownUsername)) return ignored('self');

  let post = await store.get(keys.post(ev.mediaId));
  if (!post) {
    if ((await bindForComment(ev, deps)) === 'retry') return { outcome: 'retry', reason: 'next_post_pending' };
    post = await store.get(keys.post(ev.mediaId));
  }
  if (!post && config.ownUsername && config.baseUrlOk && matchKeyword(ev.text, { words: config.words, emojis: config.emojis }).matched) {
    // any new video, listed or not (trial Reels too): an account-wide keyword on an unmapped post attaches the default DM thread
    try { await registerPost({ media_id: ev.mediaId, article_url: `https://ig.me/m/${config.ownUsername}` }, deps); } catch { /* falls through to no_post */ }
    post = await store.get(keys.post(ev.mediaId));
  }
  if (!post || post.active === false) return ignored('no_post'); // old or unmapped post: nothing to send
  const triggers = triggersFor(post, config);
  const keyworded = matchKeyword(ev.text, triggers).matched;
  const everyComment = post.trigger === 'all'; // the per-campaign choice (automations.mjs)
  if (!everyComment && !keyworded) return ignored('no_keyword');
  // GUARD (all comments, threads): a reply inside a comment thread is a conversation, not a request.
  if (everyComment && ev.parentId && !keyworded) return ignored('reply_to_comment');
  if (!allowed(config, igsid, ev.from.username)) return ignored('not_allowlisted');

  return withUserLock(igsid, deps, () => commentLocked(ev, post, deps, { explicit: keyworded }));
}

async function commentLocked(ev, post, deps, { explicit = true } = {}) {
  const { store, ig, report, config, now } = deps;
  const C = copyFor(config.handle);
  const igsid = ev.from.id;
  const existing = await store.get(keys.user(igsid));
  if (existing?.opted_out) return ignored('opted_out');

  const convKey = keys.conv(igsid, ev.mediaId);
  let conv = await store.get(convKey);
  // GUARD (all comments, one DM per person per post): commenting again is not asking again, unless they use
  // the keyword.
  // "Messaged" means something went out: the record is written before the send, and a send that failed is
  // redelivered by Meta and must still reach them.
  if (post.trigger === 'all' && !explicit && conv && (conv.opener_sent || conv.state === 'LINK_SENT')) return ignored('already_messaged');
  if (conv?.state === 'LINK_SENT' && now() - (conv.last_link_at || 0) < config.resendCooldownMs) {
    return ignored('already_delivered');
  }
  if (conv?.state === 'AWAITING_FOLLOW' && conv.opener_sent && now() - conv.opener_at < config.openerCooldownMs) {
    return ignored('opener_cooldown'); // the first DM is already sitting in their inbox or requests
  }

  // GUARD (one reply per comment). Meta allows exactly one private reply per comment and redelivers
  // webhooks for 36 hours. The claim is atomic (SET NX) and taken BEFORE anything is sent.
  const claimKey = keys.reply(ev.commentId);
  const claimed = await store.setNX(claimKey, { at: now() }, TTL.reply);
  if (!claimed) return ignored('duplicate_comment');
  const gate = gateFor(post, config);
  const copy = post.copy || {};

  let tries;
  try {
    tries = await store.incr(keys.tries('c', ev.commentId), TTL.event);
    if (tries === 1) {
      if ((await store.incr(keys.rate(igsid, day(now())), TTL.rate)) > config.dailyOpenerLimit) return ignored('rate_limited');
      // The account-wide ceiling: a crowd (or a bot farm) must not be able to make the account look like a spammer.
      if ((await store.incr(keys.globalRate(day(now())), TTL.rate)) > config.dailyGlobalLimit) {
        await report.failure('global_rate_limited', { limit: config.dailyGlobalLimit });
        return ignored('global_rate_limited');
      }
    }

    const user = existing || { igsid, first_seen: now() };
    user.username = ev.from.username || user.username || null;
    if (!conv) await store.push(keys.userConvs(igsid), ev.mediaId, TTL.index); // GUARD (erasure index): refreshed by every push, so it outlives every conversation it names
    conv = conv || { igsid, media_id: ev.mediaId, created_at: now(), false_claims: 0, checks: [] };
    conv.comment_id = ev.commentId;

    // Someone who already got this link, or who has messaged us before and provably follows, skips the dance.
    if (tries === 1) await bump(store, ev.mediaId, 'comments');
    let direct = conv.state === 'LINK_SENT';
    if (!direct && (gate === 'off' || user.has_messaged)) {
      direct = (await followGate(igsid, deps, { onClaim: false, gate })).pass;
    }

    if (direct) {
      const again = conv.state === 'LINK_SENT';
      const lead = again ? C.linkAgain : copy.link_line || (gate === 'off' ? C.noGate : C.knownFollower);
      const url = await ensureLink(igsid, ev.mediaId, post, conv, deps);
      await saveUser(store, user);
      await store.set(convKey, conv, TTL.conversation);
      const shape = config.firstMessage === 'button' ? 'button' : 'text';
      await sendWithFallback((m) => ig.sendPrivateReply(ev.commentId, m), linkMessage(C, shape, url, lead, copy), linkMessage(C, 'text', url, lead));
      Object.assign(conv, { state: 'LINK_SENT', link_sent_at: conv.link_sent_at || now(), last_link_at: now() });
      await store.set(convKey, conv, TTL.conversation);
      await bump(store, ev.mediaId, 'replies');
      if (!again) await bump(store, ev.mediaId, 'delivered');
      return { outcome: 'delivered', via: 'private_reply' };
    }

    // Written BEFORE the send: if the send times out after Meta accepted it, the person's tap still finds a conversation.
    Object.assign(conv, { state: 'AWAITING_FOLLOW', opener_at: now(), opener_sent: false });
    user.pending = [...(user.pending || []).filter((m) => m !== ev.mediaId), ev.mediaId].slice(-10);
    await saveUser(store, user);
    await store.set(convKey, conv, TTL.conversation);
    const sent = await sendWithFallback(
      (m) => ig.sendPrivateReply(ev.commentId, m),
      followPrompt(C, config.firstMessage, ev.mediaId, 'opener', copy),
      followPrompt(C, 'text', ev.mediaId, 'opener'),
    );
    Object.assign(conv, { opener_sent: true, opener_shape: sent.shape });
    await store.set(convKey, conv, TTL.conversation);
    await bump(store, ev.mediaId, 'replies');
    if (sent.richError) await report.failure('private_reply_rich_rejected', { ...sent.richError, mode: config.firstMessage });
    return { outcome: 'sent', shape: sent.shape };
  } catch (e) {
    return afterFailure(e, { claimKey, tries, kind: 'private_reply_failed', detail: { comment: ev.commentId, media: ev.mediaId } }, deps);
  }
}

// --------------------------------------------------------------------------------------------------
// A DM, a quick-reply tap or a button postback arrived.
// --------------------------------------------------------------------------------------------------
export async function handleMessage(ev, deps) {
  const { config } = deps;
  if (!config.enabled) return ignored('disabled');
  if (ev.type === 'message' && (ev.isEcho || ev.isDeleted)) return ignored('echo_or_deleted');
  const igsid = ev.senderId;
  if (!igsid || !ev.mid) return ignored('malformed');
  if (igsid === config.accountId) return ignored('self');
  if (config.accountId && ev.accountId && ev.accountId !== config.accountId) return ignored('other_account');
  return withUserLock(igsid, deps, () => messageLocked(ev, deps));
}

async function messageLocked(ev, deps) {
  const { store, ig, config, now } = deps;
  const C = copyFor(config.handle);
  const igsid = ev.senderId;

  // The funnel only ever talks to people who started it with a keyword comment. Anyone else's DMs belong
  // to the humans who run the account: no record is made and nothing is sent.
  const user = await store.get(keys.user(igsid));
  if (!user) return ignored('not_in_funnel');
  if (!allowed(config, igsid, user.username)) return ignored('not_allowlisted');

  // Idempotency on Meta's redeliveries. The message id is hashed: it is opaque text and becomes a store key.
  const eventId = sha(ev.mid).slice(0, 40);
  const claimKey = keys.event(eventId);
  if (!(await store.setNX(claimKey, { at: now() }, TTL.event))) return ignored('duplicate_event');

  let tries;
  try {
    tries = await store.incr(keys.tries('m', eventId), TTL.event);
    user.has_messaged = true; // this is what Meta calls user consent for the profile lookup
    user.last_inbound_at = now();

    const payload = ev.type === 'postback' ? ev.payload : ev.quickReplyPayload;
    const intent = ev.type === 'message' && !payload ? classifyDmText(ev.text) : 'none';
    const reply = (message) => ig.sendMessage(igsid, message);

    if (user.opted_out) {
      if (intent !== 'start') return ignored('opted_out');
      user.opted_out = false;
      await saveUser(store, user);
      await reply({ text: C.restarted });
      return { outcome: 'opted_in' };
    }
    if (intent === 'stop') {
      Object.assign(user, { opted_out: true, opted_out_at: now(), pending: [] });
      await saveUser(store, user); // recorded first: the opt-out holds even if the confirmation cannot be sent
      try {
        await reply({ text: C.stopped });
      } catch (e) {
        await deps.report.failure('dm_send_failed', { ...errInfo(e), what: 'stop_confirmation' });
      }
      return { outcome: 'opted_out' };
    }

    const mediaId = parseArticlePayload(payload) || (intent === 'follow_claim' ? (user.pending || []).at(-1) : null);
    if (mediaId) return await handleFollowClaim(igsid, String(mediaId), user, deps);

    await saveUser(store, user);
    return ignored('no_intent'); // free text we do not understand: a person will read it, the funnel stays quiet
  } catch (e) {
    return afterFailure(e, { claimKey, tries, kind: 'dm_send_failed', detail: {} }, deps);
  }
}

async function handleFollowClaim(igsid, mediaId, user, deps) {
  const { store, report, config, now } = deps;
  const C = copyFor(config.handle);
  const post = await store.get(keys.post(mediaId));
  const convKey = keys.conv(igsid, mediaId);
  const conv = await store.get(convKey);
  await saveUser(store, user);
  if (!post || post.active === false) return ignored('no_post');
  if (!conv) return ignored('no_conversation'); // a SEND / FOLLOWED payload we never issued to this person

  const richLink = config.richDm ? 'button' : 'text';
  const gateMode = gateFor(post, config);
  const copy = post.copy || {};
  if (conv.state === 'LINK_SENT') {
    if (now() - (conv.last_link_at || 0) < config.resendCooldownMs) return ignored('already_delivered');
    const again = await ensureLink(igsid, mediaId, post, conv, deps);
    await sendDm(igsid, linkMessage(C, richLink, again, C.linkAgain, copy), linkMessage(C, 'text', again, C.linkAgain), 'link_again', deps);
    conv.last_link_at = now();
    await store.set(convKey, conv, TTL.conversation);
    return { outcome: 'delivered', via: 'dm_resend' };
  }

  // Every tap costs a Graph API call, so taps are budgeted: one person cannot spend the app's quota.
  if (gateMode !== 'off' && (await store.incr(keys.checks(igsid, day(now())), TTL.rate)) > config.dailyCheckLimit) {
    return ignored('check_limit');
  }
  const gate = await followGate(igsid, deps, { onClaim: true, gate: gateMode });
  const check = { at: now(), follows: gate.follows, ...(gate.error ? { error: gate.error.code ?? 'error' } : {}) };

  if (!gate.pass) {
    if (gate.error) await report.failure('follow_check_failed', errInfo(gate.error));
    const claims = (conv.false_claims || 0) + 1;
    if (claims <= config.maxNudges) {
      const mode = config.richDm ? 'button' : 'text'; // a button in the bubble, like the opener
      const variant = gate.error ? 'check_failed' : 'not_yet';
      await sendDm(igsid, followPrompt(C, mode, mediaId, variant, copy), followPrompt(C, 'text', mediaId, variant), 'nudge', deps);
      await bump(store, mediaId, 'nudges');
    }
    // Counted only AFTER the nudge went out: a redelivered tap whose send failed must not use up the budget.
    Object.assign(conv, { false_claims: claims, checks: [...(conv.checks || []).slice(-9), check] });
    await store.set(convKey, conv, TTL.conversation);
    if (claims > config.maxNudges) return ignored('nudge_limit'); // we keep checking, we stop talking
    return { outcome: 'nudged', reason: gate.error ? 'check_failed' : 'not_following' };
  }

  const url = await ensureLink(igsid, mediaId, post, conv, deps);
  await store.set(convKey, conv, TTL.conversation); // the link id survives even if the send below fails
  await sendDm(igsid, linkMessage(C, richLink, url, copy.link_line, copy), linkMessage(C, 'text', url), 'link', deps);
  try { // second message right away, third one 20 minutes later; neither may break the delivery above
    await sendDm(igsid, { text: C.interested }, { text: C.interested }, 'link_extra', deps);
    await scheduleFollowUp(igsid);
  } catch { /* the details were delivered; the extras are best-effort */ }
  await bump(store, mediaId, 'delivered');
  Object.assign(conv, {
    state: 'LINK_SENT', link_sent_at: now(), last_link_at: now(), followed_at_delivery: gate.follows,
    checks: [...(conv.checks || []).slice(-9), check],
  });
  await store.set(convKey, conv, TTL.conversation);
  user.pending = (user.pending || []).filter((m) => m !== mediaId);
  await saveUser(store, user);
  return { outcome: 'delivered', via: 'dm' };
}

// --------------------------------------------------------------------------------------------------
// /r/<id>: count the click, then send them on. The destination only ever comes from our own store.
// --------------------------------------------------------------------------------------------------
const PREVIEW_BOTS = /facebookexternalhit|facebot|meta-externalagent|instagram.*preview|slackbot|twitterbot|whatsapp|telegrambot|discordbot|bot\b|crawler|spider|preview/i;

export async function handleClick(linkId, { userAgent = '', method = 'GET' }, deps) {
  const { store, config, now } = deps;
  if (typeof linkId !== 'string' || !/^[A-Za-z0-9]{8,32}$/.test(linkId)) return { status: 404 };
  const link = await store.get(keys.link(linkId));
  if (!link?.url) return { status: 302, location: config.fallbackUrl, counted: false };
  // Link-preview fetchers open every URL sent in a DM. They are not readers.
  const counted = method === 'GET' && !PREVIEW_BOTS.test(userAgent);
  if (counted) {
    // The total is a counter; timestamps are kept only up to a cap, so a loop of GETs cannot grow the store.
    const n = await store.incr(keys.clickCount(linkId), TTL.link);
    if (n <= config.maxClicksLogged) await store.push(keys.clicks(linkId), { at: now() }, TTL.link);
    await bump(store, link.media_id, 'clicks');
  }
  return { status: 302, location: link.url, counted };
}

// --------------------------------------------------------------------------------------------------
// Per-post mapping: written by the operator (the CLI) or by a publishing pipeline (automations.mjs).
// --------------------------------------------------------------------------------------------------
export { validatePost, registerPost } from './automations.mjs';

/**
 * Data-deletion request: everything we hold about one Instagram user. Works from the per-person index,
 * not from the user record, so it is complete even after the user record itself has expired.
 */
export async function eraseUser(igsid, deps) {
  const { store, now } = deps;
  let found = (await store.get(keys.user(igsid))) !== null;
  for (const mediaId of new Set(await store.list(keys.userConvs(igsid)))) {
    const conv = await store.get(keys.conv(igsid, mediaId));
    if (!conv) continue;
    found = true;
    if (conv.link_id) {
      await store.del(keys.link(conv.link_id));
      await store.del(keys.clicks(conv.link_id));
      await store.del(keys.clickCount(conv.link_id));
    }
    await store.del(keys.conv(igsid, mediaId));
  }
  for (const d of [day(now()), day(now() - 86400000), day(now() - 2 * 86400000)]) {
    await store.del(keys.rate(igsid, d));
    await store.del(keys.checks(igsid, d));
  }
  await store.del(keys.userConvs(igsid));
  await store.del(keys.user(igsid));
  return { ok: true, erased: found };
}

export async function handleEvent(ev, deps) {
  if (ev?.type === 'comment') return handleComment(ev, deps);
  if (ev?.type === 'message' || ev?.type === 'postback') return handleMessage(ev, deps);
  return ignored('unknown_event');
}
