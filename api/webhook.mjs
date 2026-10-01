// Meta webhook: GET = verification handshake, POST = signed event notifications. Logic: _lib/http.mjs
import { loadConfig } from './_lib/config.mjs';
import { webhookVerify, webhookReceive, withDeps } from './_lib/http.mjs';

export const config = { maxDuration: 30 };
export const GET = (request) => webhookVerify(request, loadConfig());
export const POST = withDeps(webhookReceive);
