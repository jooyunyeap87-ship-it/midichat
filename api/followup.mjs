// Called once by Upstash QStash, 20 minutes after the final message: sends the second nudge.
import { withDeps } from './_lib/http.mjs';
import { safeEqualString } from './_lib/signature.mjs';
import { copyFor } from './_lib/copy.mjs';
import { keys } from './_lib/store.mjs';

export const config = { maxDuration: 30 };

const reply = (status, body) => new Response(body, { status, headers: { 'Cache-Control': 'no-store' } });

export const POST = withDeps(async (request, deps) => {
  const secret = deps.config.secrets.cronSecret;
  if (!secret || !safeEqualString(request.headers.get('authorization') || '', 'Bearer ' + secret)) return reply(401, 'unauthorized');
  if (!deps.config.enabled) return reply(200, 'off');
  let body;
  try {
    body = await request.json();
  } catch {
    return reply(400, 'bad json');
  }
  const igsid = body && body.igsid;
  if (typeof igsid !== 'string' || !/^[0-9]{5,40}$/.test(igsid)) return reply(422, 'bad id');
  const user = await deps.store.get(keys.user(igsid));
  if (!user || user.opted_out) return reply(200, 'skipped');
  const once = 'midichat:followup:' + igsid + ':' + new Date(deps.now()).toISOString().slice(0, 10);
  if ((await deps.store.incr(once, 172800)) > 1) return reply(200, 'already sent');
  try {
    await deps.ig.sendMessage(igsid, { text: copyFor(deps.config.handle).followUp });
  } catch {
    await deps.store.del(once);
    return reply(500, 'send failed');
  }
  return reply(200, 'sent');
});
