// Every word MidiChat says, in one place, so the voice can be edited without touching logic.
// Limits from Meta's docs: quick-reply title <= 20 chars, button title <= 20, button-template text <= 640,
// message text <= 1000. A test checks them.
//
// The flow, as tested live on Instagram: every step is a BUTTON inside the message bubble.
//   1. the private reply to the comment asks for a tap ("Send me the link");
//   2. that tap is checked against the follow: the link at once, or "Almost there" with an "I followed!"
//      button, repeated until the follow is real;
//   3. the link is a button too.
// A quick-reply chip on a private reply renders but cannot be tapped, which is why 'button' is the default.
//
// `handle` is what the messages call the account ("@yourbrand"). Per-post wording (automations.mjs) can
// replace the opening line, the link line and the three button labels; the "follow first" ask itself cannot
// be changed per post, so the promise in it stays honest.

export function copyFor(handle) {
  return {
    handle,

    openerButton: `Hi! Jay here, thanks for your comment 🙌 First, follow ${handle}, then tap the button below and I'll send you the details.`,
    sendButton: 'Send me the details',
    followFirst: `Almost there! Follow ${handle} first, then tap the button below.`,
    checkFailedButton: "I couldn't check that just now, tap again in a moment.",

    openerRich: `Hey, thanks for asking. One quick step first: follow ${handle}, then tap the button below (or reply FOLLOWED) and we'll send it straight over.`,
    openerText: `Hey, thanks for asking. One quick step first: follow ${handle}, then reply FOLLOWED here and we'll send it straight over.`,
    followedButton: 'I followed!',

    notYetRich: `Looks like the follow hasn't come through yet. Follow ${handle}, give it a few seconds, then tap the button again (or reply FOLLOWED).`,
    notYetText: `Looks like the follow hasn't come through yet. Follow ${handle}, give it a few seconds, then reply FOLLOWED again.`,
    checkFailedRich: "We couldn't check that just now. Give it a minute, then tap the button again (or reply FOLLOWED).",
    checkFailedText: "We couldn't check that just now. Give it a minute, then reply FOLLOWED again.",

    linkLead: "Perfect, thank you. Here it is.",
    linkLeadButton: "Thank you for the comment, and thank you for the follow. Drop me your name and your WhatsApp number and we will contact you!",
    linkButton: 'Reply here',
    linkAgain: "Thank you for the comment, and thank you for the follow. Drop me your name and your WhatsApp number and we will contact you!",
    knownFollower: "Thank you for the comment, and thank you for the follow. Drop me your name and your WhatsApp number and we will contact you!",
    noGate: "Thank you for the comment, and thank you for the follow. Drop me your name and your WhatsApp number and we will contact you!",
    interested: "Glad to see you are interested in real estate.",
    followUp: "If you have any properties to sell or for rent, or are looking for a particular property to buy, let us know!",

    stopped: "Done. You won't get any more automated messages from us. Reply START if you change your mind.",
    restarted: 'Welcome back. Comment the keyword on any post and we\'ll send it over.',
  };
}

const PAYLOAD_FOLLOWED = 'FOLLOWED:';
const PAYLOAD_SEND = 'SEND:';

export function followedPayload(mediaId) {
  return PAYLOAD_FOLLOWED + mediaId;
}

export function sendPayload(mediaId) {
  return PAYLOAD_SEND + mediaId;
}

/**
 * media id out of a SEND ("Send me the link") or FOLLOWED ("I followed!") payload, or null. Both ask for the
 * same thing and both go through the follow check. The payload comes back from the user's device: validate it.
 */
export function parseArticlePayload(payload) {
  if (typeof payload !== 'string') return null;
  const prefix = [PAYLOAD_FOLLOWED, PAYLOAD_SEND].find((p) => payload.startsWith(p));
  if (!prefix) return null;
  const mediaId = payload.slice(prefix.length);
  return /^[0-9]{5,40}$/.test(mediaId) ? mediaId : null;
}

/**
 * The "follow first" prompt in one of three shapes. The sender tries `mode` and falls back to 'text' on a
 * definite rejection from Meta.
 * @param {ReturnType<typeof copyFor>} C
 */
export function followPrompt(C, mode, mediaId, variant = 'opener', copy = {}) {
  const variants = {
    opener: [C.openerRich, C.openerText],
    not_yet: [C.notYetRich, C.notYetText],
    check_failed: [C.checkFailedRich, C.checkFailedText],
  };
  const [rich, text] = variants[variant] || variants.opener;
  const followed = copy.followed_button || C.followedButton; // per-post tweaks (automations.mjs validates them)
  if (mode === 'quick_reply') {
    return {
      text: rich,
      quick_replies: [{ content_type: 'text', title: followed, payload: followedPayload(mediaId) }],
    };
  }
  if (mode === 'button') {
    // The opener asks for a tap, not yet a follow; after that tap, "Almost there" asks for the follow.
    const [bText, title, payload] = {
      opener: [copy.opener || C.openerButton, copy.send_button || C.sendButton, sendPayload(mediaId)],
      not_yet: [C.followFirst, followed, followedPayload(mediaId)],
      check_failed: [C.checkFailedButton, followed, followedPayload(mediaId)],
    }[variant] || [copy.opener || C.openerButton, copy.send_button || C.sendButton, sendPayload(mediaId)];
    return {
      attachment: {
        type: 'template',
        payload: { template_type: 'button', text: bText, buttons: [{ type: 'postback', title, payload }] },
      },
    };
  }
  return { text };
}

/** @param {ReturnType<typeof copyFor>} C */
export function linkMessage(C, mode, url, lead, copy = {}) {
  if (false) {
    return {
      attachment: {
        type: 'template',
        payload: {
          template_type: 'button',
          text: (lead || C.linkLeadButton).replace(/:\s*$/, '.'), // "Here it is:" reads wrong above a button
          buttons: [{ type: 'web_url', url, title: copy.link_button || C.linkButton }],
        },
      },
    };
  }
  return { text: String(lead || C.linkLeadButton).replace(/:\s*$/, '.') };
}
