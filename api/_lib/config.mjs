// Environment -> config. Secrets are read here and nowhere else, and are never logged or returned.
// Every name below is an environment variable on the deployment (docs/DEPLOY.md lists them all).

import { splitKeywords } from './keyword.mjs';

const HOUR = 3600 * 1000;

function list(v) {
  return String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
}

export function loadConfig(env = process.env) {
  const gate = ['hard', 'soft', 'off'].includes(env.MIDICHAT_GATE) ? env.MIDICHAT_GATE : 'hard';
  // 'button' is what works on Instagram today: a button inside the bubble, tested live. A quick-reply chip on
  // a private reply renders but cannot be tapped; 'text' is the fallback the sender uses on a definite rejection.
  const firstMessage = ['button', 'quick_reply', 'text'].includes(env.MIDICHAT_FIRST_MESSAGE)
    ? env.MIDICHAT_FIRST_MESSAGE
    : 'button';
  const username = String(env.IG_USERNAME || '').trim().replace(/^@/, '').toLowerCase();
  const { words, emojis } = splitKeywords(list(env.MIDICHAT_KEYWORDS));
  // On Vercel the production URL is known without configuration.
  const baseUrl = (env.MIDICHAT_BASE_URL || (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : ''))
    .replace(/\/+$/, '');
  const baseUrlOk = /^https:\/\/[^/\s]+(?:\/[^\s]*)?$/.test(baseUrl);
  return {
    // SAFE BY DEFAULT: nothing is ever sent unless this is exactly "true", and never with a link that cannot be opened.
    enabled: env.MIDICHAT_ENABLED === 'true' && baseUrlOk,
    wantsEnabled: env.MIDICHAT_ENABLED === 'true',
    baseUrlOk,
    // While testing: only these IG-scoped ids / usernames are ever answered. Empty = everyone.
    allowlist: new Set(list(env.MIDICHAT_ALLOWLIST).map((s) => s.toLowerCase().replace(/^@/, ''))),
    gate,
    firstMessage,
    richDm: env.MIDICHAT_RICH_DM !== 'false', // buttons in ordinary DMs (documented by Meta, so on)
    accountId: env.IG_ACCOUNT_ID || '',
    ownUsername: username,
    handle: username ? `@${username}` : 'us', // what the messages call the account ("Follow @you first")
    // Account-wide keywords. A post can carry its own; with neither, nothing triggers (there is no default word).
    words,
    emojis,
    baseUrl,
    fallbackUrl: username ? `https://www.instagram.com/${username}/` : 'https://www.instagram.com/',
    openerCooldownMs: 24 * HOUR,
    resendCooldownMs: 24 * HOUR,
    dailyOpenerLimit: 5, // prompts per person per day
    dailyGlobalLimit: Number(env.MIDICHAT_DAILY_GLOBAL_LIMIT) > 0 ? Number(env.MIDICHAT_DAILY_GLOBAL_LIMIT) : 400, // prompts per day, everyone
    dailyCheckLimit: 30, // follow checks per person per day
    maxClicksLogged: 500, // timestamps kept per link; the counter keeps counting
    maxNudges: 5,
    maxSendAttempts: 3,
    secrets: {
      metaAppSecrets: [env.IG_APP_SECRET, env.META_APP_SECRET],
      verifyToken: env.IG_WEBHOOK_VERIFY_TOKEN || '',
      igToken: env.IG_MESSAGING_TOKEN || '',
      adminSecret: env.MIDICHAT_ADMIN_SECRET || '',
      reportWebhookUrl: env.MIDICHAT_REPORT_WEBHOOK_URL || '',
      storeUrl: env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || '',
      storeToken: env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || '',
      cronSecret: env.CRON_SECRET || '',
    },
  };
}
