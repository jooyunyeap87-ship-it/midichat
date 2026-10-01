// The operator CLI, against a fake server that checks every signature the way the real one does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { main, sign, automationConfig, parseArgs, readEnvFile } from '../bin/midichat.mjs';
import { verifyAdminSignature, signAdmin } from '../api/_lib/signature.mjs';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL_ = 'https://midichat.example';
const SECRET = 'cli-admin-secret-0123456789';
const NOW = 1_790_000_000_000;
const MEDIA = [
  { media_id: '18000000000000102', permalink: 'https://www.instagram.com/p/NEWTWO/', caption: 'second post' },
  { media_id: '18000000000000101', permalink: 'https://www.instagram.com/reel/NEWONEabc/', caption: 'first post' },
  { media_id: '18000000000000100', permalink: 'https://www.instagram.com/p/NEWONE/', caption: 'old post' },
];

function harness(answers = {}) {
  const calls = [];
  const printed = [];
  const fetchImpl = async (url, init) => {
    const raw = init.body;
    const ok = verifyAdminSignature(Buffer.from(raw), init.headers['X-MidiChat-Timestamp'], init.headers['X-MidiChat-Signature'], SECRET, NOW);
    const body = JSON.parse(raw);
    calls.push({ path: new URL(url).pathname, body, signed: ok });
    if (!ok) return new Response('bad signature', { status: 401 });
    if (body.action === 'media') return Response.json({ ok: true, media: MEDIA });
    const ans = answers[body.action] || { ok: true, echoed: body };
    return Response.json(ans, { status: ans.ok === false ? 422 : 200 });
  };
  const run = (argv) => main(argv, { env: { MIDICHAT_URL: URL_, MIDICHAT_ADMIN_SECRET: SECRET }, fetchImpl, now: () => NOW, print: (s) => printed.push(JSON.parse(s)) });
  return { calls, printed, run, last: () => printed.at(-1) };
}

test('the CLI signs exactly like the server verifies (shared vector)', () => {
  const body = '{"media_id":"18000000000000001","article_url":"https://example.com/a"}';
  assert.equal(sign('shared-vector-secret-0123456789', 1790000000000, body), 'sha256=d51341e6247954c9898884dc91e61c50d0ef3c0c7bcbbcc68b60187cb09befd1');
  assert.equal(sign(SECRET, NOW, body), signAdmin(SECRET, NOW, Buffer.from(body)));
});

test('not configured: exit 2 and no request; a bad URL or a short secret count as not configured', async () => {
  for (const env of [{}, { MIDICHAT_URL: 'http://insecure.example', MIDICHAT_ADMIN_SECRET: SECRET }, { MIDICHAT_URL: URL_, MIDICHAT_ADMIN_SECRET: 'short' }]) {
    const printed = [];
    const code = await main(['status'], { env, fetchImpl: () => { throw new Error('must not be called'); }, print: (s) => printed.push(s) });
    assert.equal(code, 2);
    assert.match(printed[0], /not configured/);
  }
});

test('GUARD --yes takes no value: --yes=false is refused, not treated as yes', async () => {
  const h = harness();
  assert.equal(await h.run(['set', '--post', '18000000000000102', '--link', 'https://example.com/a', '--yes=false']), 3);
  assert.match(h.last().error, /takes no value/);
  assert.equal(h.calls.length, 0);
});

test('a signed request is never re-sent to a redirect target', async () => {
  const inits = [];
  const fetchImpl = async (url, init) => { inits.push(init); return Response.json({ ok: true }); };
  await main(['status'], { env: { MIDICHAT_URL: URL_, MIDICHAT_ADMIN_SECRET: SECRET }, fetchImpl, now: () => NOW, print: () => {} });
  assert.equal(inits[0].redirect, 'error');
});

test('an explicit --env file is the only source, and an unreadable one is "not configured"', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'midichat-cli-'));
  const file = join(dir, 'b.env');
  writeFileSync(file, `MIDICHAT_URL=https://b.example\nMIDICHAT_ADMIN_SECRET=${SECRET}\n`);
  const urls = [];
  const fetchImpl = async (url) => { urls.push(url); return Response.json({ ok: true }); };
  await main(['status', '--env', file], { env: { MIDICHAT_URL: 'https://a.example', MIDICHAT_ADMIN_SECRET: SECRET }, fetchImpl, now: () => NOW, print: () => {} });
  assert.match(urls[0], /^https:\/\/b\.example\//, 'the file wins over the ambient environment');
  const printed = [];
  const code = await main(['status', '--env', join(dir, 'missing.env')], { env: { MIDICHAT_URL: 'https://a.example', MIDICHAT_ADMIN_SECRET: SECRET }, fetchImpl, now: () => NOW, print: (s) => printed.push(s) });
  assert.equal(code, 2, 'a mistyped --env must not fall back to another account');
  assert.equal(urls.length, 1);
});

test('an env file works, and the secret is never printed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'midichat-cli-'));
  const file = join(dir, 'env');
  writeFileSync(file, `# comment\nexport MIDICHAT_URL="${URL_}"\nMIDICHAT_ADMIN_SECRET='${SECRET}'\n`);
  assert.deepEqual(readEnvFile(file), { MIDICHAT_URL: URL_, MIDICHAT_ADMIN_SECRET: SECRET });
  const printed = [];
  const code = await main(['status', '--env', file], { env: {}, fetchImpl: async () => Response.json({ ok: true }), now: () => NOW, print: (s) => printed.push(s) });
  assert.equal(code, 0);
  assert.ok(!printed.join('').includes(SECRET));
});

test('GUARD preview first: set and next without --yes send a preview and write nothing', async () => {
  const h = harness();
  assert.equal(await h.run(['set', '--post', 'latest', '--link', 'https://example.com/a', '--keyword', 'LINK', '--keyword', '🔥', '--label', 'L']), 0);
  const [, preview] = h.calls;
  assert.equal(preview.body.action, 'preview');
  assert.equal(preview.body.media_id, '18000000000000102', '"latest" resolved to the newest post');
  assert.deepEqual(preview.body.config, { article_url: 'https://example.com/a', keywords: ['LINK', '🔥'], label: 'L' });
  assert.equal(h.last().confirm_required, true);
  assert.equal(h.last().media_id, '18000000000000102');
  assert.ok(h.calls.every((c) => c.body.action !== 'set' && c.body.action !== 'next_arm'));

  await h.run(['next', '--link', 'https://example.com/b', '--all-comments', '--gate', 'off']);
  const last = h.calls.at(-1).body;
  assert.equal(last.action, 'next_preview');
  assert.deepEqual(last.config, { article_url: 'https://example.com/b', trigger: 'all', gate: 'off' });
});

test('GUARD --yes needs the media id the preview showed, never "latest" or a link', async () => {
  const h = harness();
  for (const ref of ['latest', 'https://www.instagram.com/p/NEWTWO/', 'NEWTWO']) {
    assert.equal(await h.run(['set', '--post', ref, '--link', 'https://example.com/a', '--yes']), 3, ref);
    assert.match(h.last().error, /media_id from the preview/);
  }
  assert.equal(await h.run(['on', '--post', 'latest', '--yes']), 3);
  assert.equal(h.calls.length, 0, 'nothing was even asked of the server');
  assert.equal(await h.run(['set', '--post', '18000000000000102', '--link', 'https://example.com/a', '--yes']), 0);
  assert.deepEqual(h.calls.at(-1).body, { action: 'set', media_id: '18000000000000102', config: { article_url: 'https://example.com/a' } });
  assert.equal(h.calls.length, 1, 'with a media id and --yes there is no listing call: the id is used as given');
});

test('on previews first; with --yes it switches on; off is immediate', async () => {
  const h = harness();
  assert.equal(await h.run(['on', '--post', '18000000000000101']), 0);
  assert.equal(h.calls.at(-1).body.action, 'preview');
  assert.equal(h.last().confirm_required, true);
  assert.equal(h.last().target.caption, 'first post');
  await h.run(['on', '--post', '18000000000000101', '--yes']);
  assert.deepEqual(h.calls.at(-1).body, { action: 'on', media_id: '18000000000000101' });
  await h.run(['off', '--post', 'https://www.instagram.com/reel/NEWONEabc/']);
  assert.deepEqual(h.calls.at(-1).body, { action: 'off', media_id: '18000000000000101' });
});

test('GUARD a shortcode matches exactly, not any longer code it starts', async () => {
  const h = harness();
  await h.run(['report', '--post', 'NEWONE']);
  assert.equal(h.calls.at(-1).body.media_id, '18000000000000100', 'NEWONE is the /p/NEWONE/ post, not /reel/NEWONEabc/');
  await h.run(['report', '--post', 'NEWONEabc']);
  assert.equal(h.calls.at(-1).body.media_id, '18000000000000101');
  assert.equal(await h.run(['report', '--post', 'ZZZZZZ']), 3);
  assert.match(h.last().error, /no recent post matches ZZZZZZ/);
});

test('wording flags, --reset-wording, --keyword-only and --gate default map to the server\'s fields', () => {
  const a = parseArgs(['--opener', 'Hi there.', '--link-button', 'Open', '--keyword-only', '--gate', 'default'], { booleans: ['keyword-only'] });
  assert.deepEqual(automationConfig(a), { trigger: 'keyword', gate: null, copy: { opener: 'Hi there.', link_button: 'Open' } });
  assert.deepEqual(automationConfig(parseArgs(['--reset-wording', '--opener', 'x'], { booleans: ['reset-wording'] })), { copy: {} });
  assert.deepEqual(automationConfig(parseArgs(['--all-comments'], { booleans: ['all-comments'] })), { trigger: 'all' });
  assert.throws(() => parseArgs(['--link']), /needs a value/);
});

test('next --cancel, status, tick, posts and erase', async () => {
  const h = harness();
  await h.run(['next', '--cancel']);
  assert.deepEqual(h.calls.at(-1).body, { action: 'next_cancel' });
  await h.run(['status']);
  assert.deepEqual(h.calls.at(-1).body, { action: 'status' });
  await h.run(['tick']);
  assert.deepEqual(h.calls.at(-1).body, { action: 'tick' });
  await h.run(['posts', '--limit', '3']);
  assert.deepEqual(h.calls.at(-1).body, { action: 'media', limit: 3 });
  assert.equal(await h.run(['erase', '--igsid', 'not-an-id']), 3);
  await h.run(['erase', '--igsid', '9900000000000001']);
  assert.deepEqual([h.calls.at(-1).path, h.calls.at(-1).body], ['/api/admin/erase', { igsid: '9900000000000001' }]);
  assert.ok(h.calls.every((c) => c.signed), 'every request carried a valid signature');
});

test('a refusal from the server is exit 3 with its errors passed through', async () => {
  const h = harness({ set: { ok: false, errors: ['copy.send_button is 25 characters; the limit is 20'] } });
  assert.equal(await h.run(['set', '--post', '18000000000000102', '--link', 'https://example.com/a', '--send-button', 'x'.repeat(25), '--yes']), 3);
  assert.match(h.last().errors[0], /limit is 20/);
  assert.equal(await h.run(['launch']), 3);
  assert.match(h.last().error, /usage/);
  const g = harness();
  assert.equal(await g.run(['set', '--post', '18000000000000102', '--link', 'https://example.com/a', '--yes', '--dry-run']), 3, 'there is no dry run: a flag that does nothing must not look like a safety net');
  assert.equal(g.calls.length, 0, 'refused before anything was sent');
});
