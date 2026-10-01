#!/usr/bin/env node
// MidiChat operator CLI: set up, change, pause and report on comment-to-DM automations from any terminal.
// No dependencies. Any agent (Hermes, Claude Code, n8n, a cron) drives the funnel by running this.
//
//   midichat posts [--limit N]                      recent posts with their automation (find "the post about X")
//   midichat set --post P --link URL [opts] [--yes]  one post (P = media id, permalink, shortcode or "latest")
//   midichat next --link URL [opts] [--yes]          the next post published, even one uploaded by hand
//   midichat next --cancel | midichat off --post P | midichat on --post P [--yes]
//   midichat report [--post P] | midichat status | midichat tick
//   midichat erase --igsid ID                        data-deletion request: forget one Instagram user
//     opts: --keyword K (up to 3: a word or one emoji) --all-comments | --keyword-only --gate hard|off|default
//           --label T --opener T --link-line T --send-button T --followed-button T --link-button T --reset-wording
//
// WITHOUT --yes, `set`, `next` and `on` only PREVIEW: nothing goes live until you have seen what readers will
// get and said so. With --yes, `set` and `on` take only the numeric media id the preview showed, so "latest"
// cannot drift to a newer post in between.
//
// Configuration: MIDICHAT_URL and MIDICHAT_ADMIN_SECRET in the environment, or in a KEY=VALUE file passed with
// --env FILE (default: ~/.midichat/env if it exists). The secret is never printed.
// Output: one JSON object. Exit 0 ok · 2 not configured · 3 refused or failed.

import { createHmac } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const AUTOMATIONS = '/api/admin/automations';
const ERASE = '/api/admin/erase';
const SHORTCODE = /instagram\.com\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]{5,40})(?:[/?#]|$)/;
const MEDIA_ID = /^\d{5,40}$/;
const COPY_FLAGS = { opener: 'opener', 'link-line': 'link_line', 'send-button': 'send_button', 'followed-button': 'followed_button', 'link-button': 'link_button' };

/** Signature for an admin call: HMAC-SHA256 over "<timestamp_ms>.<body>" (mirrors api/_lib/signature.mjs). */
export function sign(secret, tsMs, body) {
  return 'sha256=' + createHmac('sha256', secret).update(Buffer.concat([Buffer.from(String(tsMs) + '.'), Buffer.from(body)])).digest('hex');
}

export function readEnvFile(path) {
  const out = {};
  for (let line of readFileSync(path, 'utf8').split('\n')) {
    line = line.trim();
    if (line.startsWith('export ')) line = line.slice(7).trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const [k, ...rest] = line.split('=');
    out[k.trim()] = rest.join('=').trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

/** Minimal argv parser: --flag value, --flag=value, boolean flags, repeatable flags. */
export function parseArgs(argv, { booleans = [], multi = [] } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    let [key, val] = a.slice(2).split(/=(.*)/s);
    if (val === undefined && !booleans.includes(key) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) val = argv[++i];
    if (booleans.includes(key)) {
      if (val !== undefined) throw new Error(`--${key} takes no value`); // --yes=false must not mean yes
      val = true;
    }
    if (val === undefined) throw new Error(`--${key} needs a value`);
    if (multi.includes(key)) (out[key] ||= []).push(val);
    else out[key] = val;
  }
  return out;
}

export function loadCliConfig(env, envFile) {
  // An explicit --env FILE is the only source (a stray export for another account must not win), and it must be readable.
  let vars;
  if (envFile) {
    try { vars = readEnvFile(envFile); } catch { return null; }
  } else {
    const dflt = join(homedir(), '.midichat', 'env');
    let fileVars = {};
    if (existsSync(dflt)) { try { fileVars = readEnvFile(dflt); } catch { fileVars = {}; } }
    vars = { MIDICHAT_URL: env.MIDICHAT_URL || fileVars.MIDICHAT_URL, MIDICHAT_ADMIN_SECRET: env.MIDICHAT_ADMIN_SECRET || fileVars.MIDICHAT_ADMIN_SECRET };
  }
  const url = String(vars.MIDICHAT_URL || '').replace(/\/+$/, '');
  const secret = String(vars.MIDICHAT_ADMIN_SECRET || '');
  if (!url.startsWith('https://') || secret.length < 16) return null;
  return { url, secret };
}

async function postSigned(cfg, path, payload, { fetchImpl, now }) {
  const body = JSON.stringify(payload);
  const ts = Math.floor(now());
  let res;
  try {
    res = await fetchImpl(cfg.url + path, {
      method: 'POST', body,
      headers: { 'Content-Type': 'application/json', 'X-MidiChat-Timestamp': String(ts), 'X-MidiChat-Signature': sign(cfg.secret, ts, body) },
      signal: AbortSignal.timeout(20_000),
      redirect: 'error', // a signed request is never re-sent to wherever a redirect points
    });
  } catch (e) {
    return [0, { error: e?.name || 'network' }];
  }
  let out = {};
  try { out = await res.json(); } catch { out = {}; }
  return [res.status, out && typeof out === 'object' ? out : {}];
}

/** Only what was asked for: an update changes exactly the fields it names (the server merges). */
export function automationConfig(a) {
  const cfg = {};
  if (a.link) cfg.article_url = a.link;
  if (a.keyword?.length) cfg.keywords = a.keyword;
  if (a['all-comments']) cfg.trigger = 'all';
  else if (a['keyword-only']) cfg.trigger = 'keyword';
  if (a.gate) cfg.gate = a.gate === 'default' ? null : a.gate;
  if (a.label) cfg.label = a.label;
  const copy = {};
  for (const [flag, field] of Object.entries(COPY_FLAGS)) if (a[flag]) copy[field] = a[flag];
  if (a['reset-wording']) cfg.copy = {};
  else if (Object.keys(copy).length) cfg.copy = copy;
  return cfg;
}

/** The recent post a reference points at ("latest", a permalink, a shortcode, a media id), or [null, why]. */
export async function findPost(ref, cfg, io) {
  const [status, out] = await postSigned(cfg, AUTOMATIONS, { action: 'media', limit: 50 }, io);
  const media = status === 200 && Array.isArray(out.media) ? out.media : null;
  if (!media) return [null, `could not list recent posts (status ${status})`];
  ref = String(ref || '').trim();
  if (MEDIA_ID.test(ref)) return [media.find((m) => m.media_id === ref) || { media_id: ref }, null];
  if (ref.toLowerCase() === 'latest') return media.length ? [media[0], null] : [null, 'the account has no posts'];
  const m = SHORTCODE.exec(ref);
  const code = m ? m[1] : /^[A-Za-z0-9_-]{5,40}$/.test(ref) ? ref : null;
  if (!code) return [null, 'use a media id, a post link, a shortcode or "latest" (midichat posts lists them)'];
  // GUARD (exact shortcode): "abc" must not match "abcdef".
  const re = new RegExp(`/(?:p|reel|reels|tv)/${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[/?#]|$)`);
  const hit = media.find((item) => re.test(item.permalink || ''));
  return hit ? [hit, null] : [null, `no recent post matches ${code}; midichat posts --limit 50 lists them`];
}

const USAGE = 'usage: midichat posts|set|next|on|off|report|status|tick|erase [options]  (see the file header)';

export async function main(argv, io = {}) {
  const env = io.env || process.env;
  const fetchImpl = io.fetchImpl || fetch;
  const now = io.now || Date.now;
  const print = io.print || ((s) => process.stdout.write(s + '\n'));
  const say = (status, out, extra) => {
    const body = { ...out, ...(extra || {}) };
    body.ok = body.ok ?? status === 200;
    print(JSON.stringify(body));
    return status === 200 && body.ok ? 0 : 3;
  };

  let a;
  try {
    a = parseArgs(argv, { booleans: ['yes', 'cancel', 'all-comments', 'keyword-only', 'reset-wording'], multi: ['keyword'] });
  } catch (e) {
    return say(0, { ok: false, error: e.message });
  }
  const what = a._[0];
  if (!what || !['posts', 'set', 'next', 'on', 'off', 'report', 'status', 'tick', 'erase'].includes(what)) return say(0, { ok: false, error: USAGE });
  const cfg = loadCliConfig(env, a.env);
  if (!cfg) {
    print(JSON.stringify({ ok: false, error: 'not configured: set MIDICHAT_URL (https) and MIDICHAT_ADMIN_SECRET (16+ chars) in the environment or in --env FILE' }));
    return 2;
  }
  const call = (payload) => postSigned(cfg, AUTOMATIONS, payload, { fetchImpl, now });

  if (what === 'posts') return say(...(await call({ action: 'media', limit: Number(a.limit) || 12 })));
  if (what === 'status' || what === 'tick') return say(...(await call({ action: what })));
  if (what === 'erase') {
    if (!MEDIA_ID.test(String(a.igsid || ''))) return say(0, { ok: false, error: '--igsid must be the numeric Instagram-scoped user id' });
    return say(...(await postSigned(cfg, ERASE, { igsid: String(a.igsid) }, { fetchImpl, now })));
  }

  const committing = !!a.yes;
  let mediaId = null;
  let target = null;
  if (a.post) {
    const ref = String(a.post).trim();
    // GUARD (the post you previewed): with --yes the post must be the media id the preview showed, so
    // "latest" cannot become a newer post between the preview and the go.
    if (committing && (what === 'set' || what === 'on') && !MEDIA_ID.test(ref)) {
      return say(0, { ok: false, error: 'with --yes, pass the media_id from the preview, not a link or "latest"' });
    }
    if (committing && MEDIA_ID.test(ref)) target = { media_id: ref };
    else {
      const [found, err] = await findPost(ref, cfg, { fetchImpl, now });
      if (err) return say(0, { ok: false, error: err });
      target = found;
    }
    mediaId = target.media_id;
  }
  const postInfo = mediaId ? { media_id: mediaId, permalink: target.permalink || null, caption: (target.caption || '').slice(0, 80) } : null;

  if (what === 'report') return say(...(await call({ action: 'report', ...(mediaId ? { media_id: mediaId } : {}) })));
  if (!mediaId && (what === 'set' || what === 'on' || what === 'off')) return say(0, { ok: false, error: `${what} needs --post` });
  if (what === 'off') return say(...(await call({ action: 'off', media_id: mediaId }))); // stopping is always safe
  if (what === 'on' && !committing) { // switching back on is going live: preview first
    const [status, out] = await call({ action: 'preview', config: {}, media_id: mediaId });
    return say(status, out, { confirm_required: true, target: postInfo });
  }
  if (what === 'on') return say(...(await call({ action: 'on', media_id: mediaId })));
  if (what === 'next' && a.cancel) return say(...(await call({ action: 'next_cancel' })));

  const config = automationConfig(a);
  // GUARD (preview first): without --yes nothing is written, whatever else was asked.
  if (!committing) {
    if (what === 'next') {
      const [status, out] = await call({ action: 'next_preview', config });
      return say(status, out, { confirm_required: true, target: 'the next post published' });
    }
    const [status, out] = await call({ action: 'preview', config, media_id: mediaId });
    return say(status, out, { confirm_required: true, target: postInfo, media_id: mediaId });
  }
  if (what === 'set') return say(...(await call({ action: 'set', media_id: mediaId, config })));
  return say(...(await call({ action: 'next_arm', config })));
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
