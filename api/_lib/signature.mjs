// Signature checks. Pure: bytes and strings in, boolean out.
//
// Two different signers reach this server:
//   1. Meta, on every webhook POST: X-Hub-Signature-256: sha256=<hex hmac of the raw body, keyed with the app secret>
//   2. The operator's CLI (bin/midichat.mjs), on admin calls: X-MidiChat-Timestamp + X-MidiChat-Signature
//      over "<timestamp>.<raw body>"
//
// Both fail CLOSED: no secret configured means nothing verifies.

import { createHmac, timingSafeEqual } from 'node:crypto';

const HEX64 = /^[0-9a-f]{64}$/;

function hmacHex(secret, data) {
  return createHmac('sha256', secret).update(data).digest('hex');
}

function safeEqualHex(a, b) {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/**
 * Verify Meta's X-Hub-Signature-256 header against the RAW request body.
 * `secrets` is a list because an app using Instagram Login has two app secrets (the Meta app's and the
 * Instagram product's own) and Meta's docs only say "your app's App Secret". Either may be configured; an
 * empty list rejects everything.
 * @param {Uint8Array|Buffer} rawBody exact bytes as received (never a re-serialised object)
 * @param {string|null|undefined} header
 * @param {Array<string|undefined|null>} secrets
 */
export function verifyMetaSignature(rawBody, header, secrets) {
  if (typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const given = header.slice('sha256='.length).trim().toLowerCase();
  if (!HEX64.test(given)) return false;
  const usable = (secrets || []).filter((s) => typeof s === 'string' && s.length > 0);
  if (usable.length === 0) return false;
  let ok = false;
  for (const secret of usable) {
    // no early exit: every configured secret is always tried
    if (safeEqualHex(hmacHex(secret, rawBody), given)) ok = true;
  }
  return ok;
}

export const ADMIN_MAX_SKEW_MS = 5 * 60 * 1000;

/** Signature for an admin call. Used by the CLI and the tests. */
export function signAdmin(secret, timestampMs, rawBody) {
  return 'sha256=' + hmacHex(secret, Buffer.concat([Buffer.from(String(timestampMs) + '.'), Buffer.from(rawBody)]));
}

/**
 * Verify an admin call: HMAC over "<timestamp>.<body>", timestamp within five minutes of now (replay bound).
 */
export function verifyAdminSignature(rawBody, timestampHeader, signatureHeader, secret, nowMs) {
  if (typeof secret !== 'string' || secret.length < 16) return false;
  if (typeof timestampHeader !== 'string' || !/^\d{10,16}$/.test(timestampHeader)) return false;
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > ADMIN_MAX_SKEW_MS) return false;
  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) return false;
  const given = signatureHeader.slice('sha256='.length).trim().toLowerCase();
  if (!HEX64.test(given)) return false;
  const want = signAdmin(secret, ts, rawBody).slice('sha256='.length);
  return safeEqualHex(want, given);
}

/** Constant-time string comparison for the webhook verify token and the cron secret. */
export function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) return false;
  return safeEqualHex(hmacHex('cmp', a), hmacHex('cmp', b));
}
