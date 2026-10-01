// /r/<id> (rewritten here by vercel.json): log the click, then 302 to the link.
import { redirect, withDeps } from './_lib/http.mjs';

export const GET = withDeps(redirect);
export const HEAD = withDeps(redirect);
