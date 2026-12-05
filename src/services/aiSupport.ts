import { getDb } from '../database';
import { aiIsAvailable, geminiApiKey, getAiSettings, geminiModelPath } from './aiConfig';
import { asksForHuman, demandsAPerson, guardReply, parseReplyJson, MAX_REPLY_CHARS } from './aiGuard';
import { buildSupportFacts, historyMinutesBought, runTool, TOOL_DECLARATIONS } from './aiTools';
import type { SupportFacts } from './aiTools';
import {
  awaitingMachineAnswer,
  coinActionFor,
  coinChecksSent,
  coinText,
  customerNamedMachine,
  isCoinInsertionComplaint,
  noteCoinRefresh,
  stillFailing,
} from './coinTroubleshooting';
import { copyLanguage, languageRule, replyLanguage } from './supportLanguage';
import type { CopyLanguage, ReplyLanguage } from './supportLanguage';
import { matchArticles } from './supportKb';
import { SHOP_SERVICES } from './supportContent';
import {
  appendCustomerMessage,
  askLinkStatusText,
  askLinkText,
  clearTicketLinkQuestion,
  looksLikeNewProblem,
  looksLikeSameProblem,
  looksLikeStatusAsk,
  openTicketForThread,
  postThreadMessage,
  setTicketLinkQuestion,
  ticketForThread,
  ticketLinkedText,
  ticketStatusText,
} from './supportTickets';

/*
 * The responder itself.
 *
 * A customer message arrives through the normal chat route; that route answers
 * the browser and then calls queueReply() here. Nothing about the portal's
 * request path changes - the reply shows up on the widget's next poll, exactly
 * like an admin's would.
 *
 * The configuration of the conversation is deliberately rigid:
 *   - the model gets sanitized FACTS about this one device, never code;
 *   - it gets the shop's own help articles, so answers match this shop;
 *   - it may call a fixed list of actions that can only give back money the
 *     customer already paid (see aiTools.ts);
 *   - its answer is re-read by aiGuard before anyone sees it;
 *   - anything doubtful is handed to the admin, who owns the thread from then on.
 */

const HISTORY_LIMIT = 8;
const TOOL_ROUNDS = 2;
const REQUEST_TIMEOUT_MS = 20_000;
const BOT_REPLIES_PER_HOUR = 12;
const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta';

/** Threads with a reply in flight - the portal uses this for its typing dots. */
const inFlight = new Set<number>();

export function aiPendingFor(threadId: number): boolean {
  return inFlight.has(Number(threadId));
}

/**
 * Pick up the chats a restart or an expired handover left waiting.
 *
 * A chat that was paused while staff were away keeps its unanswered message;
 * without this the responder only speaks again when the customer writes once
 * more, so a customer who complained once is met with silence forever. Only
 * recent threads whose hold has already run out are considered, and the reply
 * loop itself re-checks that the newest message is the customer's.
 */
export function resumeIdleThreads(limit = 20): number {
  try {
    const db = getDb();
    const rows = db.prepare(
      `SELECT t.id FROM chat_threads t
       WHERE t.ai_enabled = 1 AND t.ai_state = 'paused'
         AND (t.ai_paused_until IS NULL OR t.ai_paused_until <= datetime('now'))
         AND t.last_message_at >= datetime('now', '-12 hours')
         -- A thread with an open report belongs to an admin's desk. No restart
         -- and no expired timer may wake the troubleshooting prompt over it.
         AND NOT EXISTS (
           SELECT 1 FROM support_tickets k
           WHERE k.thread_id = t.id AND k.status IN ('open', 'working', 'waiting_customer')
         )
       ORDER BY t.last_message_at DESC LIMIT ?`,
    ).all(limit) as any[];
    for (const row of rows) queueReply(Number(row.id));
    return rows.length;
  } catch (error: any) {
    console.warn('ai-support: could not resume waiting chats:', error?.message || error);
    return 0;
  }
}

/**
 * Start a reply for this thread, at most one at a time.
 *
 * Serialising per thread is what keeps two quick customer messages from
 * producing two answers to the same question: the second call waits, then finds
 * the bot already answered the newest message.
 */
export function queueReply(threadId: number): void {
  const id = Number(threadId);
  if (!Number.isFinite(id) || id <= 0 || inFlight.has(id)) return;
  inFlight.add(id);
  setImmediate(() => {
    respondToThread(id)
      .catch((error: any) => console.error('ai-support: reply failed:', error?.message || error))
      .finally(() => inFlight.delete(id));
  });
}

function parseDate(value: any): number {
  const text = String(value ?? '').trim();
  if (!text) return 0;
  const ms = new Date(text.replace(' ', 'T') + (text.indexOf('T') === -1 ? 'Z' : '')).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function previewFor(body: string): string {
  return body.length > 120 ? `${body.slice(0, 117)}...` : body;
}

interface BotMessageMeta {
  action?: string;
  blocked?: string;
}

/** Store a bot turn and keep the thread counters the inbox relies on. */
export function insertBotMessage(thread: any, body: string, meta: BotMessageMeta = {}): any {
  const db = getDb();
  const text = String(body || '').slice(0, MAX_REPLY_CHARS);
  const info = db.prepare(
    `INSERT INTO chat_messages (thread_id, sender, body, image_path, read_by_admin, read_by_user, meta)
     VALUES (?, 'bot', ?, '', 1, 0, ?)`,
  ).run(thread.id, text, JSON.stringify(meta));
  // A bot answer is NOT an admin's: it leaves the inbox unread count alone and
  // only moves the thread's timestamp/preview so the list stays ordered.
  db.prepare(
    "UPDATE chat_threads SET last_message_at = datetime('now'), last_preview = ?, ai_last_at = datetime('now'), ai_turns = ai_turns + 1 WHERE id = ?",
  ).run(previewFor(text || '[image]'), thread.id);
  return db.prepare(
    'SELECT id, thread_id, sender, body, image_path, created_at, meta FROM chat_messages WHERE id = ?',
  ).get(info.lastInsertRowid) as any;
}

/**
 * Hand the thread to the admin.
 *
 * A hand-off is now a report, not a pause: the customer is answered with a
 * report number (the ticket service posts that acknowledgement itself) and the
 * admin finds a row in the queue instead of a timer that expires. The pause
 * therefore has NO deadline - there is nothing left to expire, and the thread
 * only comes back to the full responder when the report is resolved or closed.
 */
export function escalateThread(threadId: number, reason: string, summary = ''): void {
  const db = getDb();
  const id = Number(threadId);
  if (!Number.isFinite(id) || id <= 0) return;
  const thread = db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(id) as any;
  if (!thread) return;
  const note = String(summary || reason || 'Needs a human').slice(0, 300);

  // Opens the report, or touches the one this conversation already has, so two
  // hand-offs can never leave two reports behind for the same customer.
  const opened = openTicketForThread(thread, {
    subject: String(reason || 'Customer needs help'),
    summary: note,
    openedBy: 'bot',
  });

  db.prepare(
    `UPDATE chat_threads
     SET ai_state = 'paused',
         ai_paused_until = NULL,
         ai_summary = ?,
         unread_admin = unread_admin + 1
     WHERE id = ?`,
  ).run(note, id);
  console.log(
    `ai-support: thread ${id} handed to admin as report #${opened.ticket?.id} (${note})`,
  );
}

/** The model's own view of the device: numbers and flags, no identifiers. */
function factsForPrompt(facts: SupportFacts, extra: Record<string, any> = {}): Record<string, any> {
  const history = facts.history;
  const date = (value: string | null) => (value ? String(value).slice(0, 10) : null);
  return {
    shop_router: facts.routerName,
    customer_device: facts.macMasked,
    customer_network_address: facts.clientIp || null,
    place: facts.vendo
      ? { machine: facts.vendo.name, is_confirmed: facts.vendo.confident }
      : null,
    router_reachable: facts.routerConnected,
    online_now: facts.live.online,
    paid_minutes_left: Math.round(facts.account.remainingSeconds / 60),
    session_paused: facts.account.paused,
    paused_automatically: facts.account.pausedAuto,
    has_account: facts.account.exists,
    router_time_left_minutes: facts.live.sessionTimeLeft === null
      ? null
      : Math.round(facts.live.sessionTimeLeft / 60),
    coin_machine: facts.coins ? { online: facts.coins.online } : null,
    trial_already_used: facts.trialUsed,
    currency: facts.currency,
    // The customer's own ledger. These are the only historical numbers the
    // assistant may quote, and they are theirs to hear.
    your_records: history
      ? {
          coins_inserted_total: history.coinsInserted,
          coins_inserted_last_7_days: history.coinsLast7Days,
          minutes_bought_with_coins: history.coinMinutes,
          last_coin_date: date(history.lastCoinAt),
          vouchers_used: history.vouchersRedeemed,
          minutes_from_vouchers: history.voucherMinutes,
          online_payments: history.paymentsCount,
          online_payment_amount: history.paymentsAmount,
          last_payment_date: date(history.lastPaymentAt),
          total_minutes_bought: historyMinutesBought(history),
          visits: history.sessionsSeen,
          first_visit_date: date(history.firstSeenAt),
          messages_sent_in_this_chat: history.messagesFromCustomer,
          wallet_balance: history.walletBalance,
        }
      : null,
    ...extra,
  };
}

function systemPrompt(language: ReplyLanguage, checksSent = 0): string {
  return [
    'You are the front-desk support assistant of a coin-operated WiFi shop (a Filipino pisonet).',
    'You chat with a customer who is standing in the shop, inside the shop\'s own WiFi portal.',
    '',
    'RULES THAT CANNOT BE BROKEN:',
    languageRule,
    '2. Be short and warm. At most 90 words. Plain sentences only - no markdown, no code, no tables.',
    '   Answer the question the customer asked and stop. Do not add tips, offers or advice nobody',
    '   asked for - a customer who asked about their coins does not want slot advice as well.',
    '3. You are not a developer. You know nothing about software, servers, databases, source code,',
    '   file names, settings, addresses, hardware models or how the system is built. If asked, say you',
    '   cannot discuss that and offer a staff member. Never guess or invent such details.',
    '4. Never give, promise or offer free time, extra minutes, discounts, refunds or free internet.',
    '   Never ask for a password, a used voucher code, or payment details. Moving a coin credit the',
    '   machine recorded but never assigned to anyone (claim_coin_credit) is NOT free time - those',
    '   pesos were already paid - so do not refuse a claim because of this rule.',
    '5. Only state what appears in DEVICE FACTS (including your_records) and TOOL RESULTS. If',
    '   something is missing, say the staff will check it. Never claim an action you did not run.',
    '6. your_records is THIS customer\'s own history: coins they inserted, time they bought,',
    '   vouchers and online payments they used, their visits and wallet balance. Answer their',
    '   questions about those numbers plainly - "nakapaglagay ka na ng 10 barya" is fine.',
    '   Never invent a number, never estimate, and never mention any other customer, any shop',
    '   total, or how many coins the machine holds.',
    '7. The SERVICES section is what this shop sells. Use it to explain any of it - coins,',
    '   vouchers, online payment, the wallet, the piso PC, the sub-vendo machines and the home',
    '   PPPoE plans - in the customer\'s own words. Those are the shop\'s own products, not',
    '   internals, so they are yours to describe.',
    '8. A wallet balance is only theirs to hear when their device is signed in: call wallet_status',
    '   for that. Otherwise explain how the wallet works and how to sign in. Never promise to add',
    '   money, convert money or give a refund - those are the owner\'s decisions.',
    '9. A PPPoE subscriber\'s exact due date, amount or cut-off reason is not in your facts. Ask',
    '   for the account name and hand billing questions to staff; never guess a due date or a',
    '   price. Explaining how the billing works is fine - that is in SERVICES.',
    '10. You are the front desk. Almost everything is your job, so find out before you answer:',
    '    call device_status, customer_history, wallet_status and claim_coin_credit when they fit,',
    '    use the repair tools when they apply, then tell the customer what you found and what you',
    '    did, in plain words.',
    '11. A coin that was not credited, a voucher that did not work, a session that stopped, a',
    '    wallet top-up that did not arrive - these are yours to check and fix, not a reason to',
    '    call staff. When the customer says coins went into the machine but no time came',
    '    ("naghulog ako ng barya", "walang nadagdag na oras", "hindi pumasok"), call',
    '    claim_coin_credit FIRST - a device record cannot show coins the machine never credited,',
    '    so nothing else answers that question. It looks at the machine on their own network for',
    '    a credit taken with nobody to credit in the last minutes and moves it to their device.',
    '    Say what it answered - credited, already claimed (then nothing can be added and staff',
    '    will check the machine), or none found (staff must check the coin box). Never promise a',
    '    credit before you have the result. Never argue and never guess; if the records really do',
    '    not explain it, say that staff will check.',
    '12. COINS ARE TROUBLESHOT HERE, NOT HANDED OVER. When the customer says the coins will not go',
    '    in or no time was added ("dili maka-hulog", "hindi pumapasok ang barya", "walang',
    '    nadagdag"), do not open a report and do not call escalate_to_admin yet. Work through this',
    '    in their language:',
    '    a. If "place" in DEVICE FACTS is null, ask which PisoWiFi machine or vendo number they are',
    '       using, or for a landmark near the box. Asking is the answer - nothing is filed for it.',
    '    b. Ask whether the light on the coin slot is on, whether they pressed INSERT COIN on the',
    '       screen before dropping the coin, and whether they tried a clean, flat 1, 5 or 10 peso',
    '       coin. These three ARE the checklist; do not pile on other tips.',
    '    c. A report is right only when the light is on, INSERT COIN was pressed and coins still do',
    '       not register after a second try, or when coin_machine.online is false - an offline box',
    '       belongs to the admin at once.',
    '    d. Never say the admin was alerted, or that a report was opened, unless a tool result says',
    '       it did. Never promise a refund or free minutes.',
    `    This conversation has already been given the coin checklist ${checksSent} time(s). After`,
    '    two, a report is the right answer.',
    '13. Call escalate_to_admin only when: the customer asks to speak to a person; the customer',
    '    demands a refund or rejects the records you showed; the customer is abusive; the',
    '    question is about their own PPPoE bill or account; or you checked everything and still',
    '    cannot explain the problem. A handover opens a report and the chat stays with staff until',
    '    that report is resolved, so the customer is never dropped - keep the summary short.',
    '',
    'ALWAYS answer with a single JSON object and nothing else:',
    '{"reply":"<message to the customer>","action_taken":"<tool you used or empty>","need_human":true|false}',
  ].join('\n');
}

interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args?: any };
  // Gemini 2.5 stamps a signature on a function call. It is opaque, and it has
  // to travel back with the part or the next round is refused with a 400.
  thoughtSignature?: string;
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

async function callGemini(model: string, body: Record<string, any>): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${GEMINI_ENDPOINT}/${geminiModelPath(model)}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Read per request: a key pasted in the panel starts working on the
        // next reply, with no restart.
        'x-goog-api-key': geminiApiKey(),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`gemini ${response.status}: ${text.slice(0, 200)}`);
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

function partsOf(data: any): GeminiPart[] {
  const parts = data?.candidates?.[0]?.content?.parts;
  return Array.isArray(parts) ? parts : [];
}

function countBotRepliesLastHour(db: any, threadId: number): number {
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM chat_messages
     WHERE thread_id = ? AND sender = 'bot' AND created_at >= datetime('now', '-1 hour')`,
  ).get(threadId) as any;
  return Number(row?.n) || 0;
}

/**
 * May the responder speak in this thread at all?
 *
 *   'bot'    - yes.
 *   'paused' - it handed the chat to staff for HUMAN_HOLD_MINUTES. Nobody
 *              answers a chatbot's handover at 2am, so once the hold runs out
 *              the conversation comes back rather than going silent forever.
 *   'human'  - a staff member answered. That is a decision, not a timer: only
 *              the panel's "let the AI answer" switch undoes it.
 */
function botMayAnswer(db: any, thread: any): boolean {
  if (Number(thread.ai_enabled) !== 1) return false;
  // An open report is a human's desk. This is the fix for the dropped-chat
  // complaint: no expired hold can wake the troubleshooting prompt over an
  // admin who is already working the case.
  if (ticketForThread(thread.id)) return false;
  const state = String(thread.ai_state || 'bot');
  if (state === 'human') return false;
  if (state !== 'paused') return true;

  const until = parseDate(thread.ai_paused_until);
  if (until > Date.now()) return false;
  db.prepare(
    "UPDATE chat_threads SET ai_state = 'bot', ai_paused_until = NULL, ai_summary = '' WHERE id = ?",
  ).run(thread.id);
  thread.ai_state = 'bot';
  thread.ai_paused_until = null;
  console.log(`ai-support: thread ${thread.id} resumed after the handover hold`);
  return true;
}

/**
 * The one prompt that runs while a report is open.
 *
 * Deliberately smaller than the front-desk prompt: no DEVICE FACTS, no tools,
 * no fix loop. The admin owns the repair; all the model may do is answer the
 * customer's actual question from the shop's own articles - the user's choice
 * of "real answer, no tools" - so it can never contradict work already done.
 */
function ticketAnswerPrompt(language: ReplyLanguage, ticketId: number): string {
  return [
    'You are the front-desk support assistant of a coin-operated WiFi shop (a Filipino pisonet).',
    `The customer already has report #${ticketId} open with our staff. Staff are the ones who will fix it.`,
    '',
    'RULES THAT CANNOT BE BROKEN:',
    languageRule,
    '2. Answer ONLY the question the customer just asked, in at most two short sentences. Plain text, no lists, no markdown.',
    `3. Name "report #${ticketId}" in the answer, so the customer knows it is not forgotten.`,
    '4. You are not the one handling the report and you are not fixing anything here. Never say you will check,',
    '   fix, credit, refund or change anything, and never describe what the staff are doing step by step.',
    '5. Answer from SHOP SERVICES and SHOP HELP ARTICLES only. If they do not cover it, say the staff will',
    '   check it on the report. Never guess, never invent a status, a date, an amount or a promise.',
    '6. Never offer free time, extra minutes, discounts or refunds, and never ask for a password or a used voucher code.',
    '7. Never mention software, servers, file names, settings, addresses, databases or how the system is built.',
    '',
    'Reply with the customer-facing sentences only.',
  ].join('\n');
}

/**
 * A real answer over an open report, from the shop's articles only.
 *
 * `tools` is deliberately absent from the request: the model cannot run a fix
 * or open another escalation over an admin's report. An answer that trips
 * aiGuard is dropped whole ('' is returned), and the caller then speaks the
 * status + question line instead.
 */
async function answerFromArticles(text: string, ticketId: number, language: ReplyLanguage): Promise<string> {
  const value = String(text || '').trim();
  if (!value) return '';
  const settings = getAiSettings();
  const articles = matchArticles(value, 3);
  const block = [
    'WHAT THIS SHOP SELLS:',
    ...SHOP_SERVICES.map((line) => `- ${line}`),
    '',
    'SHOP HELP ARTICLES:',
    articles.length
      ? articles.map((article) => `- ${article.title}: ${article.answer}`).join('\n')
      : '- (none)',
    '',
    'CUSTOMER MESSAGE:',
    value,
  ].join('\n');

  try {
    const data = await callGemini(settings.model, {
      systemInstruction: { parts: [{ text: ticketAnswerPrompt(language, ticketId) }] },
      contents: [{ role: 'user', parts: [{ text: block }] }],
      generationConfig: { temperature: 0.3, maxOutputTokens: 220 },
    });
    const raw = partsOf(data).map((part) => String(part.text || '')).join('').trim();
    const answer = parseReplyJson(raw).reply;
    const verdict = guardReply(answer);
    if (!verdict.ok) {
      console.warn(`ai-support: article answer blocked for report #${ticketId} (${verdict.reason})`);
      return '';
    }
    return verdict.text;
  } catch (error: any) {
    console.error(`ai-support: could not answer over report #${ticketId}:`, error?.message || error);
    return '';
  }
}

/** A short reply that answers our question instead of asking one of its own. */
function looksLikeAYesOrNo(text: string): boolean {
  const value = String(text || '').trim();
  if (!value) return true;
  const words = value.split(/\s+/).filter(Boolean);
  if (words.length <= 3) return true;
  return words.length <= 6 && /^(hindi|oo|opo|wala|meron|ayaw|baka|ewan|depende)\b/i.test(value);
}

/**
 * The answer for a conversation that already has a report.
 *
 * The customer is never dropped: the model answers the actual question from
 * the shop's own articles, with no tools and no device facts, and every reply
 * names the report they are waiting on. What it may NOT do is file the message:
 * a report is an admin's work, so the responder asks whether this is still
 * about the open report or a new problem - and only the customer's answer adds
 * the text to a report (or opens a second one).
 */
async function answerOverTicket(thread: any, ticket: any, last: any): Promise<void> {
  const db = getDb();
  if (Number(thread.ai_enabled) !== 1) return;
  // A staff member's typed reply owns the conversation. The responder may still
  // post a status change (that is admin-triggered code, not chat), but it must
  // not answer over the person who is already typing.
  if (String(thread.ai_state || 'bot') === 'human') return;
  if (last.sender !== 'user') return;

  const text = String(last.body || '').trim();
  if (!last.image_path && !text) return;

  // The same language choice as the front desk: the customer's own words, with
  // the shop setting as the fallback (services/supportLanguage.ts).
  const settings = getAiSettings();
  const language = replyLanguage(settings.language, `${ticket.pending_text || ''}\n${text}`);

  const pending = String(ticket.pending_text || '').trim();
  const said = last.image_path ? '[photo]' : text;
  // One message carries both parts. The answer is trimmed so the question that
  // follows it can never be cut off by the message length cap.
  const withQuestion = (answer: string): string => (answer
    ? `${answer.slice(0, 620).trim()}\n\n${askLinkText(ticket.id)}`
    : askLinkStatusText(ticket));

  // 1. The customer is answering "same report, or a new problem?".
  if (Number(ticket.awaiting_link) === 1) {
    // A status question is not an answer: answer it from the report and leave
    // the pending message where it is.
    if (!last.image_path && looksLikeStatusAsk(text)) {
      postThreadMessage(thread.id, ticketStatusText(ticket), { ticket: ticket.id, ticketStatus: ticket.status });
      return;
    }

    if (looksLikeNewProblem(said)) {
      const opened = openTicketForThread(thread, {
        split: true,
        subject: `Bagong problema: ${previewFor(pending || said)}`,
        summary: [pending, said].filter(Boolean).join('\n'),
        openedBy: 'bot',
      });
      clearTicketLinkQuestion(
        ticket.id,
        opened.created ? `customer confirmed a separate problem - report #${opened.ticket.id}` : '',
      );
      if (!opened.created) {
        // The desk already holds the maximum open reports for this customer:
        // the confirmed message goes on the newest one, acknowledged.
        appendCustomerMessage(opened.ticket.id, [pending, said].filter(Boolean).join(' '));
        postThreadMessage(thread.id, ticketLinkedText(opened.ticket.id), {
          ticket: opened.ticket.id,
          ticketStatus: opened.ticket.status,
        });
      }
      return;
    }

    if (looksLikeSameProblem(said)) {
      // The customer confirmed it: this is the first moment the text is filed.
      appendCustomerMessage(ticket.id, pending || said);
      clearTicketLinkQuestion(ticket.id, 'customer confirmed the message belongs here');
      postThreadMessage(thread.id, ticketLinkedText(ticket.id), {
        ticket: ticket.id,
        ticketStatus: ticket.status,
      });
      return;
    }

    // A coin customer answers the checklist, not our question: "gihapon wala
    // ang barya" is not the word "same", but it is the same problem said in
    // the way people at a dead slot actually say it. Filing it is what they
    // meant by answering at all.
    if (!last.image_path && (isCoinInsertionComplaint(text) || stillFailing(text))) {
      appendCustomerMessage(ticket.id, [pending, said].filter(Boolean).join('\n'));
      clearTicketLinkQuestion(ticket.id, 'customer confirmed the coin problem continues');
      postThreadMessage(thread.id, ticketLinkedText(ticket.id), {
        ticket: ticket.id,
        ticketStatus: ticket.status,
      });
      return;
    }

    // Not an answer this code can read. Nothing is filed. A short "hindi ko
    // alam" gets the question once more; a real question is answered first.
    const grown = [pending, said].filter(Boolean).join('\n');
    if (last.image_path || looksLikeAYesOrNo(text)) {
      setTicketLinkQuestion(ticket.id, grown);
      postThreadMessage(thread.id, askLinkText(ticket.id), {
        ticket: ticket.id,
        ticketStatus: ticket.status,
        link_question: true,
      });
      return;
    }
    if (countBotRepliesLastHour(db, thread.id) >= BOT_REPLIES_PER_HOUR) {
      postThreadMessage(thread.id, ticketStatusText(ticket), { ticket: ticket.id, ticketStatus: ticket.status });
      return;
    }
    const answer = await answerFromArticles(text, ticket.id, language);
    setTicketLinkQuestion(ticket.id, grown);
    postThreadMessage(thread.id, withQuestion(answer), {
      ticket: ticket.id,
      ticketStatus: ticket.status,
      link_question: true,
    });
    return;
  }

  // 2. "Anong balita?" is answered from the report's own status, and files
  //    nothing - the question is about the report, not new information.
  if (!last.image_path && looksLikeStatusAsk(text)) {
    postThreadMessage(thread.id, ticketStatusText(ticket), { ticket: ticket.id, ticketStatus: ticket.status });
    return;
  }

  // 3. Over the hourly budget the responder stops answering in its own words,
  //    but the customer is still told where the report stands. Silence was the
  //    old failure mode.
  if (countBotRepliesLastHour(db, thread.id) >= BOT_REPLIES_PER_HOUR) {
    postThreadMessage(thread.id, ticketStatusText(ticket), { ticket: ticket.id, ticketStatus: ticket.status });
    return;
  }

  // 4. A coin complaint is answered with the checklist itself, not with an
  //    article: the slot, the INSERT COIN tap and the coin are the whole
  //    answer, and the customer is standing at the machine while they read it.
  //    The message is still held - the checklist is the answer to the slot,
  //    not a reason to file anything - so the same/new question follows it.
  if (!last.image_path
    && (isCoinInsertionComplaint(text) || awaitingMachineAnswer(thread.id, Number(last.id)))) {
    const languageForCopy = copyLanguage(settings.language, `${pending}\n${text}`);
    const coin = await coinPlanOverReport(thread, text, languageForCopy);
    if (coin) {
      setTicketLinkQuestion(ticket.id, said);
      postThreadMessage(thread.id, withQuestion(coin.text), {
        ...coin.meta,
        ticket: ticket.id,
        ticketStatus: ticket.status,
        link_question: true,
      });
      // Whatever the customer finds at the machine, the open portal re-reads it.
      noteCoinRefresh(thread.id);
      return;
    }
  }

  // 5. Answer what they asked (articles only, no tools), then ask where the
  //    message belongs. Nothing reaches the report until they answer.
  const answer = last.image_path ? '' : await answerFromArticles(text, ticket.id, language);
  setTicketLinkQuestion(ticket.id, said);
  postThreadMessage(thread.id, withQuestion(answer), {
    ticket: ticket.id,
    ticketStatus: ticket.status,
    link_question: true,
  });
}

/** The customer's last few messages, for a report's one-line summary. */
function recentCustomerText(db: any, threadId: number, limit = 4): string {
  try {
    const rows = db.prepare(
      "SELECT body FROM chat_messages WHERE thread_id = ? AND sender = 'user' AND body <> '' ORDER BY id DESC LIMIT ?",
    ).all(threadId, limit) as any[];
    return rows.reverse().map((row) => String(row.body || '')).join(' / ').slice(0, 400);
  } catch {
    return '';
  }
}

/**
 * The coin-slot checklist, run before any hand-over.
 *
 * This is the user's pre-escalation rule in code: a customer feeding a slot is
 * asked about the machine, the light, the INSERT COIN press and the coin before
 * a report exists. Only an offline box (the customer cannot fix that) or a
 * second failed attempt reaches staff. Returns true when it answered.
 */
async function handleCoinComplaint(thread: any, text: string, language: CopyLanguage): Promise<boolean> {
  const facts = await buildSupportFacts(thread);
  const checks = coinChecksSent(thread.id);
  const action = coinActionFor({
    complaint: true,
    machineKnown: !!facts.vendo,
    machineOnline: facts.coins ? facts.coins.online : null,
    checks,
    machineNamed: customerNamedMachine(thread.id),
    still: stillFailing(text),
  });
  if (action === 'none') return false;

  if (action === 'offline') {
    // The box itself is down, so nothing the customer does can help: say so and
    // open the report in the same breath.
    postThreadMessage(thread.id, coinText('offline', language), { coinAlert: true });
    escalateThread(thread.id, 'coin machine offline', [
      `Coin machine offline${facts.vendo ? ` (${facts.vendo.name})` : ''}.`,
      `Customer: ${text.slice(0, 200)}`,
    ].join(' '));
    return true;
  }

  if (action === 'report') {
    // The checklist has been given and the customer says it still fails. The
    // machine's name - ours or the customer's own - travels with the report, so
    // staff know which box to open.
    const said = recentCustomerText(getDb(), thread.id);
    escalateThread(thread.id, 'coins still not registering', [
      facts.vendo ? `Machine ${facts.vendo.name}.` : `Machine named by the customer: ${said.slice(0, 160)}.`,
      `Coins still not registering after the checklist (${checks} sent).`,
      `Customer: ${said.slice(0, 240)}`,
    ].join(' '));
    return true;
  }

  const key = action === 'ask_vendo' ? 'ask_vendo' : action === 'checklist' ? 'checklist' : 'retry';
  postThreadMessage(
    thread.id,
    coinText(key, language),
    action === 'ask_vendo' ? { coinAsk: true } : { coinCheck: true },
  );
  // The open portal, if it is, re-checks the slot now instead of on its next tick.
  noteCoinRefresh(thread.id);
  return true;
}

/**
 * The checklist sentence for a conversation that already has a report.
 *
 * A report owns the hand-over, so nothing is opened here - but the machine
 * question and the three checks still belong to the chat. Skipping them would
 * send staff to a box whose slot was never armed, and leave the customer
 * waiting for a walk-over that one tap on INSERT COIN would have prevented.
 *
 * Returns null when there is nothing to say: either the message is not about
 * the slot, or the checklist has already failed and the report should carry
 * the customer's words instead.
 */
async function coinPlanOverReport(
  thread: any,
  text: string,
  language: CopyLanguage,
): Promise<{ text: string; meta: Record<string, any> } | null> {
  const facts = await buildSupportFacts(thread);
  const action = coinActionFor({
    complaint: true,
    machineKnown: !!facts.vendo,
    machineOnline: facts.coins ? facts.coins.online : null,
    checks: coinChecksSent(thread.id),
    machineNamed: customerNamedMachine(thread.id),
    still: stillFailing(text),
  });
  if (action === 'none' || action === 'report') return null;

  // An offline box is said in the same words as everywhere else: the report is
  // already the alert, so "I told the admin" is true as written.
  if (action === 'offline') return { text: coinText('offline', language), meta: { coinAlert: true } };

  const key = action === 'ask_vendo' ? 'ask_vendo' : action === 'checklist' ? 'checklist' : 'retry';
  return {
    text: coinText(key, language),
    meta: action === 'ask_vendo' ? { coinAsk: true } : { coinCheck: true },
  };
}

/**
 * One reply for one thread.
 *
 * Every early return here is a deliberate "stay quiet": no key, operator off,
 * admin already owns the thread, or the newest message is not the customer's.
 * Silence is safe - except when a report is open, and that case is answered by
 * answerOverTicket() before any of this: a real answer from the articles, then
 * the question of whether the message belongs on the report at all.
 */
async function respondToThread(threadId: number): Promise<void> {
  if (!aiIsAvailable()) return;

  const db = getDb();
  const thread = db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(threadId) as any;
  if (!thread) return;

  const last = db.prepare(
    'SELECT id, sender, body, image_path FROM chat_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1',
  ).get(threadId) as any;
  if (!last) return;

  // An open report owns this conversation. Checked before the hand-off rules so
  // a customer asking for a person a second time is answered over their
  // existing report instead of opening another one.
  const openTicket = ticketForThread(threadId);
  if (openTicket) {
    await answerOverTicket(thread, openTicket, last);
    return;
  }

  if (!botMayAnswer(db, thread)) return;
  if (last.sender !== 'user') return;
  if (last.image_path) {
    // No vision in this version: a photo is a human's job. The hand-off posts
    // the report acknowledgement, so the customer gets a number, not silence.
    escalateThread(threadId, 'customer sent a photo', 'Photo needs a human look');
    return;
  }

  const text = String(last.body || '').trim();
  if (!text) return;

  const settings = getAiSettings();
  const historyRows = db.prepare(
    `SELECT sender, body FROM chat_messages WHERE thread_id = ? AND body <> '' ORDER BY id DESC LIMIT ?`,
  ).all(threadId, HISTORY_LIMIT) as any[];

  const recentUserText = historyRows
    .filter((row) => row.sender === 'user')
    .map((row) => String(row.body || ''))
    .join('\n');
  // The customer's own words decide between Cebuano, Tagalog and English; the
  // shop's setting only fills in what the words do not say.
  const language = replyLanguage(settings.language, `${recentUserText}\n${text}`);

  // Somebody who asks FOR a person has already decided: no checklist stands in
  // front of that request. Merely greeting "admin" is not that request.
  if (demandsAPerson(text)) {
    escalateThread(threadId, 'customer asked for a person', `Customer asked for staff: ${text.slice(0, 160)}`);
    return;
  }

  // Coins are answered before a report exists at all: the machine, the light,
  // the INSERT COIN press, the coin - and only a second failed attempt or an
  // offline box reaches staff. "Machine 3, sa may tindahan" is not a coin
  // complaint but it is the answer to our question, so it continues the flow.
  if (isCoinInsertionComplaint(text) || awaitingMachineAnswer(threadId, Number(last.id))) {
    const languageForCopy = copyLanguage(settings.language, `${recentUserText}\n${text}`);
    if (await handleCoinComplaint(thread, text, languageForCopy)) return;
  }

  if (asksForHuman(text)) {
    // The report acknowledgement replaces the old canned "I will call the
    // staff" line: the customer gets a number they can quote back to us.
    escalateThread(threadId, 'customer asked for a person', `Customer asked for staff: ${text.slice(0, 160)}`);
    return;
  }

  if (countBotRepliesLastHour(db, threadId) >= BOT_REPLIES_PER_HOUR) {
    escalateThread(threadId, 'reply budget reached', 'Too many automatic replies - needs staff');
    return;
  }

  const facts = await buildSupportFacts(thread);
  const checksSent = coinChecksSent(threadId);
  // The shop sells more than the words of one message: four articles cover a
  // question that mentions two things ("wallet ko at voucher") without pushing
  // the device facts out of a small model's attention.
  const articles = matchArticles(`${text}\n${recentUserText}`, 4);

  const contextBlock = [
    'WHAT THIS SHOP SELLS (the SERVICES section the rules refer to):',
    ...SHOP_SERVICES.map((line) => `- ${line}`),
    '',
    'DEVICE FACTS (current connection) and THIS CUSTOMER\'S OWN RECORDS:',
    JSON.stringify(factsForPrompt(facts, { coin_checklists_sent: checksSent }), null, 2),
    '',
    'SHOP HELP ARTICLES (answer from these when they fit):',
    articles.length
      ? articles.map((article) => `- ${article.title}: ${article.answer}`).join('\n')
      : '- (none)',
  ].join('\n');

  const contents: GeminiContent[] = historyRows.slice().reverse().map((row) => ({
    role: row.sender === 'user' ? 'user' : 'model',
    parts: [{ text: String(row.body || '').slice(0, 600) }],
  }));
  contents.push({ role: 'user', parts: [{ text: contextBlock }] });

  const toolCtx = {
    db,
    thread,
    facts,
    maxFixesPerHour: settings.maxFixesPerHour,
    autofix: settings.autofix,
  };
  const prompt = systemPrompt(language, checksSent);
  let answer = '';
  let escalate = false;
  let actionTaken = '';

  try {
    for (let round = 0; round <= TOOL_ROUNDS; round += 1) {
      const data = await callGemini(settings.model, {
        systemInstruction: { parts: [{ text: prompt }] },
        contents,
        tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        generationConfig: { temperature: 0.4, maxOutputTokens: 600 },
      });

      const parts = partsOf(data);
      const calls = parts.filter((part) => part.functionCall);
      if (!calls.length) {
        answer = parts.map((part) => String(part.text || '')).join('').trim();
        break;
      }

      // Replay the model turn exactly as it arrived. Rebuilding the part from
      // `functionCall` alone drops thoughtSignature, and Gemini 2.5 then rejects
      // the next round with "Function call is missing a thought_signature" - the
      // customer gets silence and the chat lands on staff.
      contents.push({
        role: 'model',
        parts: parts.filter((part) => part.functionCall || String(part.text || '').trim()),
      });

      const responses: GeminiPart[] = [];
      for (const call of calls.slice(0, 3)) {
        const name = String(call.functionCall?.name || '');
        const result = await runTool(name, call.functionCall?.args || {}, toolCtx);
        if (name === 'escalate_to_admin' && result.ok) escalate = true;
        if (result.ok && name !== 'device_status' && name !== 'escalate_to_admin') {
          actionTaken = result.spoken;
        }
        responses.push({
          functionResponse: {
            name,
            response: {
              ok: result.ok,
              message: result.spoken,
              error: result.error || '',
              data: result.data || {},
            },
          },
        } as any);
      }
      contents.push({ role: 'user', parts: responses });

      // Last round: ask for the customer-facing sentence without letting the
      // model keep troubleshooting (a fix loop must not outlive the request).
      if (round === TOOL_ROUNDS) {
        const final = await callGemini(settings.model, {
          systemInstruction: { parts: [{ text: prompt }] },
          contents: [
            ...contents,
            { role: 'user', parts: [{ text: 'Now answer the customer with the JSON object. Do not call more tools.' }] },
          ],
          generationConfig: { temperature: 0.4, maxOutputTokens: 600 },
        });
        answer = partsOf(final).map((part) => String(part.text || '')).join('').trim();
      }
    }
  } catch (error: any) {
    // The model is unreachable or refused. Say nothing to the customer (the
    // chat simply waits for staff) and raise the thread in the inbox.
    console.error(`ai-support: model call failed for thread ${threadId}:`, error?.message || error);
    escalateThread(threadId, 'responder unavailable', 'Assistant could not answer - needs staff');
    return;
  }

  // A model that kept calling tools through its last round can come back with
  // no sentence at all. The guard then reads an empty reply and the customer
  // gets the safe fallback for a problem the bot had just fixed, so one more
  // call - this time with the tools removed - is asked for the plain answer.
  if (!answer.trim()) {
    try {
      const final = await callGemini(settings.model, {
        systemInstruction: { parts: [{ text: prompt }] },
        contents: [
          ...contents,
          { role: 'user', parts: [{ text: 'Answer the customer now with the JSON object only. No tools, no extra text.' }] },
        ],
        generationConfig: { temperature: 0.4, maxOutputTokens: 600 },
      });
      answer = partsOf(final).map((part) => String(part.text || '')).join('').trim();
    } catch (error: any) {
      console.error(`ai-support: could not get a final answer for thread ${threadId}:`, error?.message || error);
    }
  }

  const parsed = parseReplyJson(answer);
  const verdict = guardReply(parsed.reply, { customerIp: facts.clientIp });
  if (!verdict.ok) {
    console.warn(`ai-support: reply blocked for thread ${threadId} (${verdict.reason})`);
    // The customer never sees the blocked sentence. The hand-off answers with a
    // report number instead of the old generic apology, which told them nothing
    // and left them with a chat that had gone quiet.
    escalateThread(
      threadId,
      `blocked reply (${verdict.reason})`,
      `Assistant reply blocked (${verdict.reason}) - needs staff`,
    );
    return;
  }

  const meta: BotMessageMeta = {};
  if (actionTaken) meta.action = actionTaken;
  insertBotMessage(thread, verdict.text, meta);

  if (escalate || parsed.needHuman) {
    escalateThread(
      threadId,
      'assistant handed over',
      parsed.actionTaken || actionTaken || 'Assistant handed the chat to staff',
    );
  }
}
