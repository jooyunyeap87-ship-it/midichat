# Security

## Reporting a vulnerability

Email the address in the repository's GitHub profile, or open a private security advisory on GitHub
(Security → Report a vulnerability). Please do not open a public issue for anything that could let someone
send messages from an account they do not own.

## What the design guarantees

- Nothing unsigned is parsed. Webhooks are verified with Meta's `X-Hub-Signature-256` over the raw bytes;
  admin calls with HMAC-SHA256 over `timestamp.body`, replay-bound to five minutes; the cron with a bearer
  secret; the handshake with a constant-time compare. All fail closed when unconfigured.
- Nothing is sent unless `MIDICHAT_ENABLED` is exactly `true`.
- Secrets are read in one file (`api/_lib/config.mjs`), travel in headers, never in URLs, and are scrubbed
  from every error message, log line and report (`scrub()` in `api/_lib/ig.mjs`). A test enforces that no
  other file reads a secret and none logs one.
- `/r/<id>` redirects only to what the store holds; it is not an open redirect, and it sets no cookie.
- Comment and message text is compared, never evaluated, interpolated or echoed. Every webhook field is
  type-checked and length-bounded. Ids that could split a store key are refused.
- No dependencies, so there is no supply chain to compromise beyond Node itself.
- Each of the above has a test, and `npm run mutate` deletes each guard in turn to prove the test bites.

## What it does not guarantee

- It trusts Vercel's environment variables and Upstash's REST endpoint. Use **Sensitive** variables, and
  rotate `MIDICHAT_ADMIN_SECRET` and the Instagram token if either leaks.
- The Instagram token is long-lived (~60 days) and powerful (it can send DMs as your account). Treat it
  like a password.
- Deployment Protection on Vercel must leave the production domain public (Meta cannot sign in), so the
  signature checks are the only thing between the internet and your functions. That is by design, and it
  is why they fail closed.
