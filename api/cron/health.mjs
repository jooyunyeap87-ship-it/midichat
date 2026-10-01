// Daily Vercel cron: is the messaging token still alive? Also attaches a waiting next-post automation.
import { cronHealth, withDeps } from '../_lib/http.mjs';

export const GET = withDeps(cronHealth);
