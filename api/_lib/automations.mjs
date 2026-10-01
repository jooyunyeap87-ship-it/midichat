// Per-post automations: what the operator sets up with the CLI (bin/midichat.mjs), or an agent on their behalf.
//
// An automation is the per-post record the funnel reads (post:<media_id>): the link, the keyword(s), the
// follow gate, optional wording tweaks and a label. Three ways to target it: a specific existing post, the
// NEXT post published after it is armed (including one uploaded by hand from the phone), and, for posts that
// go through a publishing pipeline, at publish time (POST /api/admin/posts).
//
// Rules the operator surface is built on: the CLI previews and waits for an explicit --yes before anything
// goes live; the default wording is the brand's, and only the opening line, the link line and the button
// labels can be tweaked per post; there is no standing "all posts" automation.
//
// Pure of network and clock: everything arrives in deps = { store, ig, config, now, report }.

import { keys, TTL } from './store.mjs';
import { WORD, isEmojiKeyword } from './keyword.mjs';
import { copyFor, followPrompt, linkMessage } from './copy.mjs';

const MEDIA_ID = /^[0-9]{5,40}$/;
const COPY_FIELDS = { opener: 600, link_line: 600, send_button: 20, followed_button: 20, link_button: 20 };
const CONTROL = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/; // newlines are allowed in the two lines, nothing else
export const SOURCES = ['operator', 'next_post', 'publish'];

function cleanText(v, max, field, errors, { multiline = false } = {}) {
  if (typeof v !== 'string') return errors.push(`${field} must be text`), null;
  const s = v.trim();
  if (!s) return errors.push(`${field} is empty`), null;
  if (s.length > max) errors.push(`${field} is ${s.length} characters; the limit is ${max}`);
  if (CONTROL.test(s) || (!multiline && s.includes('\n'))) errors.push(`${field} has control characters`);
  return s;
}

/**
 * Validate the fields of an automation. Only the fields present in `input` are returned, so an update
 * changes exactly what it names (GUARD: a publish-time sync cannot wipe what the operator set).
 * @returns {{ok: true, fields: object} | {ok: false, errors: string[]}}
 */
export function validateAutomation(input, { requireMedia = true } = {}) {
  const errors = [];
  const fields = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['an object is required'] };
  if (requireMedia) {
    if (typeof input.media_id === 'string' && MEDIA_ID.test(input.media_id)) fields.media_id = input.media_id;
    else errors.push('media_id must be the numeric Instagram media id, as a string');
  }
  if (input.article_url !== undefined) {
    let url = null;
    try {
      const u = new URL(String(input.article_url));
      if ((u.protocol === 'https:' || u.protocol === 'http:') && u.href.length <= 2000 && !u.username && !u.password) url = u.href;
    } catch { /* fall through */ }
    if (url) fields.article_url = url;
    else errors.push('article_url must be an http(s) URL without credentials');
  }
  if (input.keywords !== undefined) {
    const list = input.keywords;
    const ok = Array.isArray(list) && list.length >= 1 && list.length <= 3 && list.every((k) => typeof k === 'string' && (WORD.test(k) || isEmojiKeyword(k)));
    if (!ok) errors.push('keywords: 1 to 3 entries, each one word of 2 to 20 letters or digits, or one emoji');
    else {
      fields.keywords = list.filter((k) => WORD.test(k));
      fields.emojis = list.filter((k) => !WORD.test(k));
    }
  }
  if (input.trigger !== undefined) {
    // Per campaign: either the keyword (default) or every comment on the post.
    if (input.trigger === 'keyword' || input.trigger === 'all') fields.trigger = input.trigger;
    else errors.push('trigger must be "keyword" (default) or "all" (every comment on the post)');
  }
  if (input.gate !== undefined && input.gate !== null) {
    if (input.gate === 'hard' || input.gate === 'off') fields.gate = input.gate;
    else errors.push('gate must be "hard" (follow first) or "off" (link for everyone)');
  } else if (input.gate === null) fields.gate = null;
  if (input.label !== undefined) {
    const s = cleanText(input.label, 80, 'label', errors);
    if (s) fields.label = s;
  }
  if (input.copy !== undefined) {
    if (!input.copy || typeof input.copy !== 'object' || Array.isArray(input.copy)) errors.push('copy must be an object');
    else {
      const copy = {};
      for (const [k, v] of Object.entries(input.copy)) {
        if (!(k in COPY_FIELDS)) { errors.push(`copy.${k} is not something that can be changed per post`); continue; }
        const s = cleanText(v, COPY_FIELDS[k], `copy.${k}`, errors, { multiline: COPY_FIELDS[k] > 20 });
        if (s) copy[k] = s;
      }
      fields.copy = copy; // an empty object puts the default wording back
    }
  }
  if (input.active !== undefined) {
    if (typeof input.active === 'boolean') fields.active = input.active;
    else errors.push('active must be true or false');
  }
  for (const [k, max] of [['post_id', 64], ['permalink', 300], ['published_at', 40]]) {
    if (typeof input[k] === 'string') fields[k] = input[k].slice(0, max);
  }
  if (typeof input.source === 'string' && SOURCES.includes(input.source)) fields.source = input.source;
  if (errors.length) return { ok: false, errors };
  return { ok: true, fields };
}

/** A full post mapping, as a publishing pipeline sends it: the link is required. */
export function validatePost(input) {
  const v = validateAutomation(input);
  if (!v.ok) return v;
  if (!v.fields.article_url) return { ok: false, errors: ['article_url must be an http(s) URL without credentials'] };
  return { ok: true, post: v.fields };
}

export const POSTS_INDEX_MAX = 1000;

/**
 * Create or update the automation on one post. Updates MERGE: fields not named are kept, and the wording
 * tweaks merge field by field (`copy: {}` is the explicit reset).
 * `fromPublish`: the publish-time sync. On an automation the operator set (or the next-post one) it only
 * fills fields that are missing: GUARD (the operator wins), whichever of the two lands first.
 */
export async function registerPost(input, deps, { fromPublish = false } = {}) {
  const v = validateAutomation(input);
  if (!v.ok) return v;
  const { media_id: mediaId, ...fields } = v.fields;
  const existing = await deps.store.get(keys.post(mediaId));
  if (!existing && !fields.article_url) return { ok: false, errors: ['a new automation needs a link (article_url)'] };
  let post;
  if (!existing) {
    post = { media_id: mediaId, keywords: [], emojis: [], active: true, ...(fromPublish ? { source: 'publish' } : {}), ...fields, registered_at: deps.now() };
  } else if (fromPublish && (existing.source === 'operator' || existing.source === 'next_post')) {
    post = { ...fields, ...existing, updated_at: deps.now() };
    for (const k of Object.keys(fields)) if (existing[k] === undefined) post[k] = fields[k];
  } else {
    const copy = fields.copy === undefined ? existing.copy
      : Object.keys(fields.copy).length === 0 ? {} : { ...(existing.copy || {}), ...fields.copy };
    post = { ...existing, ...fields, ...(copy !== undefined ? { copy } : {}), updated_at: deps.now() };
  }
  if (post.gate === null) delete post.gate;
  const index = !existing?.indexed; // records written before the index existed join it on their next update
  post.indexed = true;
  await deps.store.set(keys.post(mediaId), post);
  if (index) {
    const n = await deps.store.push(keys.posts, mediaId);
    if (n > POSTS_INDEX_MAX) await deps.store.trim(keys.posts, POSTS_INDEX_MAX);
  }
  return { ok: true, media_id: mediaId, post };
}

// --------------------------------------------------------------------------------------------------
// What a reader will see: built by the same functions the funnel sends with, so the preview cannot drift.
// --------------------------------------------------------------------------------------------------
function templateOf(message) {
  const t = message?.attachment?.payload;
  return t ? { text: t.text, button: t.buttons?.[0]?.title || null } : { text: message.text, button: null };
}

export function previewMessages(post, config) {
  const C = copyFor(config.handle);
  const copy = post.copy || {};
  const gate = post.gate || config.gate;
  const shape = config.firstMessage === 'button' ? 'button' : 'text';
  const link = linkMessage(C, shape, `${config.baseUrl}/r/…`, copy.link_line, copy);
  const own = post.keywords?.length || post.emojis?.length; // a post's keywords replace the account's (funnel.mjs triggersFor)
  const words = own ? post.keywords || [] : config.words;
  const emojis = own ? post.emojis || [] : config.emojis;
  const gateText = {
    off: 'off: the link goes to everyone who comments',
    soft: 'soft: asks for the follow, but sends the link either way',
  }[gate] || 'hard: follow first, checked with Instagram';
  const steps = gate === 'off'
    ? [{ when: 'reply to the comment', ...templateOf(linkMessage(C, shape, `${config.baseUrl}/r/…`, copy.link_line || C.noGate, copy)), opens: post.article_url || null }]
    : [
      { when: 'reply to the comment', ...templateOf(followPrompt(C, shape, '0', 'opener', copy)) },
      { when: 'they tap it but do not follow yet', ...templateOf(followPrompt(C, shape, '0', 'not_yet', copy)) },
      { when: 'they follow and tap again', ...templateOf(link), opens: post.article_url || null },
    ];
  const keywords = [...emojis, ...words];
  return {
    keywords,
    ...(post.trigger !== 'all' && !keywords.length ? { warning: 'no keyword anywhere (MIDICHAT_KEYWORDS or --keyword): nothing will trigger on this post' } : {}),
    trigger: post.trigger === 'all'
      ? 'every comment on this post gets the DM (replies to comments excluded; one DM per person, more only if they use the keyword)'
      : 'only comments with the keyword',
    gate: gateText,
    steps,
  };
}

/** Who the funnel will actually answer right now, so a preview never over-promises. */
export function liveFor(config) {
  if (config.wantsEnabled && !config.baseUrlOk) return 'nobody yet: MIDICHAT_BASE_URL is not an https URL, so no link could be sent';
  if (!config.enabled) return 'nobody yet: the funnel is switched off (MIDICHAT_ENABLED)';
  if (config.allowlist.size) return `only ${[...config.allowlist].map((a) => (/^\d+$/.test(a) ? a : '@' + a)).join(', ')} (MIDICHAT_ALLOWLIST)`;
  return 'everyone who comments the keyword';
}

// --------------------------------------------------------------------------------------------------
// The next post.
// --------------------------------------------------------------------------------------------------
export function parseIgTime(ts) {
  if (typeof ts !== 'string') return NaN;
  return Date.parse(ts.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')); // Instagram writes +0000
}

export function nextNote(config) {
  return `It attaches to the next post published on ${config.handle} by anyone or anything, including a publishing pipeline.`;
}

export async function armNextPost(input, deps) {
  const v = validateAutomation(input, { requireMedia: false });
  if (!v.ok) return v;
  if (!v.fields.article_url) return { ok: false, errors: ['the next-post automation needs a link (article_url)'] };
  const replaced = await deps.store.get(keys.automationNext);
  const armed = { config: v.fields, armed_at: deps.now() };
  await deps.store.set(keys.automationNext, armed);
  return { ok: true, armed, replaced: replaced ? replaced.config?.label || replaced.config?.article_url || true : null, note: nextNote(deps.config) };
}

/**
 * Attach the armed automation to the first post published AFTER it was armed. Runs from the cron, from the
 * CLI (`midichat tick`) and, so the first commenter is not missed, from the webhook when a comment lands on
 * a post that has no automation while one is armed.
 */
export async function bindNextPost(deps, { about = null } = {}) {
  const { store, ig, now } = deps;
  if (!(await store.get(keys.automationNext))) return { bound: null };
  // GUARD (bind lock): one binder at a time; whoever loses says so, and the caller asks for redelivery.
  if (!(await store.setNX(keys.bindLock, { at: now() }, 30))) return { bound: null, busy: true };
  try {
    const armed = await store.get(keys.automationNext); // read again under the lock: another binder may have used it
    if (!armed) return { bound: null };
    const media = (await ig.listMedia(25)) || [];
    // GUARD (next post): only a post published after the automation was armed, and the EARLIEST of those.
    const candidates = media
      .map((m) => ({ id: String(m?.id || ''), permalink: typeof m?.permalink === 'string' ? m.permalink : null, t: parseIgTime(m?.timestamp) }))
      .filter((m) => MEDIA_ID.test(m.id) && Number.isFinite(m.t) && m.t > armed.armed_at)
      .sort((a, b) => a.t - b.t);
    // What Instagram says about the post a comment landed on: older than the waiting automation, or not. Not in
    // the listing (older than the 25 newest, or not listed yet): ask for that one post's timestamp.
    let aboutIs;
    if (about) {
      let seen = media.find((m) => String(m?.id) === about);
      if (!seen && ig.getMedia) seen = await ig.getMedia(about).catch(() => null);
      const t = parseIgTime(seen?.timestamp);
      aboutIs = !seen || !Number.isFinite(t) ? 'unlisted' : t > armed.armed_at ? 'newer' : 'older';
    }
    const next = candidates[0];
    if (!next) return { bound: null, ...(about ? { about: aboutIs } : {}) };
    const out = await registerPost({ ...asInput(armed.config), media_id: next.id, ...(next.permalink ? { permalink: next.permalink } : {}), source: 'next_post' }, deps);
    if (!out.ok) {
      await deps.report?.failure('next_post_bind_failed', { error: out.errors?.[0] });
      return { bound: null };
    }
    const still = await store.get(keys.automationNext);
    if (still && still.armed_at === armed.armed_at) await store.del(keys.automationNext); // a newer one armed meanwhile stays
    const bound = { media_id: next.id, permalink: next.permalink, at: now(), label: armed.config.label || null };
    await store.set(keys.lastBound, bound, TTL.link);
    await deps.report?.notice?.(`next-post automation is now on ${next.permalink || next.id}`);
    return { bound, ...(about ? { about: aboutIs } : {}) };
  } finally {
    await store.del(keys.bindLock).catch(() => {});
  }
}

/** Stored fields back into the shape validateAutomation reads: keywords are one list of words and emojis. */
function asInput(fields) {
  const input = { ...fields };
  const keywords = [...(fields.emojis || []), ...(fields.keywords || [])];
  delete input.emojis;
  if (keywords.length) input.keywords = keywords;
  else delete input.keywords;
  return input;
}

// --------------------------------------------------------------------------------------------------
// Counters per post: comments, replies, nudges, links delivered, clicks. A counter must never break the funnel.
// --------------------------------------------------------------------------------------------------
export const STAT_KINDS = ['comments', 'replies', 'nudges', 'delivered', 'clicks'];

export async function bump(store, mediaId, kind) {
  if (!mediaId) return;
  try {
    await store.incr(keys.stat(mediaId, kind), TTL.link);
  } catch { /* counting is best effort */ }
}

async function statsFor(store, mediaIds) {
  const flat = mediaIds.flatMap((m) => STAT_KINDS.map((k) => keys.stat(m, k)));
  const values = flat.length ? await store.mget(flat) : [];
  return mediaIds.map((m, i) => Object.fromEntries(STAT_KINDS.map((k, j) => [k, Number(values[i * STAT_KINDS.length + j]) || 0])));
}

function summary(post) {
  return {
    media_id: post.media_id, label: post.label || null, permalink: post.permalink || null, link: post.article_url,
    keywords: [...(post.emojis || []), ...(post.keywords || [])], trigger: post.trigger || 'keyword', gate: post.gate || null, active: post.active !== false,
    copy: post.copy && Object.keys(post.copy).length ? post.copy : null, source: post.source || null,
  };
}

export async function report(deps, mediaId = null) {
  const { store } = deps;
  const ids = mediaId ? [mediaId] : [...new Set(await store.list(keys.posts))].slice(-200); // the newest 200
  const posts = ids.length ? await store.mget(ids.map((m) => keys.post(m))) : [];
  const live = ids.map((m, i) => (posts[i] ? { ...posts[i], media_id: m } : null)).filter(Boolean);
  const stats = await statsFor(store, live.map((p) => p.media_id));
  return {
    ok: true,
    posts: live.map((p, i) => ({ ...summary(p), stats: stats[i] })).reverse(), // newest first
    next: (await store.get(keys.automationNext)) || null,
    last_bound: (await store.get(keys.lastBound)) || null,
    live_for: liveFor(deps.config),
    recent_failures: (await store.list(keys.failures)).slice(-10), // what went wrong lately, newest last
  };
}

/** The account's recent posts, each with its automation if it has one: how "the post about X" is found. */
export async function recentMedia(deps, limit = 12) {
  const n = Math.max(1, Math.min(50, Number(limit) || 12));
  const media = ((await deps.ig.listMedia(n)) || []).filter((m) => MEDIA_ID.test(String(m?.id || '')));
  const posts = media.length ? await deps.store.mget(media.map((m) => keys.post(String(m.id)))) : [];
  return {
    ok: true,
    media: media.map((m, i) => ({
      media_id: String(m.id), permalink: m.permalink || null, published_at: m.timestamp || null, type: m.media_type || null,
      caption: typeof m.caption === 'string' ? m.caption.replace(/\s+/g, ' ').slice(0, 160) : '',
      automation: posts[i] ? summary({ ...posts[i], media_id: String(m.id) }) : null,
    })),
  };
}
