// Signature, keyword matcher, parser, copy rules. Pure functions, no doubles needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { verifyMetaSignature, verifyAdminSignature, signAdmin, safeEqualString } from '../api/_lib/signature.mjs';
import { matchKeyword, classifyDmText, splitKeywords } from '../api/_lib/keyword.mjs';
import { parseWebhook } from '../api/_lib/parse.mjs';
import { copyFor, followPrompt, linkMessage, parseArticlePayload } from '../api/_lib/copy.mjs';
import { loadConfig } from '../api/_lib/config.mjs';
import { scrub } from '../api/_lib/ig.mjs';
import { fixture, sign, APP_SECRET, ADMIN_SECRET, ACCOUNT, READER, MEDIA } from './helpers.mjs';

// ---- signatures -------------------------------------------------------------------------------------------

test('Meta signature: the right secret over the exact bytes verifies; anything else does not', () => {
  const raw = fixture('comment-keyword.json');
  assert.equal(verifyMetaSignature(raw, sign(raw), [APP_SECRET]), true);
  assert.equal(verifyMetaSignature(raw, sign(raw), [undefined, APP_SECRET]), true, 'either configured app secret may sign');
  assert.equal(verifyMetaSignature(raw, sign(raw).toUpperCase().replace('SHA256=', 'sha256='), [APP_SECRET]), true);

  const tampered = Buffer.from(raw.toString().replace('reader_one', 'someone_else'));
  assert.equal(verifyMetaSignature(tampered, sign(raw), [APP_SECRET]), false);
  assert.equal(verifyMetaSignature(raw, sign(raw, 'another-secret'), [APP_SECRET]), false);
  for (const header of [null, undefined, '', 'sha256=', 'sha1=' + 'a'.repeat(40), 'sha256=zz', sign(raw).slice(0, -2), 12345]) {
    assert.equal(verifyMetaSignature(raw, header, [APP_SECRET]), false, String(header));
  }
});

test('Meta signature fails CLOSED when no secret is configured', () => {
  const raw = fixture('comment-keyword.json');
  for (const secrets of [[], [undefined], [''], null, undefined]) {
    assert.equal(verifyMetaSignature(raw, sign(raw, ''), secrets), false);
    assert.equal(verifyMetaSignature(raw, sign(raw), secrets), false);
  }
});

test('Meta signs the escaped-unicode bytes it sent: verification must not re-serialise', () => {
  const raw = Buffer.from('{"object":"instagram","entry":[{"id":"1","changes":[{"field":"comments","value":{"text":"caf\\u00e9 \\ud83d\\ude00"}}]}]}');
  assert.equal(verifyMetaSignature(raw, sign(raw), [APP_SECRET]), true);
  const reserialised = Buffer.from(JSON.stringify(JSON.parse(raw.toString())));
  assert.notDeepEqual(reserialised, raw);
  assert.equal(verifyMetaSignature(reserialised, sign(raw), [APP_SECRET]), false);
});

test('admin signature: bound to the body and to a five-minute window', () => {
  const now = 1_790_000_000_000;
  const body = Buffer.from('{"media_id":"18000000000000001"}');
  const sig = signAdmin(ADMIN_SECRET, now, body);
  assert.equal(verifyAdminSignature(body, String(now), sig, ADMIN_SECRET, now + 60_000), true);
  assert.equal(verifyAdminSignature(body, String(now), sig, ADMIN_SECRET, now + 6 * 60_000), false, 'replayed later');
  assert.equal(verifyAdminSignature(Buffer.from('{}'), String(now), sig, ADMIN_SECRET, now), false, 'different body');
  assert.equal(verifyAdminSignature(body, String(now + 1), sig, ADMIN_SECRET, now), false, 'different timestamp');
  assert.equal(verifyAdminSignature(body, String(now), sig, 'short', now), false);
  assert.equal(verifyAdminSignature(body, String(now), sig, '', now), false);
  assert.equal(verifyAdminSignature(body, 'NaN', sig, ADMIN_SECRET, now), false);
});

test('the admin signer pins a shared vector (the CLI is tested against the same one)', () => {
  const body = Buffer.from('{"media_id":"18000000000000001","article_url":"https://example.com/a"}');
  const expected = 'sha256=d51341e6247954c9898884dc91e61c50d0ef3c0c7bcbbcc68b60187cb09befd1';
  assert.equal(signAdmin('shared-vector-secret-0123456789', 1790000000000, body), expected);
  assert.equal(verifyAdminSignature(body, '1790000000000', expected, 'shared-vector-secret-0123456789', 1790000000000), true);
});

test('GUARD the server refuses a correctly signed admin call when the configured secret is short', () => {
  const now = 1_790_000_000_000;
  const body = Buffer.from('{"action":"status"}');
  const weak = 'fifteen-chars-x';
  assert.equal(weak.length, 15);
  assert.equal(verifyAdminSignature(body, String(now), signAdmin(weak, now, body), weak, now), false);
  const strong = 'sixteen-chars-xx';
  assert.equal(verifyAdminSignature(body, String(now), signAdmin(strong, now, body), strong, now), true);
});

test('safeEqualString never accepts an empty value', () => {
  assert.equal(safeEqualString('abc', 'abc'), true);
  assert.equal(safeEqualString('abc', 'abd'), false);
  assert.equal(safeEqualString('', ''), false);
  assert.equal(safeEqualString(undefined, undefined), false);
});

// ---- keywords -----------------------------------------------------------------------------------------------

const T = { words: ['LINK'], emojis: ['✳️'] };

test('the word matches as a whole word, any case, any punctuation around it', () => {
  for (const s of ['LINK', 'link', 'Link!', ' link ', 'LINK please', 'send me the link 🙏', 'link.', '"LINK"', 'ＬＩＮＫ', 'li​nk']) {
    assert.equal(matchKeyword(s, T).matched, true, s);
  }
});

test('near misses do not trigger a DM', () => {
  for (const s of ['linkedin', 'blink', 'links', 'l i n k', 'great post', '', '   ', 'unlink', 'f*** this', 'a * b', '5 * 3 = 15', '**bold**text']) {
    assert.equal(matchKeyword(s, T).matched, false, s);
  }
  for (const v of [null, undefined, 42, {}, []]) assert.equal(matchKeyword(v, T).matched, false);
});

test('✳️ matches in every form a phone produces, anywhere in the comment; look-alikes match when they are the whole comment', () => {
  for (const s of ['✳️', '✳', 'yes ✳️ please', '✳️✳️', 'send it ✳']) {
    assert.deepEqual(matchKeyword(s, T), { matched: true, by: 'emoji', trigger: '✳️' }, JSON.stringify(s));
  }
  for (const s of ['*️⃣', '*⃣', '*', ' * ', '＊', '✱', '✴️', '❇️', '**']) {
    assert.deepEqual(matchKeyword(s, T), { matched: true, by: 'emoji', trigger: '✳️' }, JSON.stringify(s));
  }
  for (const s of ['great ✴️ post', 'love it ❇️', 'f*** this']) assert.equal(matchKeyword(s, T).matched, false, s);
});

test('the keycap asterisk works the same way when it is the configured emoji', () => {
  const K = { words: [], emojis: ['*️⃣'] };
  for (const s of ['*️⃣', '*⃣', 'yes *️⃣ please', '*', '**']) assert.equal(matchKeyword(s, K).matched, true, s);
  assert.equal(matchKeyword('f*** this', K).matched, false);
});

test('any other emoji matches anywhere in the comment', () => {
  const F = { words: [], emojis: ['🔥'] };
  for (const s of ['🔥', 'yes 🔥🔥', 'send 🔥 please']) assert.equal(matchKeyword(s, F).matched, true, s);
  assert.equal(matchKeyword('send it', F).matched, false);
});

test('splitKeywords sorts a mixed list into words and emoji and drops the rest', () => {
  assert.deepEqual(splitKeywords(['LINK', '🔥', 'two words', '', 'x', '✳️', 7]), { words: ['LINK'], emojis: ['🔥', '✳️'] });
  assert.deepEqual(splitKeywords(undefined), { words: [], emojis: [] });
});

test('config: keywords come from MIDICHAT_KEYWORDS, and there is no default word or emoji', () => {
  const none = loadConfig({});
  assert.deepEqual([none.words, none.emojis], [[], []]);
  const some = loadConfig({ MIDICHAT_KEYWORDS: ' LINK , 🔥 ,bad word' });
  assert.deepEqual([some.words, some.emojis], [['LINK'], ['🔥']]);
  assert.equal(none.enabled, false, 'off unless exactly "true"');
  assert.equal(loadConfig({ MIDICHAT_ENABLED: 'TRUE', MIDICHAT_BASE_URL: 'https://x.example' }).enabled, false);
  assert.equal(loadConfig({ MIDICHAT_ENABLED: 'true', MIDICHAT_BASE_URL: 'https://x.example' }).enabled, true);
  assert.equal(loadConfig({ IG_USERNAME: '@YourBrand' }).handle, '@yourbrand');
  assert.equal(loadConfig({ VERCEL_PROJECT_PRODUCTION_URL: 'midichat.vercel.app' }).baseUrl, 'https://midichat.vercel.app');
  assert.equal(loadConfig({ VERCEL_PROJECT_PRODUCTION_URL: 'x.vercel.app', MIDICHAT_BASE_URL: 'https://go.example.com/' }).baseUrl, 'https://go.example.com');
});

test('a huge comment is bounded, not scanned forever', () => {
  const big = 'x'.repeat(200_000) + ' LINK';
  const t0 = process.hrtime.bigint();
  assert.equal(matchKeyword(big, T).matched, false, 'only the first 500 characters count');
  assert.ok(Number(process.hrtime.bigint() - t0) < 50e6);
});

test('DM intents: only exact, whole-message phrases', () => {
  assert.equal(classifyDmText('STOP'), 'stop');
  assert.equal(classifyDmText('Stop.'), 'stop');
  assert.equal(classifyDmText('unsubscribe'), 'stop');
  assert.equal(classifyDmText('start'), 'start');
  assert.equal(classifyDmText('I followed!'), 'follow_claim');
  assert.equal(classifyDmText("I've followed"), 'follow_claim');
  for (const t of ['done', 'follow', 'i did', 'following']) assert.equal(classifyDmText(t), 'none', t);
  assert.equal(classifyDmText('FOLLOWED'), 'follow_claim');
  assert.equal(classifyDmText("don't stop posting these"), 'none');
  assert.equal(classifyDmText('I followed you years ago, can we talk about a feature?'), 'none');
  assert.equal(classifyDmText(''), 'none');
  assert.equal(classifyDmText(null), 'none');
});

test('ids that could split a store key are refused', () => {
  const [ev] = parseWebhook({ object: 'instagram', entry: [{ id: '1', changes: [{ field: 'comments', value: { id: '17:9', from: { id: '99:1', username: 'x' }, media: { id: '18.0' } } }] }] });
  assert.deepEqual([ev.commentId, ev.from.id, ev.mediaId], [null, null, null]);
});

// ---- parser -------------------------------------------------------------------------------------------------

test('both comment shapes Meta documents parse to the same event', () => {
  const a = parseWebhook(JSON.parse(fixture('comment-keyword.json')));
  const b = parseWebhook(JSON.parse(fixture('comment-keyword-alt-shape.json')));
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  assert.deepEqual(
    { ...a[0], commentId: 'x', text: 'x' },
    { ...b[0], commentId: 'x', text: 'x' },
  );
  assert.equal(a[0].commentId, '17900000000000001');
  assert.equal(b[0].commentId, '17900000000000002');
  assert.deepEqual(a[0].from, { id: READER, username: 'reader_one' });
  assert.equal(a[0].mediaId, MEDIA);
  assert.equal(a[0].accountId, ACCOUNT);
});

test('messaging shapes: quick reply, plain text, postback, echo', () => {
  const [qr] = parseWebhook(JSON.parse(fixture('message-quick-reply.json')));
  assert.equal(qr.type, 'message');
  assert.equal(qr.quickReplyPayload, 'FOLLOWED:' + MEDIA);
  assert.equal(qr.senderId, READER);
  const [txt] = parseWebhook(JSON.parse(fixture('message-text.json')));
  assert.equal(txt.text, 'followed');
  assert.equal(txt.quickReplyPayload, null);
  const [pb] = parseWebhook(JSON.parse(fixture('postback.json')));
  assert.equal(pb.type, 'postback');
  assert.equal(pb.payload, 'FOLLOWED:' + MEDIA);
  const [echo] = parseWebhook(JSON.parse(fixture('message-echo.json')));
  assert.equal(echo.isEcho, true);
});

test('hostile or unexpected bodies produce no events and no exception', () => {
  for (const body of [null, 1, 'x', [], {}, { object: 'page', entry: [] }, { object: 'instagram' }, { object: 'instagram', entry: 'x' },
    { object: 'instagram', entry: [null, 5, { changes: 'x', messaging: 'y' }, { changes: [null, { field: 'comments' }, { field: 'comments', value: 7 }] }] },
    { object: 'instagram', entry: [{ messaging: [null, {}, { reaction: {} }, { read: {} }] }] }]) {
    assert.deepEqual(parseWebhook(body), []);
  }
  const [ev] = parseWebhook({ object: 'instagram', entry: [{ id: { $ne: 1 }, changes: [{ field: 'comments', value: { id: ['a'], from: { id: '1;DROP', username: 9 }, text: { x: 1 }, media: { id: '../..' } } }] }] });
  assert.deepEqual(
    { a: ev.accountId, c: ev.commentId, f: ev.from, t: ev.text, m: ev.mediaId },
    { a: null, c: null, f: { id: null, username: '' }, t: '', m: null },
    'objects, arrays and ids with odd characters become null or empty, never pass through',
  );
});

// ---- copy rules ------------------------------------------------------------------------------------------------

test('copy carries the account handle and fits Meta\'s limits', () => {
  const C = copyFor('@yourbrand');
  assert.match(C.followFirst, /Follow @yourbrand first/);
  assert.ok(C.followedButton.length <= 20 && C.linkButton.length <= 20 && C.sendButton.length <= 20);
  for (const v of ['opener', 'not_yet', 'check_failed']) {
    assert.ok(followPrompt(C, 'button', MEDIA, v).attachment.payload.text.length <= 640);
    assert.ok(Buffer.byteLength(followPrompt(C, 'text', MEDIA, v).text) <= 1000);
  }
  assert.ok(Buffer.byteLength(linkMessage(C, 'text', 'https://midichat.example/r/ABCDEFGHJKLM').text) <= 1000);
  assert.equal(parseArticlePayload(followPrompt(C, 'quick_reply', MEDIA).quick_replies[0].payload), MEDIA);
  assert.equal(parseArticlePayload(followPrompt(C, 'button', MEDIA, 'opener').attachment.payload.buttons[0].payload), MEDIA);
  assert.equal(parseArticlePayload(followPrompt(C, 'button', MEDIA, 'not_yet').attachment.payload.buttons[0].payload), MEDIA);
  for (const bad of ['SEND:', 'SEND:../x', 'SENDX:180000', 'FOLLOWED:1', null, 7]) assert.equal(parseArticlePayload(bad), null, String(bad));
  const longest = Object.values(copyFor('@' + 'x'.repeat(30))).reduce((m, s) => Math.max(m, s.length), 0);
  assert.ok(longest <= 640, 'the longest handle Instagram allows still fits');
});

test('scrub removes anything token-shaped before it can reach a log or a webhook', () => {
  const s = scrub('GET /x?access_token=IGQVJabc123&fields=id failed; Bearer IGAAabc.def-123 ; ' + 'A'.repeat(80));
  assert.ok(!/IGQVJ|IGAAabc|A{60}/.test(s), s);
});

test('no file in api/ reads a secret from anywhere but config.mjs, and none logs one', () => {
  const dir = new URL('../api/_lib/', import.meta.url);
  for (const f of readdirSync(dir)) {
    const src = readFileSync(new URL(f, dir), 'utf8');
    if (f !== 'config.mjs') assert.ok(!/process\.env\.[A-Z_]*(TOKEN|SECRET)/.test(src), f + ' reads a secret directly');
    assert.ok(!/console\.(log|error|warn)\([^)]*secrets/.test(src), f + ' logs config.secrets');
  }
});
