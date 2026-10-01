// Keyword matcher. Pure. Comment text is untrusted third-party data: it is only ever compared, never
// evaluated, interpolated into a command, or echoed back.

const MAX_SCAN = 500; // characters of a comment we are willing to look at

// U+FE0F variation selector, U+20E3 combining keycap, zero-width joiner/space family
const INVISIBLES = /[︎️​-‍⁠]/g;

// The two asterisk emojis are special: phones offer look-alikes for both, and people pick the wrong one.
// ✳️ is U+2733 (usually followed by U+FE0F). The keycap asterisk is "*" + U+FE0F + U+20E3.
const EIGHT_SPOKED = '✳';
const KEYCAP_ASTERISK = /[*＊]️?⃣/;
const ASTERISK_LOOKALIKES = /^[*＊✱✲✳✴❇⃣\s]+$/; // * ＊ ✱ ✲ ✳ ✴ ❇ + keycap mark

/** A word keyword: letters and digits only, 2 to 20 of them. */
export const WORD = /^[\p{L}\p{N}]{2,20}$/u;

/** An emoji keyword: no letters, digits or spaces, at least one pictograph (or a keycap), short. */
export function isEmojiKeyword(s) {
  return typeof s === 'string' && s.length <= 16 && /^[^\p{L}\p{N}\s]+$/u.test(s) && /\p{Extended_Pictographic}|⃣/u.test(s);
}

/** A mixed list of keywords ("LINK", "🔥") into the two kinds the matcher takes. Anything else is dropped. */
export function splitKeywords(list) {
  const items = Array.isArray(list) ? list.filter((k) => typeof k === 'string') : [];
  return { words: items.filter((k) => WORD.test(k)), emojis: items.filter((k) => !WORD.test(k) && isEmojiKeyword(k)) };
}

export function normaliseText(text) {
  if (typeof text !== 'string') return '';
  return text.slice(0, MAX_SCAN).normalize('NFKC').toLowerCase();
}

function tokens(normalised) {
  return normalised.replace(INVISIBLES, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * @param {string} text the comment
 * @param {{words?: string[], emojis?: string[]}} triggers
 * @returns {{matched: boolean, by?: 'word'|'emoji', trigger?: string}}
 *
 * Words match as WHOLE tokens, case-insensitive: "LINK", "link!", "Link please" match; "linkedin" and
 * "blink" do not. An emoji matches anywhere in the comment (with or without its variation selector). The two
 * asterisk emojis also match as a comment made of nothing but asterisk look-alikes (✴️ ❇️ *️⃣ * …: people pick
 * the wrong one), but a bare "*" inside a longer comment is NOT a match, so censored swearing like "f***"
 * does not trigger a DM.
 */
export function matchKeyword(text, triggers) {
  if (typeof text !== 'string' || text.length === 0) return { matched: false };
  const raw = text.slice(0, MAX_SCAN);
  const norm = normaliseText(raw);
  const toks = new Set(tokens(norm));

  for (const word of triggers?.words || []) {
    const w = normaliseText(word).replace(INVISIBLES, '').trim();
    if (w && toks.has(w)) return { matched: true, by: 'word', trigger: w };
  }

  const onlyLookalikes = () => {
    const stripped = raw.replace(INVISIBLES, '').trim();
    return stripped.length > 0 && stripped.length <= 12 && ASTERISK_LOOKALIKES.test(stripped);
  };
  for (const emoji of triggers?.emojis || []) {
    const bare = String(emoji).replace(INVISIBLES, '');
    if (bare === EIGHT_SPOKED) {
      if (raw.replace(INVISIBLES, '').includes(EIGHT_SPOKED) || onlyLookalikes()) return { matched: true, by: 'emoji', trigger: '✳️' };
      continue;
    }
    if (bare === '*⃣' || bare === '*') {
      if (KEYCAP_ASTERISK.test(raw) || onlyLookalikes()) return { matched: true, by: 'emoji', trigger: '*️⃣' };
      continue;
    }
    if (bare && raw.replace(INVISIBLES, '').includes(bare)) return { matched: true, by: 'emoji', trigger: emoji };
  }
  return { matched: false };
}

const STOP_WORDS = new Set(['stop', 'unsubscribe', 'stop messaging me', 'opt out', 'optout']);
const START_WORDS = new Set(['start', 'unstop']);
// Deliberately narrow. "done", "follow", "i did" are things people say to a human mid-conversation.
const FOLLOW_CLAIM = new Set(['followed', 'i followed', 'i followed you', 'ive followed', "i've followed", 'i have followed']);

function bareSentence(text) {
  return normaliseText(text).replace(INVISIBLES, '').replace(/[.!?,\s]+$/u, '').replace(/\s+/g, ' ').trim();
}

/** Intent of a DM's free text. Anything we do not recognise is 'none': a human may be talking to a human. */
export function classifyDmText(text) {
  const s = bareSentence(text);
  if (!s) return 'none';
  if (STOP_WORDS.has(s)) return 'stop';
  if (START_WORDS.has(s)) return 'start';
  if (FOLLOW_CLAIM.has(s)) return 'follow_claim';
  return 'none';
}
