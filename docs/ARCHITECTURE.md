# Architecture

Eleven files under `api/_lib/`, no dependencies, everything runnable offline. The split is by *what can
fail*: pure functions, the state machine with every effect injected, and the four files that touch the
network.

```
api/
  webhook.mjs            GET: Meta's handshake · POST: signed events        → _lib/http.mjs
  r.mjs                  GET /r/<id>: count the click, 302 to the link
  admin/automations.mjs  signed: media/preview/set/on/off/next_*/report/status/tick (the CLI)
  admin/posts.mjs        signed: a publishing pipeline registers media → link
  admin/erase.mjs        signed: data-deletion request for one user
  cron/health.mjs        daily: token alive? next-post automation waiting?
  _lib/
    signature.mjs        Meta HMAC + admin HMAC + constant-time compares     pure
    keyword.mjs          comment / DM text matching                          pure
    parse.mjs            webhook body → typed, bounded events                pure
    copy.mjs             every word the funnel says                          pure
    funnel.mjs           the state machine                                   effects injected
    automations.mjs      per-post config, next-post binding, counters        effects injected
    http.mjs             Request → Response, builds deps from env            I/O
    ig.mjs store.mjs report.mjs config.mjs                                   the only network / env
bin/midichat.mjs         the operator CLI (signs admin calls)
tests/                   158 tests, no network; mutate.mjs deletes each guard and demands a failure
```

## The flow

```
comment "LINK"  ─►  private reply with a button: "Send me the link"      (the ONE message Meta allows per comment)
tap             ─►  User Profile API: is_user_follow_business ?
      false     ─►  "Almost there! Follow first" + "I followed!" button    (counted; we stop talking after 5)
      error     ─►  "Couldn't check just now" + the button again           (never treated as a yes) + report
      true      ─►  "Here it is." [Open it → /r/<id>]
/r/<id>         ─►  log a timestamp, 302 to the link
```

Every message is the answer to something the reader just did. The funnel never starts a conversation,
never reminds, never nudges on a schedule. That is both Meta's 24-hour rule and the reason readers do not
block the account.

## State

One conversation per (person, post), key `conv:<igsid>:<media_id>`.

| State | Meaning | Leaves when |
|---|---|---|
| (none) | never asked about this post | keyword comment on a post with an automation |
| `AWAITING_FOLLOW` | prompt sent (`opener_sent`), or being sent | follow check returns a literal `true` |
| `LINK_SENT` | link delivered | never; re-sends are rate limited (24 h) |

Per person, key `user:<igsid>`: username, `has_messaged` (Meta's "user consent" for the profile lookup),
`opted_out`, and up to 10 posts awaiting a typed FOLLOWED.

### Keys and lifetimes (Upstash Redis, everything JSON)

| Key | Holds | Lives |
|---|---|---|
| `post:<media_id>` | the automation: `article_url`, `keywords[]`, `emojis[]`, `trigger`, `gate`, `copy`, `label`, `active`, `source` | until removed |
| `reply:<comment_id>` | claim marker: this comment has been answered | 8 days |
| `evt:<hash(mid)>` | claim marker: this DM event has been handled | 3 days (Meta retries for 36 h) |
| `user:<igsid>`, `conv:<igsid>:<media_id>` | see above | 90 days since last interaction |
| `uconvs:<igsid>` | index: every post this person asked about (erasure walks it; its TTL is refreshed on every push so it outlives the records) | 1 year since last conversation |
| `link:<id>`, `clicks:<id>`, `clickn:<id>` | the redirect target; a list of `{at}` (first 500); a counter | 1 year |
| `rate:<igsid>:<day>`, `rate:global:<day>`, `chk:<igsid>:<day>`, `tries:<kind>:<event>`, `lock:<igsid>` | budgets, attempt counts, the per-person lock | 2 days / 2 days / 2 days / 3 days / 25 s |
| `automation:next`, `automation:last_bound`, `lock:bind-next`, `bind:tried:<media>`, `bind:old:<media>` | the next-post automation and its binder | until used / 1 y / 30 s / 30 s / 1 day |
| `stat:<media_id>:<kind>`, `posts` | per-post counters; the index of posts with an automation | 1 year / until trimmed (1000) |
| `reported:<kind>` | report dedupe | 1 hour |
| `failures` | the last 50 failure lines, shown by `midichat status` | until trimmed |

Not stored, deliberately: comment text, DM text, display names, profile pictures, follower counts, IP addresses,
user agents. Logs carry outcome counts; failure lines add Meta error codes and comment or media ids, never user ids, usernames or text.

## Guards

The things that must never regress, each with a test, and each deleted in turn by `tests/mutate.mjs` to
prove the test bites (`npm run mutate`, 98 mutants):

- **Signature.** An unsigned or wrongly signed webhook is rejected before it is parsed, logged or stored.
  Admin calls are HMAC-SHA256 over `"<timestamp>.<body>"`, replay-bound to five minutes. Both fail closed
  when no secret is configured.
- **One reply per comment.** The claim is atomic (`SET NX`) and taken *before* anything is sent, so Meta's
  redeliveries and two racing deliveries cannot double-reply.
- **The follow gate.** The only place that decides whether someone may have the link asks Instagram and
  takes only a literal `true`. A failed check is not a pass. Soft and off modes are explicit choices.
- **Kill switch and allowlist** on both the comment and the DM path.
- **Strangers.** A DM from someone who never commented a keyword gets nothing and leaves no record.
- **STOP** is recorded before it is acknowledged, so it holds even if the confirmation cannot be sent.
- **Budgets.** 5 prompts per person per day, 400 per day account-wide, 30 follow checks per person per day,
  5 nudges per conversation (we keep checking, we stop talking), 3 send attempts per event (redelivery runs
  36 hours; uncapped it would be a DM storm), 500 click timestamps per link.
- **Failure handling.** A store blip after a claim releases the claim so the redelivery can try again; a
  permanent Instagram error is reported once and not retried; a nudge that could not be sent does not use
  up the nudge budget.
- **Concurrency.** One handler at a time per person (a comment and a tap arriving together cannot clobber
  each other); one next-post binder at a time.
- **Links.** The raw destination never goes out; clicks pass through `/r/`, which redirects only to what
  the store holds (no open redirect) and does not count link-preview bots.
- **Input.** Every webhook field is type-checked and length-bounded; ids that could split a store key are
  refused; nothing a commenter writes ever appears in a message we send.
- **Automations.** Preview writes nothing; a new automation needs a link; updates merge rather than
  overwrite; the operator's settings win over a publishing pipeline's; the next-post automation binds only a
  post published after it was armed, the earliest such post, once, under a lock; lookups are throttled to one
  per post per 30 s; redeliveries while waiting are capped.
- **The CLI.** Nothing goes live without `--yes` (and `--yes=false` is refused, not read as yes); with `--yes`
  only the previewed media id is accepted; `on` previews first; shortcodes match exactly; an insecure URL or a
  short secret is "not configured"; an explicit `--env` file is the only source; a signed request never follows
  a redirect.
- **Configuration.** The base URL must be `https://` or nothing is sent; a post's own keywords replace the
  account's; failures are kept for `status` even with no webhook, and a webhook post that fails releases the
  hourly dedupe.

## Admin signing scheme

For anyone calling the admin endpoints without the CLI:

```
timestamp  = current time in ms, as a string
signature  = "sha256=" + hex(HMAC_SHA256(MIDICHAT_ADMIN_SECRET, timestamp + "." + raw_body_bytes))
headers    = X-MidiChat-Timestamp: <timestamp>, X-MidiChat-Signature: <signature>, Content-Type: application/json
```

The server rejects a timestamp more than five minutes from its own clock. Test vector: secret
`shared-vector-secret-0123456789`, timestamp `1790000000000`, body
`{"media_id":"18000000000000001","article_url":"https://example.com/a"}` →
`sha256=d51341e6247954c9898884dc91e61c50d0ef3c0c7bcbbcc68b60187cb09befd1`.

## Why these choices

- **No dependencies.** The functions are small enough that `node:crypto` and `fetch` cover everything, and
  a dependency is a thing that can break, leak or be typosquatted. `npm audit` has nothing to audit.
- **Upstash over a database.** The funnel needs one atomic primitive (`SET NX`) and TTLs. Redis over REST
  gives both from a serverless function with no connection pool.
- **Effects injected.** `funnel.mjs` takes `{ store, ig, report, config, now, newId }`. The whole suite runs
  in under a second with no socket, and a test that reaches the real `fetch` fails.
- **Mutation testing.** The first version of this code passed every test and still had defects; two of the
  guards had been deleted by a refactor without a test noticing. Every guard now has a mutant that must die.
