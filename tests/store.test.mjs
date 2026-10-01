// The Upstash REST client, against a fake Redis: command shapes, TTLs, atomic setNX, and errors that mark
// themselves transient (so the funnel asks Meta to redeliver instead of deciding anything).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createUpstashStore, createMemoryStore } from '../api/_lib/store.mjs';

function fakeRedis() {
  const data = new Map();
  const calls = [];
  const fetchImpl = async (url, init) => {
    const args = JSON.parse(init.body);
    calls.push(args);
    const [cmd, key, ...rest] = args;
    let result = null;
    if (cmd === 'GET') result = data.get(key) ?? null;
    else if (cmd === 'MGET') result = [key, ...rest].map((k) => data.get(k) ?? null);
    else if (cmd === 'SET') {
      if (rest.includes('NX') && data.has(key)) result = null;
      else { data.set(key, rest[0]); result = 'OK'; }
    } else if (cmd === 'DEL') { data.delete(key); result = 1; }
    else if (cmd === 'INCR') { const n = Number(data.get(key) || 0) + 1; data.set(key, String(n)); result = n; }
    else if (cmd === 'EXPIRE') result = 1;
    else if (cmd === 'RPUSH') { const l = JSON.parse(data.get(key) || '[]'); l.push(...rest); data.set(key, JSON.stringify(l)); result = l.length; }
    else if (cmd === 'LRANGE') { const l = JSON.parse(data.get(key) || '[]'); const [s, e] = rest; result = l.slice(s, e === -1 ? undefined : e + 1); }
    else if (cmd === 'LREM') { const l = JSON.parse(data.get(key) || '[]'); data.set(key, JSON.stringify(l.filter((x) => x !== rest[1]))); result = 1; }
    else if (cmd === 'LTRIM') { const l = JSON.parse(data.get(key) || '[]'); data.set(key, JSON.stringify(l.slice(rest[0]))); result = 'OK'; }
    return Response.json({ result });
  };
  return { fetchImpl, calls, data };
}

test('Upstash: values are JSON, TTLs ride on the command, setNX is one atomic SET NX', async () => {
  const r = fakeRedis();
  const s = createUpstashStore({ url: 'https://redis.example/', token: 't', fetchImpl: r.fetchImpl });
  await s.set('a', { x: 1 }, 60);
  assert.deepEqual(r.calls.at(-1), ['SET', 'a', '{"x":1}', 'EX', 60]);
  assert.deepEqual(await s.get('a'), { x: 1 });
  assert.equal(await s.setNX('a', { y: 2 }, 60), false);
  assert.equal(await s.setNX('b', { y: 2 }, 60), true);
  assert.deepEqual(r.calls.at(-1), ['SET', 'b', '{"y":2}', 'NX', 'EX', 60]);
  assert.equal(await s.incr('n', 10), 1);
  assert.deepEqual(r.calls.at(-1), ['EXPIRE', 'n', 10], 'the TTL is set only when the counter is new');
  assert.equal(await s.incr('n', 10), 2);
  assert.equal(r.calls.at(-1)[0], 'INCR');
  await s.push('l', 'one', 5);
  assert.deepEqual(r.calls.at(-1), ['EXPIRE', 'l', 5]);
  await s.push('l', 'two', 5);
  assert.deepEqual(r.calls.at(-1), ['EXPIRE', 'l', 5], 'the TTL is refreshed on every push');
  assert.deepEqual(await s.list('l'), ['one', 'two']);
  assert.deepEqual(await s.list('l', 1), ['one']);
  await s.listRemove('l', 'one');
  assert.deepEqual(await s.list('l'), ['two']);
  assert.deepEqual(await s.mget(['a', 'missing', 'b']), [{ x: 1 }, null, { y: 2 }]);
});

test('GUARD Upstash: MGET with no keys is never sent (Redis rejects it)', async () => {
  const r = fakeRedis();
  const s = createUpstashStore({ url: 'https://redis.example', token: 't', fetchImpl: r.fetchImpl });
  assert.deepEqual(await s.mget([]), []);
  assert.equal(r.calls.length, 0);
});

test('Upstash: a network error, a non-2xx or a rejected command is a transient store error with no body in it', async () => {
  const boom = createUpstashStore({ url: 'https://redis.example', token: 't', fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(boom.get('a'), (e) => e.transient === true && e.store === true && /store: TypeError/.test(e.message));
  const http = createUpstashStore({ url: 'https://redis.example', token: 't', fetchImpl: async () => new Response('{"error":"WRONGPASS secret-value"}', { status: 401 }) });
  await assert.rejects(http.get('a'), (e) => e.transient === true && e.message === 'store: HTTP 401');
  const rejected = createUpstashStore({ url: 'https://redis.example', token: 't', fetchImpl: async () => Response.json({ error: 'ERR syntax secret-value' }) });
  await assert.rejects(rejected.get('a'), (e) => e.transient === true && !/secret/.test(e.message));
  assert.throws(() => createUpstashStore({ url: '', token: '' }), /not configured/);
});

test('the memory store honours TTLs against the injected clock, like Redis would', async () => {
  let t = 1000;
  const s = createMemoryStore(() => t);
  await s.set('a', 1, 10);
  assert.equal(await s.get('a'), 1);
  t += 10_001;
  assert.equal(await s.get('a'), null);
  assert.equal(await s.setNX('a', 2, 10), true, 'expired keys can be claimed again');
});
