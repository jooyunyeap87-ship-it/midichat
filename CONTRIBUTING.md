# Contributing

Thanks for looking. MidiChat sends messages as someone's Instagram account, so the bar is "nothing that
touches sending gets in without a test and a mutant".

## Ground rules

- **No dependencies.** `node:crypto` and `fetch` have been enough so far. If you need a package, open an
  issue first and explain what it buys that fifty lines would not.
- **Every guard has a mutant.** If you add or change a safety check (a signature, a claim, a budget, a
  fence), add an entry to `tests/mutate.mjs` that deletes it, and a test that fails when it is gone. A
  guard without a mutant is not accepted: green tests alone have passed with the guard deleted before.
- **Tests never touch the network.** `tests/helpers.mjs` replaces `fetch` with a function that throws.
  Keep it that way; inject what you need through `deps`.
- **Nothing a reader writes is ever echoed.** Comment and DM text is compared, not interpolated. Keep that
  property; there is a test for it.
- **No personal data in logs or reports.** Outcome counts, Meta error codes and comment or media ids only; never user ids, usernames or text.
- **Secrets are read in `api/_lib/config.mjs` and nowhere else.** A test enforces it.

## Running the suite

```bash
npm test             # 149 tests, no network, about a second
npm run mutate       # 86 mutants on a throwaway copy, a few minutes
npm run check:pages  # placeholders in the policy pages
```

## Changing the wording

`api/_lib/copy.mjs` holds every word MidiChat says. Meta's limits are enforced by a test (buttons 20
characters, button-template text 640, message text 1000).

## What a good pull request looks like

- One change, with the test and the mutant that prove it.
- A line in `CHANGELOG.md`.
- If it touches the docs' claims about Meta's API (access levels, limits, which secret signs), say what you
  observed and where: a dashboard screen, a function log, a Meta doc page with its "updated" date. Those
  claims are the part of this project most likely to rot.

## Reporting a security problem

See [SECURITY.md](SECURITY.md). Please do not open a public issue for anything that could let someone send
messages from an account they do not own.
