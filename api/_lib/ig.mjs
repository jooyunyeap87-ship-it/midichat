// Instagram client (Instagram API with Instagram Login, host graph.instagram.com). The only file that
// talks to Meta. The token travels in the Authorization header, never in a URL, so it cannot land in a
// request log. Error objects carry Meta's code and a scrubbed message, never the request.

const HOST = 'https://graph.facebook.com';

export class IgError extends Error {
  /** @param {{status?: number, code?: number, subcode?: number, transient: boolean}} info */
  constructor(message, info) {
    super(message);
    this.name = 'IgError';
    this.status = info.status ?? null;
    this.code = info.code ?? null;
    this.subcode = info.subcode ?? null;
    this.transient = info.transient;
  }
}

// Meta error codes that mean "try again later": unknown, service, too many calls (app / user / custom)
const TRANSIENT_CODES = new Set([1, 2, 4, 17, 32, 341, 613]);

export function scrub(text) {
  return String(text ?? '')
    .replace(/access_token=[^&\s"']+/gi, 'access_token=[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer [redacted]')
    .replace(/\b[A-Za-z0-9_-]{60,}\b/g, '[redacted]')
    .slice(0, 300);
}

export function createIgClient({ token, accountId, fetchImpl = fetch, apiVersion = 'v26.0', timeoutMs = 8000 }) {
  if (!token || !accountId) throw new Error('ig: not configured');

  async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${HOST}/${apiVersion}/${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      // timeout or network: we do not know whether Meta acted on it
      throw new IgError(`network: ${scrub(e?.name || 'error')}`, { transient: true });
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* non-JSON body */
    }
    if (!res.ok || json?.error) {
      const err = json?.error || {};
      const transient = res.status >= 500 || res.status === 429 || TRANSIENT_CODES.has(err.code);
      throw new IgError(scrub(err.message || `HTTP ${res.status}`), {
        status: res.status,
        code: err.code,
        subcode: err.error_subcode,
        transient,
      });
    }
    return json || {};
  }

  return {
    /** The ONE message Meta allows in answer to a comment. */
    sendPrivateReply(commentId, message) {
      return call('POST', `${accountId}/messages`, { recipient: { comment_id: commentId }, message });
    },
    /** A normal DM. Only legal inside 24 h of the person's last message to us; callers only reply to inbound messages. */
    sendMessage(igsid, message) {
      return call('POST', `${accountId}/messages`, { recipient: { id: igsid }, message });
    },
    /** User Profile API. Only answers for someone who has messaged the account ("user consent"). */
    getProfile(igsid) {
      return call('GET', `${encodeURIComponent(igsid)}?fields=username,is_user_follow_business`);
    },
    /** Our own recent posts, newest first: for "the next post" and for finding a post by what it says. */
    async listMedia(limit = 12) {
      const n = Math.max(1, Math.min(50, Number(limit) || 12));
      const out = await call('GET', `${accountId}/media?fields=id,timestamp,permalink,caption,media_type&limit=${n}`);
      return Array.isArray(out.data) ? out.data : [];
    },
    /** One of our posts: its timestamp tells the next-post binder whether it is older than an armed automation. */
    getMedia(mediaId) {
      return call('GET', `${encodeURIComponent(mediaId)}?fields=id,timestamp,permalink`);
    },
    /** Cheap token check for the daily health cron. */
    whoami() {
      return call('GET', `${accountId}?fields=id,username`);
    },
  };
}
