// Test doubles. Nothing in the test suite opens a socket: the Instagram client, the store, the reporter and
// the clock are all fakes, and a test fails if production fetch is ever reached.

import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { createMemoryStore, keys } from '../api/_lib/store.mjs';
import { loadConfig } from '../api/_lib/config.mjs';
import { IgError } from '../api/_lib/ig.mjs';

export const ACCOUNT = '17841400000000001';
export const READER = '9900000000000001';
export const MEDIA = '18000000000000001';
export const ARTICLE = 'https://example.com/the-article?x=1';
export const APP_SECRET = 'test-app-secret-not-a-real-one';
export const ADMIN_SECRET = 'test-admin-secret-0123456789';
export const BASE = 'https://midichat.example';

globalThis.fetch = () => {
  throw new Error('a test reached the real network');
};

export function fixture(name) {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
}

export function sign(raw, secret = APP_SECRET) {
  return 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
}

export function fakeIg() {
  const ig = {
    calls: [],
    follows: false, // what Instagram would answer for is_user_follow_business
    profileError: null, // throw this from getProfile
    profileOverride: undefined, // return exactly this from getProfile
    failures: [], // queue of errors thrown by the next sends
    rejectRich: false, // definite 4xx for anything that is not plain text
    async sendPrivateReply(commentId, message) {
      return send(ig, { kind: 'private_reply', commentId, message });
    },
    async sendMessage(igsid, message) {
      return send(ig, { kind: 'dm', igsid, message });
    },
    async getProfile(igsid) {
      ig.calls.push({ kind: 'profile', igsid });
      if (ig.profileError) throw ig.profileError;
      if (ig.profileOverride !== undefined) return ig.profileOverride;
      return { username: 'reader_one', is_user_follow_business: ig.follows };
    },
    media: [], // what listMedia answers: our own recent posts, newest first
    mediaError: null,
    async listMedia(limit = 12) {
      ig.calls.push({ kind: 'media', limit });
      if (ig.mediaError) throw ig.mediaError;
      return ig.media.slice(0, limit);
    },
    async getMedia(id) {
      ig.calls.push({ kind: 'media_one', id });
      if (ig.mediaError) throw ig.mediaError;
      return ig.media.find((m) => m.id === id) || ig.mediaExtra?.[id] || null;
    },
    mediaExtra: {}, // posts that getMedia knows but the listing does not (older than the 25 newest)
    async whoami() {
      ig.calls.push({ kind: 'whoami' });
      if (ig.profileError) throw ig.profileError;
      return { user_id: ACCOUNT };
    },
    sent() {
      return ig.calls.filter((c) => (c.kind === 'private_reply' || c.kind === 'dm') && c.ok);
    },
  };
  return ig;
}

function send(ig, call) {
  const isRich = !!(call.message.quick_replies || call.message.attachment);
  if (ig.failures.length) {
    ig.calls.push({ ...call, ok: false });
    throw ig.failures.shift();
  }
  if (ig.rejectRich && isRich) {
    ig.calls.push({ ...call, ok: false });
    throw new IgError('(#100) Invalid parameter', { status: 400, code: 100, transient: false });
  }
  ig.calls.push({ ...call, ok: true });
  return { recipient_id: call.igsid || READER, message_id: 'mid.out.' + ig.calls.length };
}

export const transientError = () => new IgError('network: TimeoutError', { transient: true });
export const permanentError = () => new IgError('(#10) outside allowed window', { status: 400, code: 10, transient: false });

export async function makeDeps(overrides = {}) {
  let t = 1_790_000_000_000;
  const clock = { now: () => t, advance: (ms) => (t += ms) };
  const store = createMemoryStore(clock.now);
  const reports = [];
  const notices = [];
  let n = 0;
  const config = loadConfig({
    MIDICHAT_ENABLED: 'true',
    IG_ACCOUNT_ID: ACCOUNT,
    IG_USERNAME: 'yourbrand',
    IG_APP_SECRET: APP_SECRET,
    IG_WEBHOOK_VERIFY_TOKEN: 'verify-me',
    MIDICHAT_ADMIN_SECRET: ADMIN_SECRET,
    MIDICHAT_BASE_URL: BASE,
    CRON_SECRET: 'cron-secret',
    MIDICHAT_KEYWORDS: 'LINK',
    ...overrides.env,
  });
  const deps = {
    config,
    store,
    ig: fakeIg(),
    report: {
      failure: async (kind, detail) => void reports.push({ kind, detail }),
      notice: async (line) => void notices.push(line),
    },
    reports,
    notices,
    now: clock.now,
    clock,
    newId: () => 'LinkId' + String(++n).padStart(6, '0'),
  };
  if (overrides.post !== false) {
    await store.set(keys.post(MEDIA), { media_id: MEDIA, article_url: ARTICLE, keywords: [], active: true });
  }
  return deps;
}

let seq = 0;
export function comment(over = {}) {
  seq++;
  return {
    type: 'comment', accountId: ACCOUNT, commentId: '1790000000000' + String(seq).padStart(4, '0'), parentId: null,
    text: 'LINK', from: { id: READER, username: 'reader_one' }, mediaId: MEDIA, time: 1790000000, ...over,
  };
}
export function tap(over = {}) {
  seq++;
  return {
    type: 'message', accountId: ACCOUNT, senderId: READER, recipientId: ACCOUNT, timestamp: 1, mid: 'mid.in.' + seq,
    text: 'I followed!', quickReplyPayload: 'FOLLOWED:' + MEDIA, isEcho: false, isSelf: false, isDeleted: false, ...over,
  };
}
export function dm(text, over = {}) {
  return tap({ text, quickReplyPayload: null, ...over });
}

export const HOUR = 3600 * 1000;
export function allText(ig) {
  return JSON.stringify(ig.calls.map((c) => c.message || null));
}

/** Instagram's timestamp format for media: 2026-09-21T13:34:20+0000 */
export function igTime(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+0000');
}
