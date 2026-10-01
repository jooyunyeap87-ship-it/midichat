# Setting up the Meta app

Everything MidiChat needs from Meta, in the order you will meet it. Budget 30 to 45 minutes the first time.
Names in the dashboard move around; the *concepts* below do not.

Before you start you need:

- an **Instagram professional account** (Business or Creator). A personal account cannot receive webhooks.
  Instagram → Settings → Account type → switch to professional.
- a **Meta developer account** at https://developers.facebook.com.
- the deployment URL from [DEPLOY.md](DEPLOY.md). You can do the deploy first with the funnel switched off
  (`MIDICHAT_ENABLED` unset) and come back here; nothing is sent until you flip it on.

## 1. Create the app

1. https://developers.facebook.com/apps → **Create App**.
2. Use case: pick the option that gives you **Instagram** (the dashboard has called this "Other" / "Business"
   / "Set up Instagram API with Instagram login" in different years; you want the product named
   **Instagram** with **Instagram Login**, not the Facebook-Login variant).
3. Give it a name readers will not see (they see your Instagram account, not the app).

## 2. Add your Instagram account to the app

App Dashboard → **Instagram** → **API setup with Instagram login**:

1. **Add account**: sign in with the professional account. This is the account that will send the replies.
2. **Generate access token** for that account. Choose the scopes that include **comments**, **messages**
   and **basic** (`instagram_business_basic`, `instagram_business_manage_comments`,
   `instagram_business_manage_messages`). Copy the token: it is `IG_MESSAGING_TOKEN`.
   - You want a **long-lived token (about 60 days)**. If the token you copied stops working within hours, it
     was a short-lived one: exchange it (`GET /access_token?grant_type=ig_exchange_token&client_secret=…&access_token=…`
     on `graph.instagram.com`) and later refresh it (`GET /refresh_access_token?grant_type=ig_refresh_token&access_token=…`).
     Put a reminder in your calendar, or refresh it from a script you already run; MidiChat's daily cron tells you
     (via `MIDICHAT_REPORT_WEBHOOK_URL`) when it dies.
3. On the same page, find the Instagram product's **app secret** (sometimes labelled *Instagram app secret*,
   distinct from the Meta app's secret under App settings → Basic). Copy it: it is `IG_APP_SECRET`.
   If you are not sure which one you copied, set the other as `META_APP_SECRET` too; MidiChat accepts either.

## 3. Find your account id

With the token from step 2:

```bash
curl -s "https://graph.instagram.com/v26.0/me?fields=user_id,username&access_token=$IG_MESSAGING_TOKEN"
# {"user_id":"17841400000000000","username":"yourbrand","id":"27980000000000000"}
```

`IG_ACCOUNT_ID` is **`user_id`**, not `id`. `IG_USERNAME` is `username`. (`id` is an app-scoped id; with
it, every comment is ignored as `other_account`.)

## 4. Point the webhook at your deployment

Still on **API setup with Instagram login**, section **Configure webhooks**:

1. Callback URL: `https://<your-deployment>/api/webhook`
2. Verify token: the value you set as `IG_WEBHOOK_VERIFY_TOKEN` (any long random string).
3. Click **Verify and save**. Meta calls `GET /api/webhook` with a challenge; MidiChat echoes it only for
   the right token. A green check means the deployment is reachable and the token matches.
4. Subscribe to the fields **`comments`**, **`messages`** and **`messaging_postbacks`**. Meta may turn on
   others by default (`live_comments`, `message_reactions`, …); MidiChat ignores them, and you may switch
   them off.

Then subscribe the **account** itself (the app's field list is not enough on its own):

```bash
curl -s -X POST "https://graph.instagram.com/v26.0/me/subscribed_apps?subscribed_fields=comments,messages,messaging_postbacks&access_token=$IG_MESSAGING_TOKEN"
# {"success":true}
```

## 5. Make the app Live

App Dashboard → the **App Mode** switch at the top → **Live**. Webhooks are only delivered to Live apps.
Going Live requires a **Privacy Policy URL** (and the dashboard also asks for a Terms URL and a
Data Deletion URL): use `https://<your-deployment>/privacy`, `/terms` and `/data-deletion` after filling in
the templates ([PRIVACY-PAGES.md](PRIVACY-PAGES.md)).

Business Verification (App settings → Basic → Verification) is listed by Meta as required for production
access on this path. If the dashboard asks for it, do it; it is a one-time document upload.

## 6. Test the handshake with Meta's own button

On the webhooks section, each field has a **Test** button that sends a signed sample event to your
callback. After a test on `messages`, your Vercel function log should show a line like
`{"midichat_webhook":{"ignored:disabled":1}}` (any `ignored:` line means the signature verified). A `401` instead means the wrong app secret is signing:
swap `IG_APP_SECRET` for the other one (step 2.3).

## 7. First real test, fenced

1. Set `MIDICHAT_ALLOWLIST` to a test account's username (a second Instagram account you control; it needs no
   role on the app, and it cannot be the account that sends the replies), and `MIDICHAT_ENABLED=true`. Redeploy.
   Now only that account is ever answered. (If you do add it as an Instagram tester in App roles, accept the
   invite from a desktop browser at `instagram.com/accounts/manage_access/`; the phone app does not show it.)
2. Set up an automation on one post ([OPERATE.md](OPERATE.md)):
   `midichat set --post latest --link https://example.com/your-page`, read the preview, then run it again with
   `--yes` and the media id it showed.
3. From the test account, **without following**, comment the keyword. Expect a DM with a button within
   seconds. Tap it: expect "Almost there, follow first". Follow, tap again: expect the link. Open it: the
   report (`midichat report`) shows one click.
4. Reply STOP from the test account; comment again; expect silence. Reply START to undo.
5. Clear `MIDICHAT_ALLOWLIST` and redeploy. You are live for everyone.

Something not arriving? [DEPLOY.md](DEPLOY.md) has a troubleshooting table.

## If you are moving from ManyChat or another DM tool

Disconnect it from the Instagram account first (Meta Business Suite → Inbox settings / connected tools, and the
account's *Apps and websites*). Instagram hands each conversation to one app; while the old tool still owns the
thread, button taps meant for MidiChat fail with "not the thread owner".

## Two silent stoppers

- **The account must be public.** A private professional account receives no comment webhooks.
- **Instagram's Hidden Words filter** removes comments before the API sees them. A reader whose keyword comment is filtered gets nothing; check the filter settings if a known commenter reports silence.

## What you should **not** do

- **Do not click "Become a Tech Provider"** or submit App Review unless you intend to serve other people's
  accounts. Your own account needs neither; the Tech Provider switch is one-way. [ACCESS-LEVELS.md](ACCESS-LEVELS.md).
- Do not paste any token or secret into a file in the repository. They live in Vercel's environment
  variables (marked Sensitive) and nowhere else.
