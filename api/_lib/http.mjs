// HTTP handlers as plain functions of (Request, deps) -> Response, so they run under test exactly as they
// run on Vercel. The files in api/ only build `deps` from the environment and call these.

import { randomBytes } from 'node:crypto';
import { loadConfig } from './config.mjs';
import { createUpstashStore, keys } from './store.mjs';
import { createIgClient } from './ig.mjs';
import { createReporter } from './report.mjs';
import { verifyMetaSignature, verifyAdminSignature, safeEqualString } from './signature.mjs';
import { parseWebhook } from './parse.mjs';
import { handleEvent, handleClick, eraseUser } from './funnel.mjs';
import { registerPost, armNextPost, bindNextPost, report, recentMedia, previewMessages, liveFor, validateAutomation, nextNote } from './automations.mjs';

const MAX_BODY = 1024 * 1024;
const BATCH_BUDGET_MS = 20_000; // the webhook function's maxDuration is 30 s
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export const ADMIN_HEADERS = { timestamp: 'x-midichat-timestamp', signature: 'x-midichat-signature' };

export function newId(len = 12) {
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const text = (status, body) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

/** Production wiring. Throws if the store is missing; callers turn that into a 503. */
export function depsFromEnv(env = process.env) {
  const config = loadConfig(env);
  const store = createUpstashStore({ url: config.secrets.storeUrl, token: config.secrets.storeToken });
  const report = createReporter({ webhookUrl: config.secrets.reportWebhookUrl, store });
  // The client exists whenever the token does: reading our own posts (automations) works with the funnel off.
  // Sending is still gated: every handler checks MIDICHAT_ENABLED before it sends anything.
  const ig = config.secrets.igToken && config.accountId
    ? createIgClient({ token: config.secrets.igToken, accountId: config.accountId })
    : { sendPrivateReply: unreachable, sendMessage: unreachable, getProfile: unreachable, whoami: unreachable, listMedia: unreachable, getMedia: unreachable };
  return { config, store, report, ig, now: () => Date.now(), newId };
}
function unreachable() {
  throw new Error('instagram: not configured');
}

async function readBody(request) {
  if (Number(request.headers.get('content-length')) > MAX_BODY) return null; // refuse before buffering when the size is declared
  const buf = Buffer.from(await request.arrayBuffer());
  return buf.length > MAX_BODY ? null : buf;
}

// ---- GET /api/webhook : Meta's verification handshake -------------------------------------------------
export function webhookVerify(request, config) {
  const q = new URL(request.url).searchParams;
  const ok = q.get('hub.mode') === 'subscribe' && safeEqualString(q.get('hub.verify_token') || '', config.secrets.verifyToken);
  const challenge = q.get('hub.challenge') || '';
  if (!ok || !/^[0-9A-Za-z_-]{1,128}$/.test(challenge)) return text(403, 'forbidden');
  return text(200, challenge);
}

// ---- POST /api/webhook : event notifications -----------------------------------------------------------
export async function webhookReceive(request, deps) {
  const raw = await readBody(request);
  if (!raw) return text(413, 'too large');

  // GUARD (signature). Nothing unsigned gets past this line: not parsed, not logged, not stored.
  if (!verifyMetaSignature(raw, request.headers.get('x-hub-signature-256'), deps.config.secrets.metaAppSecrets)) {
    return text(401, 'bad signature');
  }

  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return text(400, 'bad json');
  }
  const events = parseWebhook(body);
  const started = Date.now();
  let retry = false;
  const tally = {};
  for (const ev of events) {
    // Stay inside the function's time limit. Whatever is left is redelivered, and everything already
    // handled is skipped cheaply by its claim, so a big batch finishes over a few deliveries.
    if (Date.now() - started > BATCH_BUDGET_MS) {
      retry = true;
      tally.deferred = events.length;
      break;
    }
    let out;
    try {
      out = await handleEvent(ev, deps);
    } catch (e) {
      // a store outage or a bug: ask Meta to redeliver, report once
      out = { outcome: 'retry', reason: 'exception' };
      await deps.report.failure('webhook_handler_exception', { error: e?.message, type: ev?.type });
    }
    if (out.outcome === 'retry') retry = true;
    const k = out.reason ? `${out.outcome}:${out.reason}` : out.outcome;
    tally[k] = (tally[k] || 0) + 1;
  }
  console.log(JSON.stringify({ midichat_webhook: tally })); // counts only: no ids, names or text
  return retry ? text(500, 'retry') : text(200, 'ok');
}

// ---- GET /r/<id> ---------------------------------------------------------------------------------------
export async function redirect(request, deps) {
  const url = new URL(request.url);
  const linkId = url.searchParams.get('id') || url.pathname.split('/').filter(Boolean).pop() || '';
  let out;
  try {
    out = await handleClick(linkId, { userAgent: request.headers.get('user-agent') || '', method: request.method }, deps);
  } catch {
    out = { status: 302, location: deps.config.fallbackUrl }; // a store outage must not strand a reader
  }
  if (out.status !== 302) return text(404, 'not found');
  return new Response(null, {
    status: 302,
    headers: { Location: out.location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' },
  });
}

// ---- Admin calls, HMAC-signed (docs/OPERATE.md) ------------------------------------------------------------
async function adminBody(request, deps) {
  const raw = await readBody(request);
  if (!raw) return { error: text(413, 'too large') };
  const ok = verifyAdminSignature(
    raw, request.headers.get(ADMIN_HEADERS.timestamp), request.headers.get(ADMIN_HEADERS.signature), deps.config.secrets.adminSecret, deps.now(),
  );
  if (!ok) return { error: text(401, 'bad signature') };
  try {
    return { body: JSON.parse(raw.toString('utf8')) };
  } catch {
    return { error: text(400, 'bad json') };
  }
}

/** POST /api/admin/posts: a publishing pipeline registers media id -> link right after it publishes. */
export async function adminPosts(request, deps) {
  const { body, error } = await adminBody(request, deps);
  if (error) return error;
  const out = await registerPost(body, deps, { fromPublish: true });
  return json(out.ok ? 200 : 422, out);
}

/** POST /api/admin/erase: a data-deletion request for one Instagram user. */
export async function adminErase(request, deps) {
  const { body, error } = await adminBody(request, deps);
  if (error) return error;
  if (typeof body?.igsid !== 'string' || !/^[0-9]{5,40}$/.test(body.igsid)) return json(422, { ok: false, error: 'igsid required' });
  return json(200, await eraseUser(body.igsid, deps));
}

// ---- POST /api/admin/automations : what the CLI calls. One signed endpoint, one `action` per call.
// Only `set`, `on`, `off`, `next_arm`, `next_cancel` and `tick` write.
export async function adminAutomations(request, deps) {
  const { body, error } = await adminBody(request, deps);
  if (error) return error;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json(422, { ok: false, error: 'object required' });
  const cfg = body.config && typeof body.config === 'object' ? body.config : {};
  const mediaId = typeof body.media_id === 'string' && /^[0-9]{5,40}$/.test(body.media_id) ? body.media_id : null;
  try {
    switch (body.action) {
      case 'media':
        return json(200, await recentMedia(deps, body.limit));
      case 'preview': { // GUARD (preview writes nothing): validation and the messages, no store write
        const v = validateAutomation({ ...cfg, ...(mediaId ? { media_id: mediaId } : {}) }, { requireMedia: false });
        if (!v.ok) return json(422, v);
        const existing = mediaId ? await deps.store.get(keys.post(mediaId)) : null;
        const post = { ...(existing || {}), ...v.fields };
        if (!post.article_url) return json(422, { ok: false, errors: ['a link (article_url) is needed'] });
        return json(200, { ok: true, updates_existing: !!existing, preview: previewMessages(post, deps.config), live_for: liveFor(deps.config) });
      }
      case 'set': {
        if (!mediaId) return json(422, { ok: false, error: 'media_id required' });
        const out = await registerPost({ ...cfg, media_id: mediaId, source: cfg.source || 'operator' }, deps);
        return json(out.ok ? 200 : 422, out.ok ? { ...out, preview: previewMessages(out.post, deps.config), live_for: liveFor(deps.config) } : out);
      }
      case 'on':
      case 'off': {
        if (!mediaId) return json(422, { ok: false, error: 'media_id required' });
        if (!(await deps.store.get(keys.post(mediaId)))) return json(404, { ok: false, error: 'no automation on that post' });
        // source 'operator': from now on the publish-time sync only fills gaps here, it cannot undo this switch
        return json(200, await registerPost({ media_id: mediaId, active: body.action === 'on', source: 'operator' }, deps));
      }
      case 'next_arm': {
        const out = await armNextPost(cfg, deps);
        return json(out.ok ? 200 : 422, out.ok ? { ...out, preview: previewMessages(out.armed.config, deps.config), live_for: liveFor(deps.config) } : out);
      }
      case 'next_preview': { // the preview for a next-post automation: same checks, plus what "next" means
        const v = validateAutomation(cfg, { requireMedia: false });
        if (!v.ok) return json(422, v);
        if (!v.fields.article_url) return json(422, { ok: false, errors: ['a link (article_url) is needed'] });
        return json(200, { ok: true, preview: previewMessages(v.fields, deps.config), live_for: liveFor(deps.config), note: nextNote(deps.config), waiting: (await deps.store.get(keys.automationNext)) || null });
      }
      case 'next_cancel': {
        const had = await deps.store.get(keys.automationNext);
        await deps.store.del(keys.automationNext);
        return json(200, { ok: true, cancelled: !!had });
      }
      case 'tick':
        return json(200, { ok: true, ...(await bindNextPost(deps)) });
      case 'report':
      case 'status':
        return json(200, await report(deps, mediaId));
      default:
        return json(422, { ok: false, error: 'unknown action' });
    }
  } catch (e) {
    return json(502, { ok: false, error: e?.code ? `instagram error ${e.code}` : 'store or instagram unavailable' });
  }
}

// ---- GET /api/cron/health : daily. Is the token alive? Is a next-post automation waiting? ------------------
export async function cronHealth(request, deps) {
  const secret = deps.config.secrets.cronSecret;
  if (!secret || !safeEqualString(request.headers.get('authorization') || '', `Bearer ${secret}`)) return text(401, 'unauthorized');
  let bound = null;
  try {
    bound = (await bindNextPost(deps)).bound || null; // a waiting next-post automation attaches here too
  } catch { /* the webhook attaches it on the first comment anyway */ }
  const enabled = deps.config.enabled;
  try {
    await deps.ig.whoami(); // checked whether or not the funnel is switched on: a token dies during setup too
    return json(200, { ok: true, enabled, bound });
  } catch (e) {
    if (e?.message === 'instagram: not configured') return json(200, { ok: true, enabled, configured: false, bound });
    await deps.report.failure('messaging_token_unhealthy', { code: e?.code, status: e?.status, error: e?.message });
    return json(200, { ok: false, enabled, bound });
  }
}

/** Wrap a handler so a missing store answers 503 instead of a stack trace. */
export function withDeps(handler) {
  return async (request) => {
    let deps;
    try {
      deps = depsFromEnv();
    } catch {
      return text(503, 'not configured');
    }
    return handler(request, deps);
  };
}
