// Failure reporting: ONE deduplicated line per failure kind per hour, posted to an optional webhook
// (MIDICHAT_REPORT_WEBHOOK_URL: a Slack incoming webhook or a Discord webhook both work) and always written
// to the function log. Reports carry ids and Meta error codes only: never comment text, usernames or
// anything token-shaped. A reporter must never throw into the funnel.

import { keys, TTL } from './store.mjs';
import { scrub } from './ig.mjs';

function escapeMrkdwn(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export const FAILURES_KEPT = 50;

export function createReporter({ webhookUrl, store, fetchImpl = fetch, log = console }) {
  const recent = new Map(); // per-instance fallback for when the store itself is what failed

  async function post(line) {
    if (!webhookUrl) return false;
    try {
      const res = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: line, // Slack
          content: line, // Discord
          blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: line, verbatim: true }] }],
        }),
        signal: AbortSignal.timeout(4000),
      });
      return !!res?.ok;
    } catch {
      return false; // the log line is the record
    }
  }

  return {
    /**
     * @param {string} kind stable slug, e.g. 'private_reply_failed'
     * @param {Record<string, string|number|null|undefined>} [detail]
     */
    async failure(kind, detail = {}) {
      try {
        const safe = Object.entries(detail)
          .filter(([, v]) => v !== null && v !== undefined && v !== '')
          .map(([k, v]) => [k, scrub(v)]);
        const parts = safe.map(([k, v]) => `${k}=${escapeMrkdwn(v)}`);
        const line = `:warning: *midichat* · \`${escapeMrkdwn(kind)}\`${parts.length ? ' · ' + parts.join(' · ') : ''}`;
        log.error(JSON.stringify({ midichat_failure: kind, ...Object.fromEntries(safe) }));
        let first = true;
        try {
          first = await store.setNX(keys.reported(kind), { at: Date.now() }, TTL.report);
        } catch {
          // the store is down: dedupe in memory instead, so the outage is reported but not once per event
          first = !(Date.now() - (recent.get(kind) || 0) < TTL.report * 1000);
        }
        if (first) recent.set(kind, Date.now());
        if (!first) return;
        try { // kept in the store so `midichat status` shows it: with no webhook, this is the record
          const n = await store.push(keys.failures, { at: Date.now(), kind, line });
          if (n > FAILURES_KEPT) await store.trim(keys.failures, FAILURES_KEPT);
        } catch { /* the store is down: the log line is the record */ }
        if (webhookUrl && !(await post(line))) await store.del(keys.reported(kind)).catch(() => {}); // not said: say it next time
      } catch {
        /* reporting is best effort */
      }
    },
    /** A one-off notice (not deduplicated): "the next-post automation is now on <post>". */
    async notice(text) {
      try {
        const line = `:white_check_mark: *midichat* · ${escapeMrkdwn(text)}`;
        log.log(JSON.stringify({ midichat_notice: scrub(text) }));
        await post(line);
      } catch {
        /* best effort */
      }
    },
  };
}
