// The HTTP layer, called exactly as Vercel calls it: a web Request in, a Response out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { webhookVerify, webhookReceive, redirect, adminPosts, adminErase, cronHealth, newId, ADMIN_HEADERS } from '../api/_lib/http.mjs';
import { signAdmin } from '../api/_lib/signature.mjs';
import { createReporter } from '../api/_lib/report.mjs';
import { armNextPost } from '../api/_lib/automations.mjs';
import { keys } from '../api/_lib/store.mjs';
import { makeDeps, fixture, sign, ADMIN_SECRET, READER, MEDIA, ARTICLE, BASE, transientError, igTime } from './helpers.mjs';

const post = (path, raw, headers = {}) => new Request(BASE + path, { method: 'POST', body: raw, headers });

// ---- webhook ---------------------------------------------------------------------------------------------------

test('GUARD signature: an unsigned or wrongly signed webhook is rejected before anything is parsed, stored or sent', async () => {
  const raw = fixture('comment-keyword.json');
  for (const headers of [{}, { 'x-hub-signature-256': sign(raw, 'attacker-guess') }, { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) }]) {
    const d = await makeDeps();
    const before = d.store._keys().length;
    const res = await webhookReceive(post('/api/webhook', raw, headers), d);
    assert.equal(res.status, 401);
    assert.equal(d.ig.calls.length, 0, 'nothing sent');
    assert.equal(d.store._keys().length, before, 'nothing stored');
  }
});

test('GUARD signature: a valid signature over a DIFFERENT body does not carry over', async () => {
  const d = await makeDeps();
  const genuine = fixture('comment-keyword.json');
  const forged = Buffer.from(genuine.toString().replace('9900000000000001', '6660000000000001'));
  const res = await webhookReceive(post('/api/webhook', forged, { 'x-hub-signature-256': sign(genuine) }), d);
  assert.equal(res.status, 401);
  assert.equal(d.ig.calls.length, 0);
});

test('a signed comment webhook runs the funnel end to end: comment, tap, link', async () => {
  const d = await makeDeps();
  const c = fixture('comment-keyword.json');
  assert.equal((await webhookReceive(post('/api/webhook', c, { 'x-hub-signature-256': sign(c) }), d)).status, 200);
  assert.equal(d.ig.sent().length, 1);
  assert.equal(d.ig.sent()[0].commentId, '17900000000000001');

  d.ig.follows = true;
  const t = fixture('message-quick-reply.json');
  assert.equal((await webhookReceive(post('/api/webhook', t, { 'x-hub-signature-256': sign(t) }), d)).status, 200);
  assert.match(JSON.stringify(d.ig.sent()[1].message), /\/r\/LinkId000001/);

  // Meta redelivers both: nothing more goes out
  await webhookReceive(post('/api/webhook', c, { 'x-hub-signature-256': sign(c) }), d);
  await webhookReceive(post('/api/webhook', t, { 'x-hub-signature-256': sign(t) }), d);
  assert.equal(d.ig.sent().length, 2, 'opener and link: once each');
});

test('the emoji comment in Meta\'s other payload shape works too', async () => {
  const d = await makeDeps({ env: { MIDICHAT_KEYWORDS: 'LINK,*️⃣' } });
  const c = fixture('comment-keyword-alt-shape.json');
  assert.equal((await webhookReceive(post('/api/webhook', c, { 'x-hub-signature-256': sign(c) }), d)).status, 200);
  assert.equal(d.ig.sent().length, 1);
});

test('a transient failure answers 500 so Meta redelivers; a handler exception does too, and is reported', async () => {
  const d = await makeDeps();
  d.ig.failures.push(transientError());
  const c = fixture('comment-keyword.json');
  assert.equal((await webhookReceive(post('/api/webhook', c, { 'x-hub-signature-256': sign(c) }), d)).status, 500);

  const e = await makeDeps();
  e.store.get = async () => { throw new Error('store: HTTP 500'); };
  assert.equal((await webhookReceive(post('/api/webhook', c, { 'x-hub-signature-256': sign(c) }), e)).status, 500);
  assert.equal(e.reports[0].kind, 'webhook_handler_exception');
});

test('signed but malformed or irrelevant bodies are acknowledged without action', async () => {
  const d = await makeDeps();
  const bad = Buffer.from('{not json');
  assert.equal((await webhookReceive(post('/api/webhook', bad, { 'x-hub-signature-256': sign(bad) }), d)).status, 400);
  const other = Buffer.from('{"object":"page","entry":[]}');
  assert.equal((await webhookReceive(post('/api/webhook', other, { 'x-hub-signature-256': sign(other) }), d)).status, 200);
  const huge = Buffer.alloc(1024 * 1024 + 1, 0x20);
  assert.equal((await webhookReceive(post('/api/webhook', huge, { 'x-hub-signature-256': sign(huge) }), d)).status, 413);
  assert.equal(d.ig.calls.length, 0);
});

test('verification handshake: echoes the challenge only for the right verify token', async () => {
  const { config } = await makeDeps();
  const ok = webhookVerify(new Request(BASE + '/api/webhook?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=verify-me'), config);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '1158201444');
  for (const q of ['hub.mode=subscribe&hub.challenge=1&hub.verify_token=wrong', 'hub.mode=subscribe&hub.challenge=1', 'hub.challenge=1&hub.verify_token=verify-me',
    'hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=%3Cscript%3E']) {
    assert.equal(webhookVerify(new Request(BASE + '/api/webhook?' + q), config).status, 403, q);
  }
  const unset = (await makeDeps({ env: { IG_WEBHOOK_VERIFY_TOKEN: '' } })).config;
  assert.equal(webhookVerify(new Request(BASE + '/api/webhook?hub.mode=subscribe&hub.challenge=1&hub.verify_token='), unset).status, 403);
});

// ---- redirect --------------------------------------------------------------------------------------------------

test('/r/<id> redirects to the stored link and nowhere else', async () => {
  const d = await makeDeps();
  await d.store.set(keys.link('AbCdEfGh2345'), { igsid: READER, media_id: MEDIA, url: ARTICLE });
  const res = await redirect(new Request(BASE + '/api/r?id=AbCdEfGh2345', { headers: { 'user-agent': 'Mozilla/5.0 Instagram' } }), d);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), ARTICLE);
  assert.equal(res.headers.get('set-cookie'), null, 'no cookie is set');
  assert.equal((await d.store.list(keys.clicks('AbCdEfGh2345'))).length, 1);
  const evil = await redirect(new Request(BASE + '/api/r?id=AbCdEfGh2345&url=https://evil.example&next=//evil.example'), d);
  assert.equal(evil.headers.get('location'), ARTICLE);
  assert.equal((await redirect(new Request(BASE + '/api/r?id=https%3A%2F%2Fevil.example'), d)).status, 404);
});

test('a store outage still gets the reader somewhere sensible', async () => {
  const d = await makeDeps();
  d.store.get = async () => { throw new Error('down'); };
  const res = await redirect(new Request(BASE + '/api/r?id=AbCdEfGh2345'), d);
  assert.equal(res.headers.get('location'), 'https://www.instagram.com/yourbrand/');
});

// ---- admin + cron ---------------------------------------------------------------------------------------------------

test('a declared oversize body is refused before it is read', async () => {
  const d = await makeDeps();
  const res = await webhookReceive(post('/api/webhook', '{}', { 'content-length': String(5 * 1024 * 1024) }), d);
  assert.equal(res.status, 413);
});

function admin(path, body, d, { secret = ADMIN_SECRET, at = d.now() } = {}) {
  const raw = Buffer.from(JSON.stringify(body));
  return post(path, raw, { [ADMIN_HEADERS.timestamp]: String(at), [ADMIN_HEADERS.signature]: signAdmin(secret, at, raw) });
}

test('post mappings are accepted only from the holder of the admin secret, inside the time window', async () => {
  const d = await makeDeps({ post: false });
  const body = { media_id: MEDIA, article_url: ARTICLE, keywords: ['LINK'], post_id: 'pipeline-post-7' };
  assert.equal((await adminPosts(post('/api/admin/posts', JSON.stringify(body)), d)).status, 401);
  assert.equal((await adminPosts(admin('/api/admin/posts', body, d, { secret: 'wrong-secret-0123456789' }), d)).status, 401);
  assert.equal((await adminPosts(admin('/api/admin/posts', body, d, { at: d.now() - 10 * 60_000 }), d)).status, 401);
  assert.equal(await d.store.get(keys.post(MEDIA)), null);
  assert.equal((await adminPosts(admin('/api/admin/posts', body, d), d)).status, 200);
  assert.equal((await d.store.get(keys.post(MEDIA))).article_url, ARTICLE);
  assert.equal((await adminPosts(admin('/api/admin/posts', { ...body, article_url: 'javascript:alert(1)' }, d), d)).status, 422);
});

test('erase is admin-only', async () => {
  const d = await makeDeps();
  await d.store.set(keys.user(READER), { igsid: READER });
  assert.equal((await adminErase(post('/api/admin/erase', JSON.stringify({ igsid: READER })), d)).status, 401);
  assert.ok(await d.store.get(keys.user(READER)));
  assert.equal((await adminErase(admin('/api/admin/erase', { igsid: READER }, d), d)).status, 200);
  assert.equal(await d.store.get(keys.user(READER)), null);
  assert.equal((await adminErase(admin('/api/admin/erase', { igsid: '../x' }, d), d)).status, 422);
});

test('the health cron needs its secret, reports a dead token, and attaches a waiting next-post automation', async () => {
  const d = await makeDeps({ post: false });
  assert.equal((await cronHealth(new Request(BASE + '/api/cron/health'), d)).status, 401);
  assert.equal((await cronHealth(new Request(BASE + '/api/cron/health', { headers: { authorization: 'Bearer wrong' } }), d)).status, 401);
  const auth = { headers: { authorization: 'Bearer cron-secret' } };
  assert.deepEqual(await (await cronHealth(new Request(BASE + '/api/cron/health', auth), d)).json(), { ok: true, enabled: true, bound: null });

  await armNextPost({ article_url: ARTICLE, label: 'tonight' }, d);
  d.ig.media = [{ id: '18000000000000101', timestamp: igTime(d.now() + 60_000), permalink: 'https://www.instagram.com/p/NEW1/' }];
  const out = await (await cronHealth(new Request(BASE + '/api/cron/health', auth), d)).json();
  assert.equal(out.bound.media_id, '18000000000000101');
  assert.equal((await d.store.get(keys.post('18000000000000101'))).article_url, ARTICLE);
  assert.match(d.notices[0], /next-post automation is now on/);

  d.ig.profileError = Object.assign(new Error('Error validating access token'), { code: 190, status: 400 });
  assert.deepEqual(await (await cronHealth(new Request(BASE + '/api/cron/health', auth), d)).json(), { ok: false, enabled: true, bound: null });
  assert.equal(d.reports[0].kind, 'messaging_token_unhealthy');
  const off = await makeDeps({ env: { MIDICHAT_ENABLED: undefined } });
  off.ig.profileError = Object.assign(new Error('Error validating access token'), { code: 190, status: 400 });
  assert.deepEqual(await (await cronHealth(new Request(BASE + '/api/cron/health', auth), off)).json(), { ok: false, enabled: false, bound: null }, 'a dead token is reported during setup too');
  assert.equal(off.reports[0].kind, 'messaging_token_unhealthy');
  const unconfigured = await makeDeps({ env: { MIDICHAT_ENABLED: undefined } });
  unconfigured.ig.whoami = async () => { throw new Error('instagram: not configured'); };
  assert.deepEqual(await (await cronHealth(new Request(BASE + '/api/cron/health', auth), unconfigured)).json(), { ok: true, enabled: false, configured: false, bound: null });
  assert.equal(unconfigured.reports.length, 0, 'no token yet is not a dead token');
});

// ---- reporter ---------------------------------------------------------------------------------------------------------

test('the webhook gets one line per failure kind per hour, escaped, with nothing token-shaped; notices go out as they are', async () => {
  const d = await makeDeps();
  const posts = [];
  const r = createReporter({
    webhookUrl: 'https://hooks.example/T/B/x', store: d.store, log: { error() {}, log() {} },
    fetchImpl: async (url, init) => { posts.push(JSON.parse(init.body)); return new Response('ok'); },
  });
  await r.failure('private_reply_failed', { code: 10, error: '<!channel> bad access_token=IGQVJsecret123 & more' });
  await r.failure('private_reply_failed', { code: 10 });
  await r.failure('private_reply_failed', { code: 10 });
  assert.equal(posts.length, 1);
  const line = posts[0].blocks[0].elements[0].text;
  assert.ok(line.includes('&lt;!channel&gt;') && !line.includes('<!channel>') && !line.includes('IGQVJsecret123'), line);
  assert.equal(posts[0].text, posts[0].content, 'the same line is offered the Slack way and the Discord way');
  assert.equal(posts[0].blocks[0].elements[0].verbatim, true, 'no auto-linking of mentions or URLs');
  d.clock.advance(61 * 60_000);
  await r.failure('private_reply_failed', { code: 10 });
  assert.equal(posts.length, 2);
  await r.notice('next-post automation is now on https://www.instagram.com/p/x/');
  assert.equal(posts.length, 3);

  const broken = createReporter({ webhookUrl: 'https://x', store: d.store, log: { error() {}, log() {} }, fetchImpl: async () => { throw new Error('webhook down'); } });
  await broken.failure('another_kind'); // must not throw
  const silent = createReporter({ webhookUrl: '', store: d.store, log: { error() {}, log() {} }, fetchImpl: () => { throw new Error('no webhook, no fetch'); } });
  await silent.failure('yet_another'); // the log line is the record; no network
});

test('a webhook post that fails releases the hourly dedupe, so the next occurrence is said; the lines are capped in the store', async () => {
  const d = await makeDeps();
  const { createReporter, FAILURES_KEPT } = await import('../api/_lib/report.mjs');
  let fail = true;
  const posts = [];
  const r = createReporter({ webhookUrl: 'https://hooks.example/x', store: d.store, log: { error() {}, log() {} }, fetchImpl: async (u, i) => { posts.push(i); if (fail) throw new Error('down'); return new Response('ok'); } });
  await r.failure('dm_send_failed');
  fail = false;
  await r.failure('dm_send_failed');
  assert.equal(posts.length, 2, 'said again after the first attempt failed');
  await r.failure('dm_send_failed');
  assert.equal(posts.length, 2, 'then deduped for the hour');
  for (let i = 0; i < FAILURES_KEPT + 20; i++) { d.clock.advance(61 * 60_000); await r.failure('dm_send_failed'); }
  assert.equal((await d.store.list(keys.failures)).length, FAILURES_KEPT);
});

test('the reporter dedupes in memory when the store itself is down', async () => {
  const d = await makeDeps();
  const posts = [];
  d.store.setNX = async () => { throw new Error('store: HTTP 500'); };
  const r = createReporter({ webhookUrl: 'https://hooks.example/x', store: d.store, log: { error() {}, log() {} }, fetchImpl: async (u, i) => { posts.push(i); return new Response('ok'); } });
  await r.failure('store_or_internal_error');
  await r.failure('store_or_internal_error');
  assert.equal(posts.length, 1);
});

test('link ids are unguessable and URL-safe', () => {
  const ids = new Set(Array.from({ length: 2000 }, () => newId()));
  assert.equal(ids.size, 2000);
  for (const id of ids) assert.match(id, /^[A-Za-z0-9]{12}$/);
});
