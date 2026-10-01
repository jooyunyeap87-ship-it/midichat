// Signed POST from the CLI (bin/midichat.mjs): per-post automations. Logic: _lib/http.mjs adminAutomations
import { adminAutomations, withDeps } from '../_lib/http.mjs';

export const POST = withDeps(adminAutomations);
