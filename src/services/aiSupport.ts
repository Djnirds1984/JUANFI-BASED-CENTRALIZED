import { getDb } from '../database';
import { aiIsAvailable, geminiApiKey, getAiSettings, geminiModelPath } from './aiConfig';
import { asksForHuman, guardReply, parseReplyJson, MAX_REPLY_CHARS, SAFE_FALLBACK_REPLY } from './aiGuard';
import { buildSupportFacts, historyMinutesBought, runTool, TOOL_DECLARATIONS } from './aiTools';
import type { SupportFacts } from './aiTools';
import { matchArticles } from './supportKb';
import { SHOP_SERVICES } from './supportContent';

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
const HUMAN_HOLD_MINUTES = 30;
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
      `SELECT id FROM chat_threads
       WHERE ai_enabled = 1 AND ai_state = 'paused'
         AND (ai_paused_until IS NULL OR ai_paused_until <= datetime('now'))
         AND last_message_at >= datetime('now', '-12 hours')
       ORDER BY last_message_at DESC LIMIT ?`,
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
 * `paused_until` matters: without it, the customer's next message would wake the
 * bot again and it would answer over the admin who is already typing.
 */
export function escalateThread(threadId: number, reason: string, summary = ''): void {
  const db = getDb();
  const id = Number(threadId);
  if (!Number.isFinite(id) || id <= 0) return;
  const note = String(summary || reason || 'Needs a human').slice(0, 300);
  db.prepare(
    `UPDATE chat_threads
     SET ai_state = 'paused',
         ai_paused_until = datetime('now', ?),
         ai_summary = ?,
         unread_admin = unread_admin + 1
     WHERE id = ?`,
  ).run(`+${HUMAN_HOLD_MINUTES} minutes`, note, id);
  console.log(`ai-support: thread ${id} handed to admin (${note})`);
}

/** The model's own view of the device: numbers and flags, no identifiers. */
function factsForPrompt(facts: SupportFacts): Record<string, any> {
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
  };
}

function systemPrompt(language: string): string {
  const languageRule = language === 'fil'
    ? '1. Always reply in Tagalog or Taglish, even if the customer writes in English.'
    : language === 'en'
      ? '1. Always reply in simple English, even if the customer writes in Tagalog.'
      : '1. Reply in the language the customer used: Tagalog or Taglish for Tagalog, English for English.';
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
    '12. Call escalate_to_admin only when: the customer asks to speak to a person; the customer',
    '    demands a refund or rejects the records you showed; the customer is abusive; the',
    '    question is about their own PPPoE bill or account; or you checked everything and still',
    '    cannot explain the problem. A handover moves the chat to staff for 30 minutes; after',
    '    that the customer is yours again, so keep the summary short.',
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
 * One reply for one thread.
 *
 * Every early return here is a deliberate "stay quiet": no key, operator off,
 * admin already owns the thread, hold still running, or the newest message is
 * not the customer's. Silence is safe - the customer is talking to a chat that
 * looks exactly like before the responder existed.
 */
async function respondToThread(threadId: number): Promise<void> {
  if (!aiIsAvailable()) return;

  const db = getDb();
  const thread = db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(threadId) as any;
  if (!thread) return;
  if (!botMayAnswer(db, thread)) return;

  const last = db.prepare(
    'SELECT id, sender, body, image_path FROM chat_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1',
  ).get(threadId) as any;
  if (!last) return;
  if (last.sender !== 'user') return;
  if (last.image_path) {
    // No vision in this version: a photo is a human's job, and saying so is
    // better than guessing at a screenshot.
    insertBotMessage(thread, 'Salamat sa picture! Ipapa-check ko ito sa staff namin, hintay lang po ng sagot dito.', { action: 'escalate' });
    escalateThread(threadId, 'customer sent a photo', 'Photo needs a human look');
    return;
  }

  const text = String(last.body || '').trim();
  if (!text) return;

  if (asksForHuman(text)) {
    insertBotMessage(thread, 'Sige po, tatawagin ko na ang staff namin. Hintay lang po dito sa chat, sasagot sila agad.', { action: 'escalate' });
    escalateThread(threadId, 'customer asked for a person', 'Customer asked for staff');
    return;
  }

  if (countBotRepliesLastHour(db, threadId) >= BOT_REPLIES_PER_HOUR) {
    escalateThread(threadId, 'reply budget reached', 'Too many automatic replies - needs staff');
    return;
  }

  const settings = getAiSettings();
  const facts = await buildSupportFacts(thread);
  const historyRows = db.prepare(
    `SELECT sender, body FROM chat_messages WHERE thread_id = ? AND body <> '' ORDER BY id DESC LIMIT ?`,
  ).all(threadId, HISTORY_LIMIT) as any[];

  const recentUserText = historyRows
    .filter((row) => row.sender === 'user')
    .map((row) => String(row.body || ''))
    .join('\n');
  // The shop sells more than the words of one message: four articles cover a
  // question that mentions two things ("wallet ko at voucher") without pushing
  // the device facts out of a small model's attention.
  const articles = matchArticles(`${text}\n${recentUserText}`, 4);

  const contextBlock = [
    'WHAT THIS SHOP SELLS (the SERVICES section the rules refer to):',
    ...SHOP_SERVICES.map((line) => `- ${line}`),
    '',
    'DEVICE FACTS (current connection) and THIS CUSTOMER\'S OWN RECORDS:',
    JSON.stringify(factsForPrompt(facts), null, 2),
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
  const prompt = systemPrompt(settings.language);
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
    insertBotMessage(thread, SAFE_FALLBACK_REPLY, { blocked: verdict.reason, action: 'escalate' });
    escalateThread(threadId, `blocked reply (${verdict.reason})`, `Assistant reply blocked (${verdict.reason}) - needs staff`);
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
