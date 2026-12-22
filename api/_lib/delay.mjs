// Delayed follow-up message. Hobby-plan crons only run daily, so the delay is done by Upstash QStash:
// it calls /api/followup once, 20 minutes after the final message went out. Without QSTASH_TOKEN
// nothing is scheduled and the funnel behaves exactly as before.
export async function scheduleFollowUp(igsid, env = process.env) {
  const token = env.QSTASH_TOKEN;
  const base = env.MIDICHAT_BASE_URL;
  const key = env.CRON_SECRET;
  if (!token || !base || !key) return false;
  const api = (env.QSTASH_URL || 'https://qstash.upstash.io').replace(/\/$/, '');
  try {
    const res = await fetch(api + '/v2/publish/' + base.replace(/\/$/, '') + '/api/followup', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Upstash-Delay': '20m',
        'Upstash-Forward-Authorization': 'Bearer ' + key,
      },
      body: JSON.stringify({ igsid }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
