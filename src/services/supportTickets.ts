import { getDb } from '../database';
import { getAiSettings } from './aiConfig';
import { vendoCandidates, vendoForClient } from './vendoRoster';

/*
 * REPORT TICKETS - the record behind a hand-off.
 *
 * Before this module a hand-off was a 30-minute pause and nothing else: the
 * bot went quiet, the inbox showed "Needs you", and when nobody answered the
 * conversation silently came back to a bot that had given up. Nothing said what
 * the customer asked, who was working on it, or whether it was ever answered.
 *
 * A ticket is that missing piece of work:
 *
 *   open -> working -> waiting_customer -> resolved | closed
 *
 * and it is deliberately self-contained. It imports the database, the shop's
 * language setting and the vendo roster - never aiSupport - so the responder
 * can depend on it without an import cycle, and it posts its own thread
 * messages (keeping the same counters the chat route keeps) instead of calling
 * back into the responder to announce a status change.
 *
 * Every customer-facing sentence is written HERE, in code, from a fixed
 * template. No model call is involved, so a status message cannot leak an
 * internal, invent a promise, or drift with the prompt; aiGuard stays on the
 * one path that does involve a model.
 */

export type TicketStatus = 'open' | 'working' | 'waiting_customer' | 'resolved' | 'closed';
export type TicketCategory = 'coins' | 'voucher' | 'session' | 'wallet' | 'pppoe' | 'device' | 'other';

export const TICKET_STATUSES: TicketStatus[] = ['open', 'working', 'waiting_customer', 'resolved', 'closed'];
/** The statuses that count as "somebody is still working on this". */
export const ACTIVE_STATUSES: TicketStatus[] = ['open', 'working', 'waiting_customer'];
export const TICKET_CATEGORIES: TicketCategory[] = ['coins', 'voucher', 'session', 'wallet', 'pppoe', 'device', 'other'];

/** A report is a piece of work, not a state machine with loops. */
const TRANSITIONS: Record<TicketStatus, TicketStatus[]> = {
  open: ['working', 'waiting_customer', 'resolved', 'closed'],
  working: ['waiting_customer', 'resolved', 'closed'],
  waiting_customer: ['working', 'resolved', 'closed'],
  // A resolved report is finished; the customer writing again opens a NEW one
  // (reopened_from points back here) instead of reviving this one, so the
  // history of what was promised and when is never rewritten.
  resolved: [],
  closed: [],
};

const MAX_SUMMARY_CHARS = 2000;
const MAX_BOT_CHARS = 900;
const EVENT_NOTE_CHARS = 500;
/** The unconfirmed text one "same report, or a new problem?" question is about. */
const MAX_PENDING_CHARS = 1200;

/**
 * How many reports one conversation may have open at once.
 *
 * The customer is asked before a second one opens, so this only stops a
 * confused customer (or a looping client) from piling them up: past the cap a
 * confirmed "new" message is written on the newest open report instead.
 */
const MAX_ACTIVE_REPORTS = 3;

type Lang = 'fil' | 'en';

/**
 * The shop's own voice. `auto` means "match the customer", and for a shop in
 * the Philippines that is Taglish - the same default the responder uses.
 */
function language(): Lang {
  try {
    return String(getAiSettings().language || 'auto') === 'en' ? 'en' : 'fil';
  } catch {
    return 'fil';
  }
}

interface Copy {
  fil: string;
  en: string;
}

/*
 * Fixed copy, one line per situation, never more than two short sentences.
 * {{id}} is the report number and {{resolution}} is what the admin wrote, so
 * the customer can quote a number back to staff.
 */
const COPY: Record<string, Copy> = {
  open: {
    fil: 'Nakabukas na po ang report #{{id}} para sa inyo. Pinag-aaralan na po ito ng admin at dito po sila sasagot.',
    en: 'Report #{{id}} is open for you. Our admin is looking into it and will answer you right here.',
  },
  working: {
    fil: 'Ginagawa na po ng admin ang report #{{id}} ninyo ngayon. Hintay lang po ng sagot dito sa chat.',
    en: 'Our admin is working on report #{{id}} now. Please wait for the answer here in this chat.',
  },
  waiting_customer: {
    fil: 'Kailangan po ng dagdag na detalye para sa report #{{id}}. Paki-reply po dito ang sagot ninyo.',
    en: 'We need a little more detail for report #{{id}}. Please reply with your answer here.',
  },
  waiting_customer_note: {
    fil: 'Tanong po ng admin para sa report #{{id}}: {{note}}',
    en: 'The admin asks about report #{{id}}: {{note}}',
  },
  working_again: {
    fil: 'Salamat po! Ipinasa na namin ang sagot ninyo sa admin para sa report #{{id}}.',
    en: 'Thank you! We passed your answer to the admin for report #{{id}}.',
  },
  resolved: {
    fil: 'Resolved na po ang report #{{id}}: {{resolution}} Salamat po sa paghihintay.',
    en: 'Report #{{id}} is resolved: {{resolution}} Thank you for waiting.',
  },
  closed: {
    fil: 'Isinara na po ang report #{{id}}. Kung may problema pa, mag-message lang po dito at magbubukas kami ng bagong report.',
    en: 'Report #{{id}} is closed. If anything is still wrong, just message here and we will open a new report.',
  },
  noted: {
    fil: 'Naidagdag ko po ang mensahe ninyo sa report #{{id}}. Sasagot po ang admin dito sa chat.',
    en: 'I added your message to report #{{id}}. The admin will answer you here in this chat.',
  },
  noted_image: {
    fil: 'Naidagdag ko po ang larawan ninyo sa report #{{id}}. Sasagot po ang admin dito sa chat.',
    en: 'I added your photo to report #{{id}}. The admin will answer you here in this chat.',
  },
  // The responder never files a customer's message on a report by itself: it
  // asks first, and the answer decides which report the message lands on.
  ask_link: {
    fil: 'Tungkol pa rin po ba ito sa report #{{id}}, o bagong problema po ito? Sagutin lang po para mailagay namin sa tamang report.',
    en: 'Is this still about report #{{id}}, or is it a new problem? Just answer so we can put it on the right report.',
  },
  ask_link_status: {
    fil: 'Nasa admin pa rin po ang report #{{id}}. Tungkol pa rin po ba ito sa report na iyon, o bagong problema po ito?',
    en: 'Report #{{id}} is still with our admin. Is this still about that report, or is it a new problem?',
  },
  linked: {
    fil: 'Salamat po! Naidagdag na namin ang mensahe ninyo sa report #{{id}}. Sasagot po ang admin dito sa chat.',
    en: 'Thank you! Your message is now on report #{{id}}. The admin will answer you here in this chat.',
  },
  open_split: {
    fil: 'Bukas na po ang bagong report #{{id}} para sa bagong problema. Hiwalay pa rin po naming ginagawa ang report #{{previous}}.',
    en: 'New report #{{id}} is open for the new problem. Report #{{previous}} is still being worked on separately.',
  },
  status_open: {
    fil: 'Nasa pila pa po ang report #{{id}} para sa admin. Sasagot po sila dito sa chat.',
    en: 'Report #{{id}} is still queued for our admin. They will answer you here in this chat.',
  },
  status_working: {
    fil: 'Ginagawa na po ng admin ang report #{{id}} ngayon. Hintay lang po ng sagot dito.',
    en: 'Our admin is working on report #{{id}} right now. Please wait for the answer here.',
  },
  status_waiting_customer: {
    fil: 'Hinihintay po ng admin ang sagot ninyo para sa report #{{id}}. Paki-reply lang po dito.',
    en: 'The admin is waiting for your answer about report #{{id}}. Please reply here.',
  },
  status_resolved: {
    fil: 'Resolved na po ang report #{{id}}: {{resolution}}',
    en: 'Report #{{id}} is resolved: {{resolution}}',
  },
  status_closed: {
    fil: 'Sarado na po ang report #{{id}}. Kung may problema pa, mag-message lang po dito.',
    en: 'Report #{{id}} is closed. If anything is still wrong, just message here.',
  },
};

function render(key: string, values: Record<string, any> = {}): string {
  const copy = COPY[key];
  if (!copy) return '';
  const template = copy[language()];
  return template
    .replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
      const value = String(values[name] == null ? '' : values[name]).trim();
      return value;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The sentence a customer reads when they ask "anong balita?" while a report
 * is open. Kept next to the templates because it is the same voice.
 */
export function ticketStatusText(ticket: any): string {
  const status = String(ticket?.status || 'open') as TicketStatus;
  const key = `status_${status}`;
  return render(key, { id: ticket?.id, resolution: ticket?.resolution || '' });
}

/** The "noted, it is on the report" acknowledgement for an ordinary message. */
export function ticketAckText(id: number, kind: 'text' | 'image' = 'text'): string {
  return render(kind === 'image' ? 'noted_image' : 'noted', { id });
}

/** "I asked the customer whether this belongs to the report or is a new problem." */
export function askLinkText(id: number): string {
  return render('ask_link', { id });
}

/** The same question, said together with where the report stands. */
export function askLinkStatusText(ticket: any): string {
  return render('ask_link_status', { id: ticket?.id });
}

/** "Thank you, it is on report #N now" - after the customer confirmed it. */
export function ticketLinkedText(id: number): string {
  return render('linked', { id });
}

/* ---- reading ------------------------------------------------------------- */

function row(id: number): any {
  return getDb().prepare('SELECT * FROM support_tickets WHERE id = ?').get(Number(id)) || null;
}

/** The newest open report for a conversation, or null. */
export function ticketForThread(threadId: number): any {
  const id = Number(threadId);
  if (!Number.isFinite(id) || id <= 0) return null;
  return getDb().prepare(
    `SELECT * FROM support_tickets
     WHERE thread_id = ? AND status IN ('open', 'working', 'waiting_customer')
     ORDER BY id DESC LIMIT 1`,
  ).get(id) || null;
}

export interface TicketCounts {
  open: number;
  working: number;
  waiting_customer: number;
  resolved: number;
  closed: number;
  /** Everything somebody still has to do. Drives the nav badge. */
  active: number;
}

export function ticketCounts(): TicketCounts {
  const db = getDb();
  const counts: TicketCounts = { open: 0, working: 0, waiting_customer: 0, resolved: 0, closed: 0, active: 0 };
  let rows: any[] = [];
  try {
    rows = db.prepare('SELECT status, COUNT(*) AS n FROM support_tickets GROUP BY status').all() as any[];
  } catch {
    return counts;
  }
  for (const item of rows) {
    const key = String(item.status || '');
    if (key === 'open' || key === 'working' || key === 'waiting_customer' || key === 'resolved' || key === 'closed') {
      counts[key] = Number(item.n) || 0;
    }
  }
  counts.active = counts.open + counts.working + counts.waiting_customer;
  return counts;
}

export function openTicketCount(): number {
  return ticketCounts().active;
}

/**
 * The admin queue. Sorted so the desk reads top-down: the untouched reports
 * first, then the ones being worked, then the ones waiting on the customer.
 */
export function listTickets(options: { status?: string; limit?: number } = {}): any[] {
  const db = getDb();
  const limit = Math.min(500, Math.max(1, Number(options.limit) || 100));
  const wanted = String(options.status || '').trim().toLowerCase();

  const args: any[] = [];
  let where = '';
  if (wanted === 'active') {
    where = "WHERE t.status IN ('open', 'working', 'waiting_customer')";
  } else if ((TICKET_STATUSES as string[]).includes(wanted)) {
    where = 'WHERE t.status = ?';
    args.push(wanted);
  }

  return db.prepare(
    `SELECT t.id, t.thread_id, t.router_id, t.mac, t.client_ip, t.vendo_device_id, t.vendo_name,
            t.subject, t.category, t.priority, t.status, t.resolution, t.opened_by, t.assigned_to,
            t.created_at, t.updated_at, t.resolved_at, t.reopened_from,
            r.name AS router_name,
            th.last_message_at, th.last_preview, th.unread_admin, th.ai_state, th.ai_enabled
     FROM support_tickets t
     LEFT JOIN routers r ON r.id = t.router_id
     LEFT JOIN chat_threads th ON th.id = t.thread_id
     ${where}
     ORDER BY CASE t.status
                WHEN 'open' THEN 0 WHEN 'working' THEN 1 WHEN 'waiting_customer' THEN 2 ELSE 3
              END,
              t.updated_at DESC
     LIMIT ?`,
  ).all(...args, limit) as any[];
}

/** One report, its timeline and the header of the conversation it belongs to. */
export function getTicket(id: number): any {
  const db = getDb();
  const ticket = db.prepare(
    `SELECT t.*, r.name AS router_name
     FROM support_tickets t
     LEFT JOIN routers r ON r.id = t.router_id
     WHERE t.id = ?`,
  ).get(Number(id)) as any;
  if (!ticket) return null;

  const events = db.prepare(
    `SELECT id, from_status, to_status, actor, note, created_at
     FROM support_ticket_events WHERE ticket_id = ? ORDER BY id DESC LIMIT 100`,
  ).all(ticket.id) as any[];

  const thread = db.prepare(
    `SELECT id, mac, router_id, client_ip, client_ip_at, last_message_at, last_preview,
            unread_admin, ai_state, ai_enabled
     FROM chat_threads WHERE id = ?`,
  ).get(ticket.thread_id) || null;

  // The customer's live place in the shop, not a guess frozen at hand-off time:
  // a phone that roamed since then is at the machine the admin should walk to.
  const store = thread as any;
  const live = store
    ? vendoForClient(String(store.client_ip || ticket.client_ip || ''), Number(ticket.router_id) || 0, vendoCandidates())
    : null;

  // The exact sentences the customer would read, with their variable parts left
  // as tokens. The panel previews a draft resolution by substituting the typed
  // text, so the preview can never drift from what is actually sent.
  const copy = {
    working: render('working', { id: ticket.id }),
    working_again: render('working_again', { id: ticket.id }),
    waiting_customer: render('waiting_customer', { id: ticket.id }),
    waiting_customer_note: render('waiting_customer_note', { id: ticket.id, note: '{{note}}' }),
    resolved: render('resolved', { id: ticket.id, resolution: '{{resolution}}' }),
    closed: render('closed', { id: ticket.id }),
    noted: render('noted', { id: ticket.id }),
  };

  return { ...ticket, events, thread, vendo: live, copy };
}

/* ---- writing ------------------------------------------------------------- */

function event(ticketId: number, from: string, to: string, actor: string, note: string): void {
  getDb().prepare(
    `INSERT INTO support_ticket_events (ticket_id, from_status, to_status, actor, note)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(Number(ticketId), String(from || ''), String(to || ''), String(actor || '').slice(0, 60), String(note || '').slice(0, EVENT_NOTE_CHARS));
}

function previewFor(body: string): string {
  return body.length > 120 ? `${body.slice(0, 117)}...` : body;
}

/**
 * Post a message as the responder, keeping the counters the chat route keeps.
 *
 * `meta.ticket` is what lets both surfaces - the admin bubble and the customer
 * widget - tell a report message from ordinary chat without another request.
 */
export function postThreadMessage(
  threadId: number,
  body: string,
  meta: Record<string, any> = {},
): any | null {
  const db = getDb();
  const text = String(body || '').trim().slice(0, MAX_BOT_CHARS);
  const id = Number(threadId);
  if (!text || !Number.isFinite(id) || id <= 0) return null;
  const info = db.prepare(
    `INSERT INTO chat_messages (thread_id, sender, body, image_path, read_by_admin, read_by_user, meta)
     VALUES (?, 'bot', ?, '', 1, 0, ?)`,
  ).run(id, text, JSON.stringify(meta));
  // A bot turn is not an admin's answer: it leaves unread_admin alone and only
  // moves the thread so the inbox stays in time order.
  db.prepare(
    `UPDATE chat_threads
     SET last_message_at = datetime('now'), last_preview = ?, ai_last_at = datetime('now'), ai_turns = ai_turns + 1
     WHERE id = ?`,
  ).run(previewFor(text), id);
  return db.prepare(
    'SELECT id, thread_id, sender, body, image_path, created_at, meta FROM chat_messages WHERE id = ?',
  ).get(info.lastInsertRowid) || null;
}

/**
 * Who owns the conversation once a report reaches `status`.
 *
 *   open / working       an admin's desk. Paused with NO deadline: no timer may
 *                        wake the troubleshooting prompt over their head.
 *   waiting_customer     the customer is expected to answer, so the responder
 *                        speaks again - in restricted mode, because the report
 *                        is still open.
 *   resolved / closed    back to the responder, and the hand-off note is gone.
 */
function applyThreadState(threadId: number, status: TicketStatus): void {
  const db = getDb();
  const id = Number(threadId);
  if (!Number.isFinite(id) || id <= 0) return;
  if (status === 'resolved') {
    db.prepare(
      "UPDATE chat_threads SET ai_state = 'bot', ai_paused_until = NULL, ai_summary = '' WHERE id = ?",
    ).run(id);
    return;
  }
  if (status === 'closed' || status === 'waiting_customer') {
    db.prepare(
      "UPDATE chat_threads SET ai_state = 'bot', ai_paused_until = NULL WHERE id = ?",
    ).run(id);
    return;
  }
  db.prepare(
    "UPDATE chat_threads SET ai_state = 'paused', ai_paused_until = NULL WHERE id = ?",
  ).run(id);
}

/** Keep the newest lines of the report's summary when the text runs long. */
function appendSummary(existing: string, line: string): string {
  const merged = `${String(existing || '').trim()}\n${line}`.trim();
  if (merged.length <= MAX_SUMMARY_CHARS) return merged;
  return `...${merged.slice(merged.length - (MAX_SUMMARY_CHARS - 3))}`;
}

const CATEGORY_WORDS: Array<[TicketCategory, RegExp]> = [
  ['coins', /\b(barya|baryang|coins?|piso|hulog|naghulog|slot|insert)\b/i],
  ['voucher', /\b(vouchers?|code|kodigo|resibo)\b/i],
  ['wallet', /\b(wallet|top[\s-]?up|gcash|maya|load|balance)\b/i],
  ['pppoe', /\b(pppoe|billing|bill|due|monthly|subscription)\b/i],
  ['session', /\b(session|oras|time|minutes|internet|connect|disconnect|resume|paused)\b/i],
  ['device', /\b(phone|cellphone|device|laptop|computer|wifi|signal|router)\b/i],
];

/** A first guess at where a report belongs, from the words actually used. */
export function guessCategory(text: string): TicketCategory {
  const value = String(text || '');
  for (const [category, pattern] of CATEGORY_WORDS) {
    if (pattern.test(value)) return category;
  }
  return 'other';
}

export interface OpenTicketInput {
  subject?: string;
  summary?: string;
  category?: string;
  priority?: string;
  openedBy?: string;
  assignedTo?: string;
  /**
   * Open a second report even though the conversation already has one. Set
   * only when the customer confirmed the message is a separate problem.
   */
  split?: boolean;
}

export interface OpenTicketResult {
  ticket: any;
  /** false when the conversation already had a report, which was touched instead. */
  created: boolean;
}

/** Reports on this conversation that somebody is still working on. */
export function activeTicketCount(threadId: number): number {
  const id = Number(threadId);
  if (!Number.isFinite(id) || id <= 0) return 0;
  const found = getDb().prepare(
    `SELECT COUNT(*) AS n FROM support_tickets
     WHERE thread_id = ? AND status IN ('open', 'working', 'waiting_customer')`,
  ).get(id) as any;
  return Number(found?.n) || 0;
}

/**
 * Open a report for a conversation, or touch the one it already has.
 *
 * This is what a hand-off means now: the customer is answered with a number,
 * the admin finds a row instead of a timer, and an ordinary second message
 * lands on the same report. `split` is the one exception: the customer said
 * their message is a separate problem, so a second report opens and points
 * back at the first through reopened_from. Both stay open, and the cap stops a
 * conversation from collecting more than MAX_ACTIVE_REPORTS of them.
 */
export function openTicketForThread(thread: any, input: OpenTicketInput = {}): OpenTicketResult {
  const db = getDb();
  const threadId = Number(thread?.id) || 0;
  if (!threadId) throw new Error('a report needs a conversation');

  const existing = ticketForThread(threadId);
  const split = !!input.split && !!existing;
  // The cap is a guard, not a rule the customer sees: past it the confirmed
  // message is written on the newest open report instead of opening another.
  if (existing && (!split || activeTicketCount(threadId) >= MAX_ACTIVE_REPORTS)) {
    db.prepare("UPDATE support_tickets SET updated_at = datetime('now') WHERE id = ?").run(existing.id);
    event(
      existing.id,
      existing.status,
      existing.status,
      'system',
      split
        ? 'a separate problem was reported, but the desk already holds the maximum open reports'
        : 'customer wrote again',
    );
    return { ticket: row(existing.id) || existing, created: false };
  }

  const subject = String(input.subject || 'Customer needs help').trim().slice(0, 120);
  const baseSummary = String(input.summary || subject).trim();
  const summary = (split
    ? appendSummary(baseSummary, `(separate problem confirmed by the customer; follows report #${existing.id})`)
    : baseSummary
  ).slice(0, MAX_SUMMARY_CHARS);
  const previous = split
    ? existing
    : db.prepare('SELECT id FROM support_tickets WHERE thread_id = ? ORDER BY id DESC LIMIT 1').get(threadId) as any;

  const category = (TICKET_CATEGORIES as string[]).includes(String(input.category || ''))
    ? String(input.category) as TicketCategory
    : guessCategory(`${subject} ${summary}`);
  const priority = ['low', 'normal', 'high'].includes(String(input.priority || ''))
    ? String(input.priority)
    : 'normal';

  // Where the customer stands, captured at hand-off: the admin drives to the
  // machine named here even if the phone has moved since.
  const clientIp = String(thread?.client_ip || '');
  const address = clientIp || (String(thread?.mac || '').indexOf('ip:') === 0 ? String(thread.mac).slice(3) : '');
  const vendo = vendoForClient(address, Number(thread?.router_id) || 0);
  // The roster names an AirCoins machine as `aircoins:<id>`; a legacy line has
  // only an address, so it keeps a name and no device id.
  const vendoValue = String(vendo?.value || '');
  const vendoDeviceId = vendoValue.indexOf('aircoins:') === 0 ? parseInt(vendoValue.slice(9), 10) || 0 : 0;

  const info = db.prepare(
    `INSERT INTO support_tickets
       (thread_id, router_id, mac, client_ip, vendo_device_id, vendo_name, subject, summary,
        category, priority, status, opened_by, assigned_to, reopened_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
  ).run(
    threadId,
    Number(thread?.router_id) || 0,
    String(thread?.mac || ''),
    clientIp,
    vendoDeviceId,
    String(vendo?.name || ''),
    subject,
    summary,
    category,
    priority,
    String(input.openedBy || 'bot'),
    String(input.assignedTo || ''),
    Number(previous?.id || 0),
  );
  const id = Number(info.lastInsertRowid);

  event(id, '', 'open', String(input.openedBy || 'bot'), subject);
  if (split) {
    event(existing.id, existing.status, existing.status, 'system', `separate problem - opened report #${id}`);
  }
  applyThreadState(threadId, 'open');
  postThreadMessage(
    threadId,
    split ? render('open_split', { id, previous: existing.id }) : render('open', { id }),
    { ticket: id, ticketStatus: 'open' },
  );
  console.log(`support-ticket: opened #${id} for thread ${threadId} (${subject})`);
  return { ticket: row(id), created: true };
}

/**
 * A customer message that arrived while the report is open.
 *
 * The text is kept on the report so the admin reads the whole complaint in one
 * place; the summary keeps its newest lines when it overflows.
 */
export function appendCustomerMessage(ticketId: number, text: string): void {
  const db = getDb();
  const id = Number(ticketId);
  const body = String(text || '').trim();
  if (!Number.isFinite(id) || id <= 0 || !body) return;
  const current = db.prepare('SELECT summary FROM support_tickets WHERE id = ?').get(id) as any;
  if (!current) return;
  db.prepare(
    "UPDATE support_tickets SET summary = ?, updated_at = datetime('now') WHERE id = ?",
  ).run(appendSummary(current.summary, `- ${body.slice(0, 300)}`), id);
  event(id, '', '', 'system', `customer wrote: ${body.slice(0, 220)}`);
}

/**
 * Remember the question "same report, or a new problem?" and the text it is
 * about.
 *
 * This is the point of the whole exchange: a customer's message is NOT added
 * to the report by itself. It waits here, and setTicketLinkQuestion() is what
 * the responder calls right after it asks - so the admin can see the question
 * on the timeline, and a restart still knows what is pending.
 */
export function setTicketLinkQuestion(ticketId: number, pendingText: string): void {
  const db = getDb();
  const id = Number(ticketId);
  if (!Number.isFinite(id) || id <= 0) return;
  const pending = String(pendingText || '').trim().slice(-MAX_PENDING_CHARS);
  db.prepare(
    "UPDATE support_tickets SET awaiting_link = 1, pending_text = ?, updated_at = datetime('now') WHERE id = ?",
  ).run(pending, id);
  event(id, '', '', 'bot', 'asked the customer: is this still this report, or a new problem?');
}

/** The customer answered (or the report moved on): the pending text is settled. */
export function clearTicketLinkQuestion(ticketId: number, note = ''): void {
  const db = getDb();
  const id = Number(ticketId);
  if (!Number.isFinite(id) || id <= 0) return;
  const current = db.prepare('SELECT awaiting_link FROM support_tickets WHERE id = ?').get(id) as any;
  if (!current) return;
  db.prepare("UPDATE support_tickets SET awaiting_link = 0, pending_text = '' WHERE id = ?").run(id);
  if (note) event(id, '', '', 'system', note);
}

/** An internal remark: staff only, never spoken into the conversation. */
export function addTicketNote(ticketId: number, note: string, actor = 'admin'): boolean {
  const db = getDb();
  const id = Number(ticketId);
  const text = String(note || '').trim();
  if (!Number.isFinite(id) || id <= 0 || !text) return false;
  const exists = db.prepare('SELECT id FROM support_tickets WHERE id = ?').get(id);
  if (!exists) return false;
  event(id, '', '', String(actor || 'admin'), text);
  db.prepare("UPDATE support_tickets SET updated_at = datetime('now') WHERE id = ?").run(id);
  return true;
}

export interface StatusChange {
  resolution?: string;
  note?: string;
  actor?: string;
  assignedTo?: string;
}

export interface StatusResult {
  ok: boolean;
  ticket?: any;
  /** The message the customer was just sent, for the panel's own confirmation. */
  message?: string;
  error?: string;
  reason?: string;
}

/**
 * Move a report to its next status, once.
 *
 * The transition is validated here (a resolved report cannot go back to
 * working - the customer opens a new one), the event is written, the customer
 * is told in the shop's own words, and the thread ownership follows the status.
 */
export function setTicketStatus(ticketId: number, next: string, change: StatusChange = {}): StatusResult {
  const db = getDb();
  const id = Number(ticketId);
  const ticket = Number.isFinite(id) && id > 0 ? row(id) : null;
  if (!ticket) return { ok: false, error: 'not-found', reason: 'Report not found' };

  const status = String(next || '').trim().toLowerCase() as TicketStatus;
  if (!status) {
    // A missing status is a caller mistake, not an unknown one - say what the
    // report actually accepts instead of `Unknown report status ""`.
    return { ok: false, error: 'bad-status', reason: 'Pick a status for the report: working, waiting_customer, resolved or closed' };
  }
  if (!(TICKET_STATUSES as string[]).includes(status)) {
    return { ok: false, error: 'bad-status', reason: `Unknown report status "${next}"` };
  }

  const current = String(ticket.status || 'open') as TicketStatus;
  // Clicking the status a report already has is a no-op, not an error: a slow
  // double click must not look like an illegal transition.
  if (current === status) return { ok: true, ticket };

  if (!TRANSITIONS[current].includes(status)) {
    return {
      ok: false,
      error: 'illegal-transition',
      reason: `A ${current} report cannot become ${status}`,
    };
  }

  const resolution = String(change.resolution || '').trim().slice(0, 1000);
  if (status === 'resolved' && !resolution) {
    return {
      ok: false,
      error: 'resolution-required',
      reason: 'Write what was done for the customer before resolving this report',
    };
  }
  const note = String(change.note || '').trim().slice(0, 1000);
  const actor = String(change.actor || 'admin').slice(0, 60);
  const assignedTo = String(change.assignedTo || '').trim().slice(0, 60);

  db.prepare(
    `UPDATE support_tickets
     SET status = ?,
         resolution = CASE WHEN ? <> '' THEN ? ELSE resolution END,
         resolved_at = CASE WHEN ? = 'resolved' THEN datetime('now') ELSE resolved_at END,
         assigned_to = CASE WHEN ? <> '' THEN ? ELSE assigned_to END,
         -- The admin's move settles any "same report or a new problem?"
         -- question the responder had left pending.
         awaiting_link = 0,
         pending_text = '',
         updated_at = datetime('now')
     WHERE id = ?`,
  ).run(status, resolution, resolution, status, assignedTo, assignedTo, ticket.id);

  event(ticket.id, current, status, actor, note || resolution);

  // The conversation follows the report, before the message is posted so the
  // customer's next message is read in the right mode.
  applyThreadState(Number(ticket.thread_id) || 0, status);

  const updated = row(ticket.id);
  let body = '';
  if (status === 'waiting_customer') {
    body = note
      ? render('waiting_customer_note', { id: ticket.id, note })
      : render('waiting_customer', { id: ticket.id });
  } else if (status === 'resolved') {
    body = render('resolved', { id: ticket.id, resolution });
  } else if (status === 'closed') {
    body = render('closed', { id: ticket.id });
  } else if (status === 'working') {
    // Answering the admin's question is a different sentence from starting work.
    body = current === 'waiting_customer'
      ? render('working_again', { id: ticket.id })
      : render('working', { id: ticket.id });
  }

  if (body) postThreadMessage(ticket.thread_id, body, { ticket: ticket.id, ticketStatus: status });
  console.log(`support-ticket: #${ticket.id} ${current} -> ${status} by ${actor}`);
  return { ok: true, ticket: updated || ticket, message: body };
}

/**
 * "Anong balita?" - a status question, as opposed to new information.
 *
 * Only asks about the report belong here. "Ano na" alone is a status ask; a
 * message that also brings details ("ano na po, nagbayad ako kanina") is
 * treated as information, which is the safer reading: it lands on the report.
 */
const STATUS_ASKS: RegExp[] = [
  /\b(update|status|balita|progress)\b/i,
  /\b(kamusta|kumusta|musta)\b/i,
  /\bfollow[\s-]?up\b/i,
  /\bmay\s+(na\s+)?(sagot|update|balita)\b/i,
  /\bsagot\s+na\b/i,
  /\bano\s+na\s+(po|ba|kaya)?\s*\??$/i,
];

export function looksLikeStatusAsk(text: string): boolean {
  const value = String(text || '').trim();
  if (!value) return false;
  return STATUS_ASKS.some((pattern) => pattern.test(value));
}

/**
 * "That is a separate problem" - checked before the same-report words, because
 * a customer who says "bago po ito" often mentions the old report in the same
 * breath.
 */
const NEW_PROBLEM: RegExp[] = [
  /\bbagong\s+(problema|reklamo|isyu|report)\b/i,
  /\b(bago|panibago)\s+(po\s+)?(ito|iyan|iyon|yan|yon|itong|iyong)\b/i,
  /\b(iba|ibang|panibagong)\s+(problema|reklamo|isyu|machine|vendo|account)\b/i,
  /\b(new|another|different|separate)\s+(problem|issue|complaint|one)\b/i,
  /\bnot\s+(the\s+)?same\b/i,
  /\bhindi\s+(po\s+)?(ito|iyan|iyon|yan|yon)\s+(tungkol|about)\b/i,
];

/** "Still the same report" - a yes, or the problem is unchanged. */
const SAME_PROBLEM: RegExp[] = [
  /\b(still the same|about the same|same problem)\b/i,
  /\b(same|pareho|parehas)\b/i,
  /\b(ito|iyon|iyan|yun|yon)\s+pa\s+rin\b/i,
  /\btungkol\s+pa\s+rin\b/i,
  /\bpa\s+rin\s+(po\s+)?(ito|iyon|iyan|yun|yon)\b/i,
  /^\s*(oo|opo|yes|yep|yeah|sige|ok|okay|tama|correct)\b/i,
  /\b(hindi|wala)\s+pa\s+(po\s+)?(na)?(ayos|gumagana|ok)\b/i,
];

export function looksLikeNewProblem(text: string): boolean {
  const value = String(text || '').trim();
  if (!value) return false;
  return NEW_PROBLEM.some((pattern) => pattern.test(value));
}

export function looksLikeSameProblem(text: string): boolean {
  const value = String(text || '').trim();
  if (!value) return false;
  if (looksLikeNewProblem(value)) return false;
  return SAME_PROBLEM.some((pattern) => pattern.test(value));
}
