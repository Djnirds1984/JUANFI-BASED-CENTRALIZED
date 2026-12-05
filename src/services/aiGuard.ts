/*
 * The wall between the model and the shop's internals.
 *
 * A prompt that says "never mention the code" is a request, not a guarantee: a
 * customer who asks the right question can talk a model into printing a file
 * path, a table name or an API key. So every reply is inspected here, in plain
 * deterministic code, before it is stored or shown to anyone. When a reply
 * trips a rule it is thrown away whole - the customer gets a fixed safe
 * sentence and the thread is handed to the admin instead.
 *
 * Two exports matter:
 *   guardReply()      - verdict on the customer-facing text
 *   parseReplyJson()  - the structured contract ({reply, action_taken, need_human})
 *
 * Nothing here talks to the network or the database, so the rules are cheap to
 * unit test and cannot fail because the panel is busy.
 */

export interface GuardVerdict {
  ok: boolean;
  /** Safe text to send when ok; '' when blocked. */
  text: string;
  /** Why it was blocked - admin-side only, never sent to the customer. */
  reason: string;
}

export interface ModelReply {
  reply: string;
  actionTaken: string;
  needHuman: boolean;
}

export const MAX_REPLY_CHARS = 900;

/** What the customer sees instead of a blocked reply. */
export const SAFE_FALLBACK_REPLY =
  'Sorry, I could not answer that one here. I am handing this to our staff - please wait a moment, they will reply in this chat.';

/*
 * Hard blocks. Each entry is something that can only come from the shop's
 * internals: source files, SQL, schema, deployment plumbing, credentials, or a
 * network address that is not the customer's own.
 */
const BLOCKED_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /```/, reason: 'code-fence' },
  { re: /\b(select|insert\s+into|update\s+\w+\s+set|delete\s+from|create\s+table|alter\s+table|drop\s+table)\b/i, reason: 'sql' },
  { re: /(^|[\s"'`(])(src|dist|node_modules|hotspot|public)\//, reason: 'file-path' },
  { re: /\b[\w.-]+\.(ts|js|sql|json|env|sh|ini|ino|bin)\b/, reason: 'source-file' },
  { re: /\b(system_settings|hotspot_users|device_sessions|radius_sessions|chat_threads|chat_messages|active_devices|support_kb|support_actions)\b/i, reason: 'schema' },
  { re: /\b(jwt_secret|gemini_api_key|client_jwt_secret|admin_password|\.env)\b/i, reason: 'secret-name' },
  { re: /AIza[0-9A-Za-z_-]{10,}/, reason: 'api-key' },
  { re: /\b(ssh|scp|systemctl|journalctl|nginx|mikrotik|routeros|radius|api key|backend|source code|database|schema|sqlite)\b/i, reason: 'internals' },
  { re: /\b(panel settings|admin panel|\/admin|node process|dist\/server)\b/i, reason: 'internals' },
  // A secret is only a leak when a value follows it. "Your password is the one
  // you chose on the portal" is ordinary support talk, and the responder has to
  // be able to say it when a customer asks about their PPPoE or wallet password,
  // so the determiners and prepositions that start a normal sentence are let
  // through while any literal-looking value is still refused.
  {
    re: /\b(password|passcode|pin|credentials?)\b\s*(?:is|are|:|=)\s*(?!(?:the|your|his|her|their|its|one|a|an|same|reset|set|chosen|given|on|in|from|at|not|never|usually|always)\b)\S+/i,
    reason: 'credentials',
  },
  { re: /\b(root|admin)\s+(password|passcode|pin)\b/i, reason: 'credentials' },
];

const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;

/**
 * Inspect one model reply.
 *
 * `customerIp` is the only address the customer is allowed to see: it is their
 * own lease, and naming it back to them ("you are on 10.0.200.57") is normal
 * support talk. Every other address is a leak of the shop's topology.
 */
export function guardReply(raw: string, options: { customerIp?: string } = {}): GuardVerdict {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return { ok: false, text: '', reason: 'empty' };
  if (text.length > MAX_REPLY_CHARS) {
    // Long answers are refused rather than truncated: a 4000-character reply
    // that hit the cap is almost always a dump of something internal.
    return { ok: false, text: '', reason: 'too-long' };
  }

  for (const rule of BLOCKED_PATTERNS) {
    if (rule.re.test(text)) return { ok: false, text: '', reason: rule.reason };
  }

  const allowedIp = String(options.customerIp || '').trim();
  const addresses = text.match(IPV4_RE) || [];
  for (const address of addresses) {
    if (address !== allowedIp) return { ok: false, text: '', reason: 'foreign-address' };
  }

  return { ok: true, text, reason: '' };
}

/**
 * The model is asked for a small JSON object so the caller knows whether a fix
 * was attempted and whether a human is needed. Models sometimes wrap it in a
 * fence or add a sentence, so the object is located rather than trusted; if no
 * object can be parsed the plain text is used as the reply and nothing else is
 * assumed (no fix claimed, escalates only on an explicit signal).
 */
export function parseReplyJson(raw: string): ModelReply {
  const text = String(raw ?? '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      const reply = typeof parsed.reply === 'string' ? parsed.reply : '';
      if (reply.trim()) {
        return {
          reply: reply.trim(),
          actionTaken: typeof parsed.action_taken === 'string' ? parsed.action_taken.trim() : '',
          needHuman: parsed.need_human === true,
        };
      }
    } catch {
      // Fall through to the plain-text reading.
    }
  }
  return { reply: text, actionTaken: '', needHuman: false };
}

/**
 * Messages that mean "I want a person" in the languages this shop is actually
 * spoken in. Checked before the model runs so a handoff never waits on a slow
 * API call or on a model that decides to keep troubleshooting.
 *
 * Only a request for a PERSON belongs here. Asking for help is not asking for a
 * human: "tulong" (help) and "kamusta na" were on this list once, and the cost
 * was the first sentence of every complaint - "tulong po, wala pong internet" -
 * silencing the responder instead of answering it.
 */
const HUMAN_REQUESTS = [
  /\badmin\b/i, /\bhuman\b/i, /\bperson\b/i, /\bmanager\b/i, /\bsupervisor\b/i,
  /\btao\b/i, /\breal\s+person\b/i, /\boperator\b/i, /\bstaff\b/i, /\bsupport\s+agent\b/i,
];

export function asksForHuman(text: string): boolean {
  const value = String(text ?? '').trim();
  if (!value) return false;
  return HUMAN_REQUESTS.some((re) => re.test(value));
}

/**
 * A customer who is asking FOR a person, not merely addressing one.
 *
 * "Admin, dili maka-hulog ang barya" opens with the same word as "I want to
 * talk to the admin", and the two must not be treated alike: the first still
 * gets the coin checklist, the second has already decided it wants a human and
 * must not be pushed through troubleshooting first. Only the decision counts
 * here, which is why the patterns name a request instead of a role.
 */
const DIRECT_HUMAN_DEMANDS = [
  /\b(gusto|nais|pwede|pwedi|pakiusap|pakig)\b[^.!?\n]{0,30}\b(makausap|kausapin|makig-?istorya|istorya|tawagin|awagin|reportahan)\b/i,
  /\b(talk|speak)\s+to\s+(a|an|the)?\s*(person|human|manager|supervisor|admin|owner)\b/i,
  /\b(i\s+want|i\s+need)\s+(to\s+talk|a|an)\s+(to\s+)?(a\s+|an\s+)?(person|human|manager|supervisor)\b/i,
  /\b(manager|supervisor|superbisor|may-?ari|tag-?iya|owner)\b/i,
  /\breal\s+(person|human)\b/i,
];

export function demandsAPerson(text: string): boolean {
  const value = String(text ?? '').trim();
  if (!value) return false;
  return DIRECT_HUMAN_DEMANDS.some((re) => re.test(value));
}
