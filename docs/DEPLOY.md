# Deploying MidiChat

MidiChat is a set of Vercel functions, a few static pages and one Redis database. No build step, no
dependencies. If you have deployed anything to Vercel before, this takes ten minutes.

## 1. Fork or clone, then deploy to Vercel

Fork this repository on GitHub, then in Vercel: **Add New → Project → Import** the fork. Framework preset:
**Other**. Root directory: the repository root. Deploy. (Until step 2 every API route answers `503 not configured`;
that is expected.)

Prefer the CLI? `npm i -g vercel && vercel --prod` from the repository root does the same.

## 2. Add the database

Vercel project → **Storage** → **Create Database** → **Upstash Redis** (via the Vercel Marketplace; the free
tier is far more than a single account needs: a conversation costs about ten commands). Connect it to the
project. Vercel injects `KV_REST_API_URL` and `KV_REST_API_TOKEN` for you; MidiChat also reads the
`UPSTASH_REDIS_REST_*` names if that is what your integration provides.

## 3. Set the environment variables

Vercel project → **Settings → Environment Variables**. Mark everything in the *Secret* column as
**Sensitive**. [`.env.example`](../.env.example) is the same list with comments.

| Name | Secret | What |
|---|---|---|
| `IG_USERNAME` | | Your account's username without the `@`. The messages say "Follow @yourbrand first" |
| `IG_ACCOUNT_ID` | | The **`user_id`** from `GET /me` ([SETUP-META.md](SETUP-META.md) step 3), not `id` |
| `IG_MESSAGING_TOKEN` | yes | The Instagram user access token with the comments + messages scopes |
| `IG_APP_SECRET` | yes | The Instagram product's app secret; it signs the webhooks |
| `META_APP_SECRET` | yes | Optional. The Meta app's own secret, if you are unsure which one signs |
| `IG_WEBHOOK_VERIFY_TOKEN` | yes | Any long random string; typed once more in the Meta dashboard |
| `MIDICHAT_ENABLED` | | **Must be exactly `true` or nothing is ever sent.** Leave unset until the handshake works |
| `MIDICHAT_KEYWORDS` | | Account-wide keywords, comma-separated: words and/or emoji, e.g. `LINK` or `LINK,🔥`. A post can override them. No default: with none here and none on the post, nothing triggers |
| `MIDICHAT_GATE` | | `hard` (default): the link only after a verified follow · `soft`: asks, delivers anyway · `off`: no check |
| `MIDICHAT_ALLOWLIST` | | While testing: comma-separated usernames or IG-scoped ids that are the only ones answered. Empty = everyone |
| `MIDICHAT_FIRST_MESSAGE` | | `button` (default, tested live) · `text` · `quick_reply` (not recommended: a chip on a private reply renders but cannot be tapped) |
| `MIDICHAT_RICH_DM` | | Buttons in the follow-up DMs. Default on; `false` sends plain text |
| `MIDICHAT_DAILY_GLOBAL_LIMIT` | | Prompts per day across everyone. Default 400 |
| `MIDICHAT_BASE_URL` | | Optional on Vercel (the production URL is used). Set it if you serve from a custom domain or another host. Must be an `https://` URL: with anything else nothing is sent, and `midichat status` says so |
| `MIDICHAT_ADMIN_SECRET` | yes | 32+ random characters (the server refuses fewer than 16). The same value goes in the CLI's environment ([OPERATE.md](OPERATE.md)) |
| `CRON_SECRET` | yes | Vercel sends it to the daily cron route |
| `MIDICHAT_REPORT_WEBHOOK_URL` | yes | Optional. A Slack incoming webhook or a Discord webhook URL for failure lines (one per kind per hour) and notices. Without it, the last 50 failure lines are still kept and shown by `midichat status` |

Generate secrets with `openssl rand -hex 32`.

After changing variables, **redeploy** (Deployments → ⋯ → Redeploy); functions read them at start.

## 4. Fill in the policy pages and redeploy

`index.html`, `privacy/`, `data-deletion/` and `terms/` carry `{{PLACEHOLDERS}}`. Meta requires the privacy
and data-deletion pages before the app can go Live. [PRIVACY-PAGES.md](PRIVACY-PAGES.md) says what to put
where; `npm run check:pages` tells you when nothing is left.

## 5. Connect Meta

Now [SETUP-META.md](SETUP-META.md). Come back here if something does not arrive.

## The daily cron

`vercel.json` schedules `GET /api/cron/health` once a day. It checks that the messaging token is alive,
whether or not the funnel is switched on (and tells your report webhook if not) and attaches a waiting "next post" automation if a post has
appeared. A daily schedule runs on every Vercel plan. The first comment on a new post attaches a waiting
automation on its own, so a more frequent schedule is a nicety, not a requirement; on a plan that allows it,
`*/5 * * * *` makes `midichat status` reflect a new post within minutes.

## Running it somewhere other than Vercel

The functions are standard **Web `Request` → `Response`** handlers exported as `GET`/`POST` from files under
`api/`, with all logic in `api/_lib/`. Any runtime that can call those (Cloudflare Workers, Deno Deploy, a
Node server with a small adapter) can host MidiChat; set `MIDICHAT_BASE_URL`, provide the two store
variables (any Upstash-compatible REST endpoint) and route `/r/:id` to `api/r.mjs`. Only Vercel has been run
in production.

## Troubleshooting

| Symptom | Likely cause | Check |
|---|---|---|
| Every route answers `503 not configured` | The store variables are missing | Storage tab: is the database connected to this project? Redeploy after connecting |
| Meta's **Verify and save** fails | Wrong verify token, or the deployment is behind Vercel Authentication | `IG_WEBHOOK_VERIFY_TOKEN` matches what you typed; Settings → Deployment Protection must leave the production domain public |
| Meta's **Test** button → `401` in the function log | The other app secret signs the webhooks | Swap `IG_APP_SECRET` for the Meta app's secret (or set both) |
| Comments arrive but every one is `ignored:other_account` | `IG_ACCOUNT_ID` is the app-scoped `id` | Use `user_id` from `GET /me` |
| Comments arrive, `ignored:disabled` | The kill switch | `MIDICHAT_ENABLED` must be exactly `true` |
| Comments arrive, `ignored:no_post` | No automation on that post, or it is paused | `midichat status`; set one up, or `midichat on` |
| Comments arrive, `ignored:no_keyword` | The comment did not contain a configured keyword | `MIDICHAT_KEYWORDS`, or the post's own keywords |
| Comments arrive, `ignored:not_allowlisted` | The test fence | Clear `MIDICHAT_ALLOWLIST` when you go live |
| Nothing arrives at all | The account is not subscribed, or the app is not Live | `POST /me/subscribed_apps…` (SETUP-META.md step 4); App Mode = Live |
| A DM goes out as plain text instead of a button, and the report says `private_reply_rich_rejected` | Meta refused the button for that message | It fell back to text on its own; nothing to do unless it keeps happening |
| `messaging_token_unhealthy` in your report channel | The ~60-day token expired | Generate a new one (SETUP-META.md step 2) and redeploy |

The function log (Vercel → Deployments → Functions) carries one JSON line per webhook delivery with outcome
*counts* only: `{"midichat_webhook":{"sent":1}}`. Failure lines add Meta error codes and comment or media ids;
user ids, usernames and text are never logged.
