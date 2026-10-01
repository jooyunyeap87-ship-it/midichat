// Webhook payload -> flat list of events. Pure. Everything in here came from outside: every field is
// type-checked and length-bounded before it is allowed further in.
//
// Meta's own examples disagree with each other, so the parser accepts all documented shapes:
//   - the body as an object, or wrapped in a one-element array
//   - comments under entry.changes[] (field/value), or field/value directly on the entry
//   - the comment id as value.id or value.comment_id

// No ':' or '.': ids become parts of store keys (conv:<igsid>:<media>), and ':' is the separator.
const ID = /^[0-9A-Za-z_-]{1,128}$/;
export const MAX_EVENTS = 1000;

function id(v) {
  const s = typeof v === 'number' ? String(v) : v;
  return typeof s === 'string' && ID.test(s) ? s : null;
}

function str(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function commentEvent(entry, value) {
  if (!value || typeof value !== 'object') return null;
  const from = value.from && typeof value.from === 'object' ? value.from : {};
  const media = value.media && typeof value.media === 'object' ? value.media : {};
  return {
    type: 'comment',
    accountId: id(entry.id),
    commentId: id(value.id) || id(value.comment_id),
    parentId: id(value.parent_id),
    text: str(value.text, 2200),
    from: { id: id(from.id), username: str(from.username, 64) },
    mediaId: id(media.id),
    time: typeof entry.time === 'number' ? entry.time : null,
  };
}

function messagingEvent(entry, m) {
  if (!m || typeof m !== 'object') return null;
  const base = {
    accountId: id(entry.id),
    senderId: id(m.sender?.id),
    recipientId: id(m.recipient?.id),
    timestamp: typeof m.timestamp === 'number' ? m.timestamp : null,
  };
  if (m.message && typeof m.message === 'object') {
    const msg = m.message;
    return {
      ...base,
      type: 'message',
      mid: str(msg.mid, 512) || null,
      text: str(msg.text, 2000),
      quickReplyPayload: str(msg.quick_reply?.payload, 256) || null,
      isEcho: msg.is_echo === true,
      isSelf: msg.is_self === true,
      isDeleted: msg.is_deleted === true,
    };
  }
  if (m.postback && typeof m.postback === 'object') {
    return {
      ...base,
      type: 'postback',
      mid: str(m.postback.mid, 512) || null,
      payload: str(m.postback.payload, 256) || null,
      title: str(m.postback.title, 80),
    };
  }
  return null; // reactions, reads, referrals, edits: not ours to act on
}

/** @returns {Array<object>} events; unknown shapes yield nothing rather than an exception */
export function parseWebhook(body) {
  const root = Array.isArray(body) ? body[0] : body;
  if (!root || typeof root !== 'object' || root.object !== 'instagram' || !Array.isArray(root.entry)) return [];
  const events = [];
  for (const entry of root.entry.slice(0, 1000)) {
    if (!entry || typeof entry !== 'object') continue;
    const changes = Array.isArray(entry.changes) ? entry.changes.slice(0, 1000) : [];
    if (typeof entry.field === 'string') changes.push({ field: entry.field, value: entry.value });
    for (const ch of changes) {
      if (ch && ch.field === 'comments') {
        const ev = commentEvent(entry, ch.value);
        if (ev) events.push(ev);
      }
      // live_comments are deliberately not handled: private replies to a Live only work during the broadcast
    }
    if (Array.isArray(entry.messaging)) {
      for (const m of entry.messaging.slice(0, 1000)) {
        const ev = messagingEvent(entry, m);
        if (ev) events.push(ev);
      }
    }
    if (events.length >= MAX_EVENTS) break;
  }
  return events.slice(0, MAX_EVENTS);
}
