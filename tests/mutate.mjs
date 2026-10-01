#!/usr/bin/env node
// Mutation check: delete one guard at a time and demand that the suite notices.
// Works on a throwaway COPY (never the working tree). Exit 0 only if every mutant is killed.
//   npm run mutate
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const MUTANTS = [
  // ---- the three guards everything else rests on
  { id: 'M1', guard: 'signature check deleted from the webhook receiver', file: 'api/_lib/http.mjs',
    find: /  if \(!verifyMetaSignature\(raw, request\.headers\.get\('x-hub-signature-256'\), deps\.config\.secrets\.metaAppSecrets\)\) \{\n    return text\(401, 'bad signature'\);\n  \}\n/, replace: '' },
  { id: 'M2', guard: 'one-reply-per-comment guard deleted', file: 'api/_lib/funnel.mjs',
    find: "  if (!claimed) return ignored('duplicate_comment');\n", replace: '' },
  { id: 'M3', guard: 'follow gate deleted (everyone passes)', file: 'api/_lib/funnel.mjs',
    find: '  return { pass: false, follows: false, error };', replace: '  return { pass: true, follows: false, error };' },
  // ---- signatures and secrets
  { id: 'M4', guard: 'verifyMetaSignature accepts any well-formed header', file: 'api/_lib/signature.mjs',
    find: '    if (safeEqualHex(hmacHex(secret, rawBody), given)) ok = true;', replace: '    ok = true;' },
  { id: 'M5', guard: 'signature does not fail closed with no secret configured', file: 'api/_lib/signature.mjs',
    find: '  if (usable.length === 0) return false;\n', replace: "  if (usable.length === 0) usable.push('');\n" },
  { id: 'M13', guard: 'admin signature check deleted', file: 'api/_lib/http.mjs',
    find: "  if (!ok) return { error: text(401, 'bad signature') };\n", replace: '' },
  { id: 'M14', guard: 'admin replay window deleted', file: 'api/_lib/signature.mjs',
    find: ' || Math.abs(nowMs - ts) > ADMIN_MAX_SKEW_MS', replace: '' },
  { id: 'M21', guard: 'the cron route answers without its secret', file: 'api/_lib/http.mjs',
    find: "  if (!secret || !safeEqualString(request.headers.get('authorization') || '', `Bearer ${secret}`)) return text(401, 'unauthorized');\n", replace: '' },
  // ---- the follow gate
  { id: 'M6', guard: 'follow check accepts anything truthy instead of a literal true', file: 'api/_lib/funnel.mjs',
    find: 'follows = profile?.is_user_follow_business === true;', replace: 'follows = !!profile?.is_user_follow_business;' },
  { id: 'M7', guard: 'a failed follow check counts as following', file: 'api/_lib/funnel.mjs',
    find: '  } catch (e) {\n    error = e;\n  }\n  if (follows)', replace: '  } catch (e) {\n    error = e;\n    follows = true;\n  }\n  if (follows)' },
  { id: 'AU6', guard: 'per-post gate ignored (the global gate always decides)', file: 'api/_lib/funnel.mjs',
    find: "export const gateFor = (post, config) => (post?.gate === 'hard' || post?.gate === 'off' ? post.gate : config.gate);",
    replace: 'export const gateFor = (post, config) => config.gate;' },
  // ---- who gets answered
  { id: 'M8', guard: 'DM idempotency (duplicate_event) deleted', file: 'api/_lib/funnel.mjs',
    find: "  if (!(await store.setNX(claimKey, { at: now() }, TTL.event))) return ignored('duplicate_event');\n", replace: '' },
  { id: 'M9', guard: 'strangers\' DMs are answered (not_in_funnel deleted)', file: 'api/_lib/funnel.mjs',
    find: "  if (!user) return ignored('not_in_funnel');\n", replace: "  if (!user) user = { igsid };\n", also: [['  const user = await store.get(keys.user(igsid));\n  if (!user)', '  let user = await store.get(keys.user(igsid));\n  if (!user)']] },
  { id: 'M10', guard: 'opt-out ignored at comment time', file: 'api/_lib/funnel.mjs',
    find: "  if (existing?.opted_out) return ignored('opted_out');\n", replace: '' },
  { id: 'M11', guard: 'kill switch ignored (MIDICHAT_ENABLED not checked for comments)', file: 'api/_lib/funnel.mjs',
    find: "  const { store, config } = deps;\n  if (!config.enabled) return ignored('disabled');\n  if (!ev.commentId", replace: "  const { store, config } = deps;\n  if (!ev.commentId" },
  { id: 'M11b', guard: 'kill switch ignored for DMs', file: 'api/_lib/funnel.mjs',
    find: "  if (!config.enabled) return ignored('disabled');\n  if (ev.type === 'message' && (ev.isEcho", replace: "  if (ev.type === 'message' && (ev.isEcho" },
  { id: 'M12', guard: 'allowlist ignored for comments', file: 'api/_lib/funnel.mjs',
    find: "  if (!allowed(config, igsid, ev.from.username)) return ignored('not_allowlisted');\n", replace: '' },
  { id: 'M12b', guard: 'allowlist ignored for DMs', file: 'api/_lib/funnel.mjs',
    find: "  if (!allowed(config, igsid, user.username)) return ignored('not_allowlisted');\n", replace: '' },
  { id: 'R16', guard: 'STOP acknowledged before it is recorded', file: 'api/_lib/funnel.mjs',
    find: "      await saveUser(store, user); // recorded first: the opt-out holds even if the confirmation cannot be sent\n", replace: '' },
  { id: 'R14', guard: '"done" / "follow" treated as a follow claim', file: 'api/_lib/keyword.mjs',
    find: "const FOLLOW_CLAIM = new Set(['followed',", replace: "const FOLLOW_CLAIM = new Set(['done', 'follow', 'i did', 'following', 'followed'," },
  { id: 'K1', guard: 'a default keyword appears out of nowhere', file: 'api/_lib/config.mjs',
    find: '  const { words, emojis } = splitKeywords(list(env.MIDICHAT_KEYWORDS));', replace: "  const { words, emojis } = splitKeywords([...list(env.MIDICHAT_KEYWORDS), 'LINK']);" },
  { id: 'K2', guard: 'MIDICHAT_ENABLED is read loosely', file: 'api/_lib/config.mjs',
    find: "    enabled: env.MIDICHAT_ENABLED === 'true' && baseUrlOk,", replace: "    enabled: !!env.MIDICHAT_ENABLED && baseUrlOk," },
  // ---- links, clicks, input
  { id: 'M17', guard: 'raw URL sent instead of the /r/ redirect (clicks uncounted)', file: 'api/_lib/funnel.mjs',
    find: '  return `${config.baseUrl}/r/${conv.link_id}`;', replace: '  return post.article_url;' },
  { id: 'M18', guard: 'preview bots counted as readers', file: 'api/_lib/funnel.mjs',
    find: "  const counted = method === 'GET' && !PREVIEW_BOTS.test(userAgent);", replace: "  const counted = method === 'GET';" },
  { id: 'M19', guard: 'article_url scheme not validated (javascript: accepted)', file: 'api/_lib/automations.mjs',
    find: "if ((u.protocol === 'https:' || u.protocol === 'http:') && u.href", replace: 'if (u.href' },
  { id: 'R7', guard: 'click log uncapped', file: 'api/_lib/funnel.mjs',
    find: "    if (n <= config.maxClicksLogged) await store.push", replace: "    if (n > 0) await store.push" },
  { id: 'R15', guard: 'ids containing ":" accepted into store keys', file: 'api/_lib/parse.mjs',
    find: "const ID = /^[0-9A-Za-z_-]{1,128}$/;", replace: "const ID = /^[0-9A-Za-z_.:-]{1,128}$/;" },
  { id: 'M20', guard: 'opener cooldown deleted (every comment re-prompts)', file: 'api/_lib/funnel.mjs',
    find: "    return ignored('opener_cooldown');", replace: '    void 0;' },
  // ---- failures, redelivery, concurrency, budgets
  { id: 'R1', guard: 'store/internal errors no longer release the claim (a blip eats the comment, or a STOP)', file: 'api/_lib/funnel.mjs',
    find: "  const retryable = e?.transient === true || !(e instanceof IgError);", replace: "  const retryable = e instanceof IgError && e.transient === true;" },
  { id: 'R2', guard: 'retry cap per event deleted (36-hour DM storm)', file: 'api/_lib/funnel.mjs',
    find: "  if (retryable && (tries === undefined || tries < config.maxSendAttempts)) {", replace: "  if (retryable) {" },
  { id: 'R3', guard: 'per-person lock deleted (comment and tap clobber each other)', file: 'api/_lib/funnel.mjs',
    find: "  if (!(await store.setNX(keys.lock(igsid), { at: now() }, TTL.lock))) return { outcome: 'retry', reason: 'busy' };\n", replace: '' },
  { id: 'R4', guard: 'false claims counted before the nudge is sent (redelivery burns the budget)', file: 'api/_lib/funnel.mjs',
    find: "    const claims = (conv.false_claims || 0) + 1;\n", replace: "    const claims = (conv.false_claims || 0) + 1;\n    await store.set(convKey, { ...conv, false_claims: claims }, TTL.conversation);\n" },
  { id: 'R5', guard: 'daily follow-check budget deleted', file: 'api/_lib/funnel.mjs',
    find: "    return ignored('check_limit');", replace: '    void 0;' },
  { id: 'R6', guard: 'account-wide daily ceiling deleted', file: 'api/_lib/funnel.mjs',
    find: "        return ignored('global_rate_limited');", replace: '        void 0;' },
  { id: 'R10', guard: 'erasure walks the user record instead of the index (misses expired users)', file: 'api/_lib/funnel.mjs',
    find: "  let found = (await store.get(keys.user(igsid))) !== null;\n", replace: "  let found = (await store.get(keys.user(igsid))) !== null;\n  if (!found) return { ok: true, erased: false };\n" },
  { id: 'U2', guard: 'the erasure index is not refreshed on later conversations (a returning reader\'s newest conversation outlives it)', file: 'api/_lib/store.mjs',
    find: "      data.set(key, { v: JSON.stringify(list), exp: ttlSec ? exp(ttlSec) : e ? e.exp : null }); // a TTL on push always refreshes", replace: "      data.set(key, { v: JSON.stringify(list), exp: e ? e.exp : exp(ttlSec) });" },
  { id: 'U3', guard: 'Upstash: EXPIRE only on the first push', file: 'api/_lib/store.mjs',
    find: "      if (ttlSec) await cmd('EXPIRE', key, ttlSec); // refreshed on every push", replace: "      if (n === 1 && ttlSec) await cmd('EXPIRE', key, ttlSec); //" },
  { id: 'AU33', guard: 'the cron skips the token check while the funnel is off', file: 'api/_lib/http.mjs',
    find: "  const enabled = deps.config.enabled;\n  try {", replace: "  const enabled = deps.config.enabled;\n  if (!enabled) return json(200, { ok: true, enabled, bound });\n  try {" },
  { id: 'U1', guard: 'Upstash MGET sent with no keys', file: 'api/_lib/store.mjs',
    find: '      if (!list.length) return [];\n', replace: '' },
  { id: 'W2', guard: 'webhook lines auto-link URLs and mentions', file: 'api/_lib/report.mjs',
    find: "{ type: 'mrkdwn', text: line, verbatim: true }", replace: "{ type: 'mrkdwn', text: line }" },
  { id: 'W3', guard: 'the reporter says every kind every time (no hourly dedupe)', file: 'api/_lib/report.mjs',
    find: '        if (!first) return;\n', replace: '' },
  // ---- the message shapes
  { id: 'B1', guard: 'the opener asks for the follow in a tap-less chip again instead of a Send me the link button', file: 'api/_lib/copy.mjs',
    find: "      opener: [copy.opener || C.openerButton, copy.send_button || C.sendButton, sendPayload(mediaId)],", replace: "      opener: [copy.opener || C.openerButton, followed, followedPayload(mediaId)]," },
  { id: 'B2', guard: 'nudges go back to quick-reply chips', file: 'api/_lib/funnel.mjs',
    find: "      const mode = config.richDm ? 'button' : 'text';", replace: "      const mode = config.richDm ? 'quick_reply' : 'text';" },
  // ---- per-post automations
  { id: 'AU1', guard: 'automations endpoint skips the admin signature', file: 'api/_lib/http.mjs',
    find: "export async function adminAutomations(request, deps) {\n  const { body, error } = await adminBody(request, deps);\n  if (error) return error;",
    replace: "export async function adminAutomations(request, deps) {\n  const body = JSON.parse(Buffer.from(await request.arrayBuffer()).toString('utf8'));" },
  { id: 'AU1b', guard: 'erase endpoint skips the admin signature', file: 'api/_lib/http.mjs',
    find: "export async function adminErase(request, deps) {\n  const { body, error } = await adminBody(request, deps);\n  if (error) return error;",
    replace: "export async function adminErase(request, deps) {\n  const body = JSON.parse(Buffer.from(await request.arrayBuffer()).toString('utf8'));" },
  { id: 'AU2', guard: 'next post binds a post published BEFORE it was armed', file: 'api/_lib/automations.mjs',
    find: '&& Number.isFinite(m.t) && m.t > armed.armed_at)', replace: '&& Number.isFinite(m.t))' },
  { id: 'AU3', guard: 'next post binds the latest new post instead of the first', file: 'api/_lib/automations.mjs',
    find: '      .sort((a, b) => a.t - b.t);', replace: '      .sort((a, b) => b.t - a.t);' },
  { id: 'AU4', guard: 'the armed automation is not used up (it binds again to a later post)', file: 'api/_lib/automations.mjs',
    find: '    if (still && still.armed_at === armed.armed_at) await store.del(keys.automationNext); // a newer one armed meanwhile stays\n', replace: '' },
  { id: 'AU5', guard: 'preview writes to the store', file: 'api/_lib/http.mjs',
    find: "        return json(200, { ok: true, updates_existing: !!existing,", replace: "        await deps.store.set('preview:leak', post);\n        return json(200, { ok: true, updates_existing: !!existing," },
  { id: 'AU8', guard: 'button labels longer than Meta allows are accepted', file: 'api/_lib/automations.mjs',
    find: "send_button: 20, followed_button: 20, link_button: 20 };", replace: "send_button: 200, followed_button: 200, link_button: 200 };" },
  { id: 'AU9', guard: 'an update overwrites the automation instead of merging (a sync wipes the operator\'s settings)', file: 'api/_lib/automations.mjs',
    find: '    post = { ...existing, ...fields, ...(copy !== undefined ? { copy } : {}), updated_at: deps.now() };', replace: '    post = { media_id: mediaId, ...fields, updated_at: deps.now() };' },
  { id: 'AU10', guard: 'a new automation without a link is accepted', file: 'api/_lib/automations.mjs',
    find: "  if (!existing && !fields.article_url) return { ok: false, errors: ['a new automation needs a link (article_url)'] };\n", replace: '' },
  { id: 'AU11', guard: 'a failing counter throws into the funnel', file: 'api/_lib/automations.mjs',
    find: "  try {\n    await store.incr(keys.stat(mediaId, kind), TTL.link);\n  } catch { /* counting is best effort */ }",
    replace: '  await store.incr(keys.stat(mediaId, kind), TTL.link);' },
  { id: 'AU12', guard: 'a per-post emoji keyword is ignored', file: 'api/_lib/funnel.mjs',
    find: "  ? { words: post.keywords || [], emojis: post.emojis || [] }", replace: "  ? { words: post.keywords || [], emojis: config.emojis }" },
  { id: 'AU13', guard: 'the first comment on the next post is not answered until the cron runs', file: 'api/_lib/funnel.mjs',
    find: '      const out = await bindNextPost(deps, { about: ev.mediaId });', replace: '      const out = { bound: null };' },
  { id: 'AU14', guard: 'the per-post opening line never reaches the reader', file: 'api/_lib/copy.mjs',
    find: '      opener: [copy.opener || C.openerButton,', replace: '      opener: [C.openerButton,' },
  { id: 'AU15', guard: 'the counters count nothing', file: 'api/_lib/automations.mjs',
    find: "  if (!mediaId) return;\n  try {", replace: "  if (mediaId) return;\n  try {" },
  { id: 'AU16', guard: 'a keyword comment that finds nothing attached yet is dropped instead of redelivered', file: 'api/_lib/funnel.mjs',
    find: "  return tries <= config.maxSendAttempts ? 'retry' : null;", replace: '  return null;' },
  { id: 'AU17', guard: 'the bind lock is gone (two binders at once)', file: 'api/_lib/automations.mjs',
    find: '  if (!(await store.setNX(keys.bindLock, { at: now() }, 30))) return { bound: null, busy: true };\n', replace: '' },
  { id: 'AU18', guard: 'next post accepts a non-numeric id from the media list', file: 'api/_lib/automations.mjs',
    find: '.filter((m) => MEDIA_ID.test(m.id) && Number.isFinite(m.t)', replace: '.filter((m) => Number.isFinite(m.t)' },
  { id: 'AU19', guard: 'binding deletes an automation armed while it was binding', file: 'api/_lib/automations.mjs',
    find: '    if (still && still.armed_at === armed.armed_at) await store.del(keys.automationNext);', replace: '    await store.del(keys.automationNext);' },
  { id: 'AU20', guard: 'one wording tweak wipes the others', file: 'api/_lib/automations.mjs',
    find: ': { ...(existing.copy || {}), ...fields.copy };', replace: ': fields.copy;' },
  { id: 'AU21', guard: 'the publish-time sync overwrites what the operator set', file: 'api/_lib/automations.mjs',
    find: "  } else if (fromPublish && (existing.source === 'operator' || existing.source === 'next_post')) {", replace: "  } else if (false) {" },
  { id: 'AU22', guard: 'the report shows the oldest automations', file: 'api/_lib/automations.mjs',
    find: '[...new Set(await store.list(keys.posts))].slice(-200);', replace: '[...new Set(await store.list(keys.posts))].slice(0, 200);' },
  { id: 'AU23', guard: 'every keyword comment calls Instagram while one is armed (no per-post throttle)', file: 'api/_lib/funnel.mjs',
    find: '  if (await store.setNX(keys.bindTried(ev.mediaId), { at: now() }, 30)) {', replace: '  if (true) {' },
  { id: 'AU24', guard: 'ordinary (non-keyword) comments make Instagram lookups', file: 'api/_lib/funnel.mjs',
    find: '  if ((!everyComment && !keyworded) || (everyComment && ev.parentId && !keyworded)) return null;\n', replace: '' },
  { id: 'AU25', guard: 'a permanent Instagram error is retried for 36 hours', file: 'api/_lib/funnel.mjs',
    find: '      if (e instanceof IgError && !e.transient) {', replace: '      if (false) {' },
  { id: 'AU26', guard: 'redeliveries are not capped (old-post comments retried forever)', file: 'api/_lib/funnel.mjs',
    find: "  return tries <= config.maxSendAttempts ? 'retry' : null;", replace: "  return 'retry';" },
  { id: 'AU27', guard: 'an operator on/off is undone by the next publish sync', file: 'api/_lib/http.mjs',
    find: "active: body.action === 'on', source: 'operator' }", replace: "active: body.action === 'on' }" },
  { id: 'AU28', guard: 'a post the listing shows is older keeps being retried', file: 'api/_lib/funnel.mjs',
    find: "      if (out.about === 'older') {", replace: '      if (false) {' },
  { id: 'AU29', guard: 'fast redeliveries inside the 30 s window use up the tries (a slow listing drops comments)', file: 'api/_lib/funnel.mjs',
    find: "  if (!looked && !busy) return (await store.incr(keys.tries('w', ev.commentId), TTL.event)) <= 8 ? 'retry' : null;\n", replace: '' },
  { id: 'AU30', guard: 'uncounted waits are not capped (a comment can bounce for 36 hours)', file: 'api/_lib/funnel.mjs',
    find: "  if (!looked && !busy) return (await store.incr(keys.tries('w', ev.commentId), TTL.event)) <= 8 ? 'retry' : null;",
    replace: "  if (!looked && !busy) return 'retry';" },
  { id: 'AU31', guard: 'a post outside the listing is never looked up (its comments keep bouncing)', file: 'api/_lib/automations.mjs',
    find: '      if (!seen && ig.getMedia) seen = await ig.getMedia(about).catch(() => null);\n', replace: '' },
  { id: 'AU32', guard: 'the cron no longer attaches a waiting next-post automation', file: 'api/_lib/http.mjs',
    find: '    bound = (await bindNextPost(deps)).bound || null;', replace: '    bound = null;' },
  // ---- all comments, per campaign
  { id: 'AC1', guard: 'all comments: replies inside comment threads trigger DMs', file: 'api/_lib/funnel.mjs',
    find: "  if (everyComment && ev.parentId && !keyworded) return ignored('reply_to_comment');\n", replace: '' },
  { id: 'AC2', guard: 'all comments: the same person is DMed again for every comment', file: 'api/_lib/funnel.mjs',
    find: "  if (post.trigger === 'all' && !explicit && conv && (conv.opener_sent || conv.state === 'LINK_SENT')) return ignored('already_messaged');\n", replace: '' },
  { id: 'AC3', guard: 'every comment triggers by default (not only when a post asks for it)', file: 'api/_lib/funnel.mjs',
    find: "  const everyComment = post.trigger === 'all'; // the per-campaign choice", replace: "  const everyComment = post.trigger !== 'keyword'; // the per-campaign choice" },
  { id: 'AC4', guard: 'an all-comments next-post automation makes old-post comments retry (storm)', file: 'api/_lib/funnel.mjs',
    find: '  if (everyComment && !keyworded && !busy) return null;\n', replace: '' },
  { id: 'AC5', guard: 'all comments: a first DM that failed to send is never retried (record taken for a send)', file: 'api/_lib/funnel.mjs',
    find: " && conv && (conv.opener_sent || conv.state === 'LINK_SENT')) return ignored('already_messaged');", replace: " && conv) return ignored('already_messaged');" },
  { id: 'G1', guard: 'a switched-off post still delivers on the button-tap path', file: 'api/_lib/funnel.mjs',
    find: "  if (!post || post.active === false) return ignored('no_post');\n  if (!conv) return ignored('no_conversation');", replace: "  if (!post) return ignored('no_post');\n  if (!conv) return ignored('no_conversation');" },
  { id: 'G2', guard: 'the server accepts a short admin secret', file: 'api/_lib/signature.mjs',
    find: "  if (typeof secret !== 'string' || secret.length < 16) return false;", replace: "  if (typeof secret !== 'string' || secret.length < 1) return false;" },
  { id: 'G3', guard: 'events for another account are handled on the comment path', file: 'api/_lib/funnel.mjs',
    find: "  if (config.accountId && ev.accountId && ev.accountId !== config.accountId) return ignored('other_account');\n  const igsid = ev.from.id;", replace: "  const igsid = ev.from.id;" },
  { id: 'G4', guard: 'events for another account are handled on the DM path', file: 'api/_lib/funnel.mjs',
    find: "  if (config.accountId && ev.accountId && ev.accountId !== config.accountId) return ignored('other_account');\n  return withUserLock(igsid, deps, () => messageLocked(ev, deps));", replace: "  return withUserLock(igsid, deps, () => messageLocked(ev, deps));" },
  { id: 'G5', guard: 'the account answers its own comment when no username is configured', file: 'api/_lib/funnel.mjs',
    find: "  if (igsid === config.accountId || (!!config.ownUsername", replace: "  if ((!!config.ownUsername" },
  { id: 'G6', guard: 'messages go out with a link that is not an https URL', file: 'api/_lib/config.mjs',
    find: "    enabled: env.MIDICHAT_ENABLED === 'true' && baseUrlOk,", replace: "    enabled: env.MIDICHAT_ENABLED === 'true'," },
  { id: 'G7', guard: 'account keywords still fire on a post that chose its own', file: 'api/_lib/funnel.mjs',
    find: "  ? { words: post.keywords || [], emojis: post.emojis || [] }", replace: "  ? { words: [...(post.keywords || []), ...config.words], emojis: [...(post.emojis || []), ...config.emojis] }" },
  { id: 'G8', guard: 'failures are not kept for status (silent with no webhook)', file: 'api/_lib/report.mjs',
    find: "          const n = await store.push(keys.failures, { at: Date.now(), kind, line });\n          if (n > FAILURES_KEPT) await store.trim(keys.failures, FAILURES_KEPT);", replace: "          void 0;" },
  { id: 'G9', guard: 'a failed webhook post keeps the hourly dedupe (silent for an hour)', file: 'api/_lib/report.mjs',
    find: "        if (webhookUrl && !(await post(line))) await store.del(keys.reported(kind)).catch(() => {});", replace: "        if (webhookUrl) await post(line);" },
  // ---- the operator CLI
  { id: 'C1', guard: 'CLI: set/next commit without --yes (no preview first)', file: 'bin/midichat.mjs',
    find: '  if (!committing) {\n    if (what === \'next\') {', replace: '  if (false) {\n    if (what === \'next\') {' },
  { id: 'C2', guard: 'CLI: --yes accepts "latest" (it can move to a newer post after the preview)', file: 'bin/midichat.mjs',
    find: "    if (committing && (what === 'set' || what === 'on') && !MEDIA_ID.test(ref)) {", replace: '    if (false) {' },
  { id: 'C3', guard: 'CLI: on switches an automation live without a preview', file: 'bin/midichat.mjs',
    find: "  if (what === 'on' && !committing) {", replace: '  if (false) {' },
  { id: 'C4', guard: 'CLI: --all-comments does not switch the post to every comment', file: 'bin/midichat.mjs',
    find: "  if (a['all-comments']) cfg.trigger = 'all';", replace: "  if (a['all-comments']) cfg.trigger = 'keyword';" },
  { id: 'C5', guard: 'CLI: a shortcode matches any longer code it starts', file: 'bin/midichat.mjs',
    find: "(?:[/?#]|$)`);", replace: "`);" },
  { id: 'C6', guard: 'CLI: an insecure URL or a short secret is accepted as configured', file: 'bin/midichat.mjs',
    find: "  if (!url.startsWith('https://') || secret.length < 16) return null;", replace: '  if (!url) return null;' },
  { id: 'C8', guard: 'CLI: --yes=false means yes', file: 'bin/midichat.mjs',
    find: "      if (val !== undefined) throw new Error(`--${key} takes no value`); // --yes=false must not mean yes\n", replace: '' },
  { id: 'C9', guard: 'CLI: a signed request follows redirects', file: 'bin/midichat.mjs',
    find: "      redirect: 'error', // a signed request is never re-sent to wherever a redirect points\n", replace: '' },
  { id: 'C10', guard: 'CLI: the ambient environment overrides an explicit --env file', file: 'bin/midichat.mjs',
    find: "    try { vars = readEnvFile(envFile); } catch { return null; }", replace: "    try { vars = { ...readEnvFile(envFile), ...env }; } catch { vars = env; }" },
  { id: 'C7', guard: 'CLI: requests go out unsigned', file: 'bin/midichat.mjs',
    find: "'X-MidiChat-Signature': sign(cfg.secret, ts, body)", replace: "'X-MidiChat-Signature': 'sha256=' + '0'.repeat(64)" },
];

const TESTS = ['tests/funnel.test.mjs', 'tests/http.test.mjs', 'tests/pure.test.mjs', 'tests/automations.test.mjs', 'tests/cli.test.mjs', 'tests/store.test.mjs'];

function runTests(cwd) {
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...TESTS], { cwd, encoding: 'utf8' });
  const failed = [...r.stdout.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
  return { code: r.status, failed };
}

const base = runTests(root);
if (base.code !== 0) {
  console.error('baseline is not green; fix that first:', base.failed);
  process.exit(2);
}

let survivors = 0;
for (const m of MUTANTS) {
  const dir = mkdtempSync(join(tmpdir(), 'midichat-mutant-'));
  cpSync(root, dir, { recursive: true, filter: (p) => !p.includes('node_modules') && !p.includes('.vercel') && !p.includes('/.git') });
  const path = join(dir, m.file);
  let src = readFileSync(path, 'utf8');
  for (const [a, b] of m.also || []) {
    if (!src.includes(a)) throw new Error(`${m.id}: pre-edit anchor not found`);
    src = src.replace(a, b);
  }
  const hit = typeof m.find === 'string' ? src.includes(m.find) : m.find.test(src);
  if (!hit) throw new Error(`${m.id}: the code this mutant targets was not found (${m.file}). Update the mutant.`);
  writeFileSync(path, src.replace(m.find, m.replace));
  const out = runTests(dir);
  rmSync(dir, { recursive: true, force: true });
  const killed = out.code !== 0 && out.failed.length > 0;
  if (!killed) survivors++;
  console.log(`\n${killed ? 'KILLED  ' : 'SURVIVED'} ${m.id}  ${m.guard}`);
  for (const t of out.failed.slice(0, 3)) console.log(`           caught by: ${t}`);
}
console.log(`\n${MUTANTS.length - survivors}/${MUTANTS.length} mutants killed`);
process.exit(survivors ? 1 : 0);
