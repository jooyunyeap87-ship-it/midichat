// Signed POST: delete everything held about one Instagram user (data-deletion requests).
import { adminErase, withDeps } from '../_lib/http.mjs';

export const POST = withDeps(adminErase);
