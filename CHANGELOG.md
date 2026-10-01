# Changelog

## 0.1.0 (2026-10-01)

First public release, extracted from the comment-to-DM funnel that has run for `@outsourcedaily` in
production since 2026-09-21.

- Comment → private reply with a button → follow check with Instagram's User Profile API → tracked link.
- Per-post automations: a specific post, the next post published, all-comments campaigns, per-post keyword,
  gate and wording; reports per post.
- Operator CLI (`bin/midichat.mjs`): preview-then-`--yes`, HMAC-signed, JSON out. Skills for Hermes and
  Claude Code.
- Guards: signature checks that fail closed, one reply per comment, kill switch, allowlist, STOP recorded
  before acknowledged, per-person and account-wide budgets, bounded retries, per-person lock, no open
  redirect, no reader text ever echoed.
- 148 offline tests and an 83-mutant suite.
- Policy page templates (privacy, data deletion, terms) and a daily health cron.

Not included (on purpose, for v1): the mailing-list capture, Google Sheets export and the operator's
Mac-side pump that the original deployment uses; multi-tenant support.
