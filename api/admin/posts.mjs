// Signed POST from a publishing pipeline right after a publish: media id -> link (+ optional keywords).
import { adminPosts, withDeps } from '../_lib/http.mjs';

export const POST = withDeps(adminPosts);
