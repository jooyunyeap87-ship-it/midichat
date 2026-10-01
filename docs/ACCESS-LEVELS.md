# Meta access levels: what works without App Review, and what does not

Read this before you plan anything beyond your own account. It is the part of the Instagram API that
confuses people most, and Meta's own documentation contradicts itself on it.

## The short version

| You want to | Access level | App Review | Works with MidiChat today |
|---|---|---|---|
| Run comment-to-DM on **an Instagram professional account you own** (or manage, with a role on the app) | **Standard Access** | **Not needed** | Yes. This is what MidiChat is built for |
| Run it for **other people's accounts** (a product, an agency, a SaaS) | **Advanced Access** | **Required**, and the app must become a **Tech Provider** | Not yet. The code is single-tenant; see below |

**Commenters and readers need no role on your app.** Anyone on Instagram can comment the keyword and get the
DM. Only the account that *sends* the replies has to be yours.

## What "Standard Access" covers, as observed

Meta's Instagram Platform overview says: *if your app only serves your Instagram professional account or an
account you manage, Standard Access is all your app needs.* MidiChat was built against that sentence, and it
holds up in practice:

- The `comments` webhook arrives for your own account's posts.
- Private replies to comments, DMs with buttons, and the User Profile API's `is_user_follow_business` field
  all work for your own account.
- A comment from an account with **no role on the app** (an ordinary reader) went through the whole flow
  on a Live app with Standard Access: comment → private reply → tap → follow check → link.

One caveat worth knowing: Meta's *Set up Instagram Webhooks* page says Advanced Access is required for
`comments` notifications. In practice they arrive at Standard Access for the app owner's own account, and
that is the behaviour MidiChat relies on. If Meta ever enforces that sentence, the fallback is a comment
poller (read your own posts' comments with the access you have) or App Review. Keep that in mind; it is
Meta's call, not yours.

## Going multi-tenant: what it would take

If you want MidiChat to serve accounts you do not own, two things change.

### 1. Meta's side: App Review, and the Tech Provider switch

- Advanced Access for `instagram_business_manage_comments` and `instagram_business_manage_messages` (plus
  `instagram_business_basic`, which they depend on) requires **App Review**: a screencast showing each
  permission in use, test instructions a reviewer can follow, and a privacy policy that names the data.
- **Business Verification** is listed by Meta as required for production access on this path.
- In the App Dashboard, entering App Review for these permissions prompts you to make the app a
  **Tech Provider**. That is a **one-way switch**: it brings access verification and stricter data-handling
  obligations, meant for apps that serve other businesses. Do not click it to "see what happens".

Until Meta approves that step, the app can only serve accounts that have a role on it. That is the caveat
this project carries on purpose: single-tenant works today; multi-tenant is possible **only after Meta's
approval**, and you should expect the review to take time.

### 2. MidiChat's side: the code is single-tenant

The server holds one account's token and one account id in environment variables. A multi-tenant version
would need, at least:

- an OAuth flow (Instagram Login) so each business authorises the app and the app stores a token per account;
- per-account configuration (keywords, gate, wording) keyed by account id instead of env vars;
- per-account rate limits and reporting;
- token refresh per account (long-lived Instagram tokens expire after about 60 days);
- data-deletion callbacks per account.

None of that is in v1. If you build it, keep the guards (`tests/mutate.mjs`) and add per-account versions
of each.

## Related gotchas on the Instagram-Login path

- **Two app secrets.** An app using Instagram Login has the Meta app's secret *and* the Instagram
  product's own app secret. Webhooks are signed with the **Instagram product's** secret (`IG_APP_SECRET`).
  `META_APP_SECRET` is accepted as a second candidate so you can configure both while you find out.
- **`user_id` versus `id`.** `GET /me` returns two ids. `IG_ACCOUNT_ID` must be the **`user_id`** (the
  Instagram professional account's id), not `id` (an app-scoped id). With the wrong one every event is
  ignored as `other_account`.
- **Subscribe the account, not only the app.** The app's webhook fields are one setting; the account must
  also be subscribed: `POST /me/subscribed_apps?subscribed_fields=comments,messages,messaging_postbacks`.
- **One private reply per comment, within 7 days.** MidiChat claims each comment atomically before sending.
- **The 24-hour messaging window.** Every DM MidiChat sends is the answer to a tap or a message, which is
  itself a new message that reopens the window. It never starts a conversation.
- **The follow check needs "user consent".** The User Profile API only answers for someone who has messaged
  the account. A comment alone is not enough, so the check happens on the tap.
- **Quick-reply chips on a private reply render but cannot be tapped.** Buttons inside the bubble work.
  That is why `MIDICHAT_FIRST_MESSAGE` defaults to `button`.
- **Follow-gating is a policy judgement.** Meta's Developer Policies forbid programs that trade in
  followers and count "failing to deliver promised experiences" as spam. MidiChat keeps the gate honest:
  say *follow and comment* in the caption so nobody is surprised in the DM, and `MIDICHAT_GATE=soft` is
  one environment change away if you would rather ask than withhold.
