// The store. Eleven operations, two implementations:
//   createMemoryStore()  tests and local runs
//   createUpstashStore() production: Upstash Redis over its REST API (plain fetch, no dependency)
//
// Values are JSON. setNX is the only primitive the guards depend on: it must be atomic, and in Redis it is.

const DAY = 86400;
export const TTL = {
  event: 3 * DAY, // Meta retries a delivery for 36 hours
  reply: 8 * DAY, // a private reply is only possible for 7 days after the comment
  conversation: 90 * DAY,
  user: 90 * DAY, // refreshed on every interaction
  index: 365 * DAY, // per-person list of conversations: must outlive everything it points at
  lock: 25,
  link: 365 * DAY,
  rate: 2 * DAY,
  report: 3600,
};

export function createMemoryStore(clock = () => Date.now()) {
  /** @type {Map<string, {v: string, exp: number|null}>} */
  const data = new Map();
  const live = (key) => {
    const e = data.get(key);
    if (!e) return null;
    if (e.exp !== null && e.exp <= clock()) {
      data.delete(key);
      return null;
    }
    return e;
  };
  const exp = (ttl) => (ttl ? clock() + ttl * 1000 : null);
  return {
    async get(key) {
      const e = live(key);
      return e ? JSON.parse(e.v) : null;
    },
    async mget(list) {
      return list.map((key) => {
        const e = live(key);
        return e ? JSON.parse(e.v) : null;
      });
    },
    async set(key, value, ttlSec) {
      data.set(key, { v: JSON.stringify(value), exp: exp(ttlSec) });
    },
    async setNX(key, value, ttlSec) {
      if (live(key)) return false;
      data.set(key, { v: JSON.stringify(value), exp: exp(ttlSec) });
      return true;
    },
    async del(key) {
      data.delete(key);
    },
    async incr(key, ttlSec) {
      const e = live(key);
      const n = (e ? Number(JSON.parse(e.v)) : 0) + 1;
      data.set(key, { v: JSON.stringify(n), exp: e ? e.exp : exp(ttlSec) });
      return n;
    },
    async push(key, value, ttlSec) {
      const e = live(key);
      const list = e ? JSON.parse(e.v) : [];
      list.push(value);
      data.set(key, { v: JSON.stringify(list), exp: ttlSec ? exp(ttlSec) : e ? e.exp : null }); // a TTL on push always refreshes
      return list.length;
    },
    async pushMany(key, values) {
      for (const v of values) await this.push(key, v);
    },
    async list(key, limit) {
      const e = live(key);
      const all = e ? JSON.parse(e.v) : [];
      return limit ? all.slice(0, limit) : all;
    },
    async listRemove(key, value) {
      const e = live(key);
      if (!e) return;
      const want = JSON.stringify(value);
      data.set(key, { v: JSON.stringify(JSON.parse(e.v).filter((x) => JSON.stringify(x) !== want)), exp: e.exp });
    },
    async trim(key, keepLast) {
      const e = live(key);
      if (!e) return;
      data.set(key, { v: JSON.stringify(JSON.parse(e.v).slice(-keepLast)), exp: e.exp });
    },
    _keys() {
      return [...data.keys()].filter((k) => live(k));
    },
  };
}

export function createUpstashStore({ url, token, fetchImpl = fetch, timeoutMs = 4000 }) {
  if (!url || !token) throw new Error('store: not configured');
  const base = url.replace(/\/+$/, '');
  const init = (args) => ({
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(timeoutMs),
  });
  // A store failure is always worth a retry: nothing was decided, so Meta's redelivery can decide it later.
  const storeError = (message) => Object.assign(new Error(message), { transient: true, store: true });
  async function cmd(...args) {
    let res;
    try {
      res = await fetchImpl(base, init(args));
    } catch (e) {
      throw storeError(`store: ${e?.name || 'network'}`);
    }
    if (!res.ok) throw storeError(`store: HTTP ${res.status}`); // never include the response body: it can echo the command
    const out = await res.json().catch(() => ({ error: true }));
    if (out.error) throw storeError('store: command rejected');
    return out.result;
  }
  const parse = (s) => (s === null || s === undefined ? null : JSON.parse(s));
  return {
    async get(key) {
      return parse(await cmd('GET', key));
    },
    /** Many keys in ONE command. */
    async mget(list) {
      if (!list.length) return [];
      const rows = await cmd('MGET', ...list);
      return Array.isArray(rows) ? rows.map(parse) : list.map(() => null);
    },
    async set(key, value, ttlSec) {
      const v = JSON.stringify(value);
      await (ttlSec ? cmd('SET', key, v, 'EX', ttlSec) : cmd('SET', key, v));
    },
    async setNX(key, value, ttlSec) {
      const v = JSON.stringify(value);
      const r = await (ttlSec ? cmd('SET', key, v, 'NX', 'EX', ttlSec) : cmd('SET', key, v, 'NX'));
      return r === 'OK';
    },
    async del(key) {
      await cmd('DEL', key);
    },
    async incr(key, ttlSec) {
      const n = Number(await cmd('INCR', key));
      if (n === 1 && ttlSec) await cmd('EXPIRE', key, ttlSec);
      return n;
    },
    async push(key, value, ttlSec) {
      const n = Number(await cmd('RPUSH', key, JSON.stringify(value)));
      if (ttlSec) await cmd('EXPIRE', key, ttlSec); // refreshed on every push: an index must outlive what it points at
      return n;
    },
    async pushMany(key, values) {
      if (values.length) await cmd('RPUSH', key, ...values.map((v) => JSON.stringify(v)));
    },
    async list(key, limit) {
      const rows = await cmd('LRANGE', key, 0, limit ? limit - 1 : -1);
      return Array.isArray(rows) ? rows.map(parse) : [];
    },
    async listRemove(key, value) {
      await cmd('LREM', key, 0, JSON.stringify(value));
    },
    async trim(key, keepLast) {
      await cmd('LTRIM', key, -keepLast, -1);
    },
  };
}

export const keys = {
  post: (mediaId) => `post:${mediaId}`,
  event: (mid) => `evt:${mid}`,
  reply: (commentId) => `reply:${commentId}`,
  user: (igsid) => `user:${igsid}`,
  conv: (igsid, mediaId) => `conv:${igsid}:${mediaId}`,
  lock: (igsid) => `lock:${igsid}`,
  tries: (kind, id) => `tries:${kind}:${id}`,
  userConvs: (igsid) => `uconvs:${igsid}`,
  link: (linkId) => `link:${linkId}`,
  clicks: (linkId) => `clicks:${linkId}`,
  clickCount: (linkId) => `clickn:${linkId}`,
  checks: (igsid, day) => `chk:${igsid}:${day}`,
  globalRate: (day) => `rate:global:${day}`,
  rate: (igsid, day) => `rate:${igsid}:${day}`,
  reported: (kind) => `reported:${kind}`,
  failures: 'failures', // the last lines, for `midichat status`: the record when no webhook is configured
  // Per-post automations (automations.mjs)
  posts: 'posts', // every media id that has had an automation, for lists and reports
  automationNext: 'automation:next', // { config, armed_at }: the automation waiting for the next post
  lastBound: 'automation:last_bound', // { media_id, permalink, at, label }
  bindLock: 'lock:bind-next',
  bindTried: (mediaId) => `bind:tried:${mediaId}`, // one Instagram lookup per post per 30 s, not per comment
  bindOld: (mediaId) => `bind:old:${mediaId}`, // a post the listing showed to be older than the waiting automation
  stat: (mediaId, kind) => `stat:${mediaId}:${kind}`,
};
