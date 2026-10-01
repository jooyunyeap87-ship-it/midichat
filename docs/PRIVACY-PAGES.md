# The policy pages

Meta will not let an app go Live without a **Privacy Policy URL**, and asks for a **Data Deletion URL** and a
**Terms URL** too. MidiChat ships all three as templates that already describe exactly what the funnel
collects, so you only have to fill in who you are.

| Page | File | Purpose |
|---|---|---|
| `/` | `index.html` | A one-paragraph home page so the domain is not blank |
| `/privacy` | `privacy/index.html` | What is collected, why, for how long, who processes it, how to stop |
| `/data-deletion` | `data-deletion/index.html` | How a reader gets everything deleted (Meta requires this to be a page or a callback) |
| `/terms` | `terms/index.html` | Minimal terms for the automated conversation |

## Fill in the placeholders

Search and replace these in all four files:

| Placeholder | Put |
|---|---|
| `{{BRAND}}` | Your brand or company name, e.g. `Acme Records` |
| `{{HANDLE}}` | Your Instagram username without the `@`, e.g. `acmerecords` |
| `{{DOMAIN}}` | The deployment's host, e.g. `midichat-acme.vercel.app` |
| `{{CONTACT_EMAIL}}` | An address a person reads. Deletion requests arrive here |
| `{{DATE}}` | Today, e.g. `1 October 2026` |

Then:

```bash
npm run check:pages      # "pages: no placeholders left"
```

The pages say nothing that the code does not do. If you change the code (keep more, keep it longer, add a
mailing list), change the pages first and bump the date.

## Honouring a deletion request

When someone emails the address on `/data-deletion`, find their Instagram-scoped id and run

```bash
midichat erase --igsid 9900000000000001
```

It removes the user record, every conversation, link and click of theirs, and their rate counters for the last three days.

To find the Instagram-scoped id from a username, list the account's conversations with the messaging token
(the person has messaged you, or the funnel would hold nothing about them):

```bash
curl -s "https://graph.instagram.com/v26.0/me/conversations?platform=instagram&fields=participants&access_token=$IG_MESSAGING_TOKEN"
```

and match the username in `participants`; the other participant's `id` is the IG-scoped id. MidiChat never
logs Instagram user ids, by design, so this lookup is the way. Records also expire by themselves after 90 days, which keeps
deletion requests rare.
