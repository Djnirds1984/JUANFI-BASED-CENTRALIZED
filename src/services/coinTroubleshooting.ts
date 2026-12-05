import { getDb } from '../database';
import type { CopyLanguage } from './supportLanguage';

/*
 * COINS BEFORE A REPORT.
 *
 * A customer standing at a dead coin slot is worth more than a queue entry, and
 * almost every "hindi pumapasok ang barya" is one of three things: the slot was
 * never armed, the box is unplugged, or the coin was rejected. All three are
 * answered in the chat in under a minute; none of them needs an admin to walk
 * over. So the responder runs this checklist first and only opens a report when
 * the checklist has failed twice or the machine itself is offline.
 *
 * The state lives in the messages already being written - a bot turn tagged
 * `coinAsk` or `coinCheck` in its meta - rather than in new columns, so the
 * count survives a restart and ages out on its own after COIN_WINDOW_HOURS.
 *
 * Everything here is deterministic. The customer's language is passed in, so a
 * Cebuano speaker reads Cebuano even though the shop's setting is Taglish.
 */

/** How long a checklist answer counts as "this conversation". */
const COIN_WINDOW_HOURS = 6;

export type CoinAction = 'none' | 'ask_vendo' | 'checklist' | 'retry' | 'report' | 'offline';

/**
 * The words that make a message about feeding coins. Deliberately narrow: `piso`
 * alone is left out because "piso pc" is a different service, and `barya` is
 * what both languages actually use for the coins.
 */
const SLOT_WORDS = /\b(barya|baryang|sinsilyo|sinsiyo|sensilyo|hulog|ihulog|nahulog|slot)\b/i;
const COIN_WORDS = /\b(coins?|insert(?:ed|ing)?)\b/i;

/**
 * Topics that only look like a coin problem. "How do I insert coins into my
 * wallet?" is a wallet question, and answering it with slot advice is the kind
 * of unasked-for tip the responder is told never to give.
 */
const OTHER_TOPIC = /\b(wallet|top-?ups?|gcash|paymaya|e-?load|eload|voucher|pppoe|billing)\b/i;

/**
 * And the words that make it a complaint rather than a question about totals.
 * "Ilang barya na ang nailagay ko?" has no trouble word and must reach the
 * model, which can read the ledger back.
 */
const TROUBLE_WORDS = /\b(hindi|di|dili|wala|walang|walay|wa|ayaw|paano|unsaon|how|not|won'?t|didn'?t|doesn'?t|reject\w*|stuck|error|offline|patay|sira|guba|nadagdag|nadugang|pumasok|pasok|tanggap|dawat)\b/i;

/**
 * "Still broken", in the three ways this shop asks it. Bare "hindi pa" and
 * "wala pa" are left out on purpose: they usually mean "not yet tried", and a
 * report opened on that would send staff to a machine nobody fed.
 */
const STILL_FAILING = /\b(pa\s*rin|pa\s*din|gihapon|gyapon|still|ganoon?\s*pa|same\s*pa|walang\s*nadagdag|wala\s*nadagdag|walay\s*nadugang|no\s*(time|credit|coin)|nothing|twice|dalawang\s*beses|duha\s*ka\s*beses)\b/i;

/** Is the customer telling us coins will not go in or add time? */
export function isCoinInsertionComplaint(text: string): boolean {
  const value = String(text || '').trim();
  if (!value) return false;
  const slot = SLOT_WORDS.test(value);
  if (OTHER_TOPIC.test(value) && !slot) return false;
  if (!TROUBLE_WORDS.test(value)) return false;
  return slot || (COIN_WORDS.test(value) && /\b(machine|vendo|box)\b/i.test(value));
}

/** Is the customer saying the checklist did not help? */
export function stillFailing(text: string): boolean {
  return STILL_FAILING.test(String(text || ''));
}

/* ---- the conversation's own memory --------------------------------------- */

function countTagged(threadId: number, tag: string): number {
  const id = Number(threadId);
  if (!Number.isFinite(id) || id <= 0) return 0;
  try {
    const row = getDb().prepare(
      `SELECT COUNT(*) AS n FROM chat_messages
       WHERE thread_id = ? AND sender = 'bot' AND meta LIKE ?
         AND created_at >= datetime('now', ?)`,
    ).get(id, `%"${tag}":true%`, `-${COIN_WINDOW_HOURS} hours`) as any;
    return Number(row?.n) || 0;
  } catch {
    return 0;
  }
}

/** How many checklists this conversation has already been given. */
export function coinChecksSent(threadId: number): number {
  return countTagged(threadId, 'coinCheck');
}

/**
 * Did we ask which machine this is, and did the customer answer since?
 *
 * A thread can be keyed by a MAC with no lease on file, so the network the
 * coins belong to is unknown. The customer's own description ("Machine 3, duol
 * sa tindahan") is then the only thing that places them, and it travels into
 * the report summary.
 */
export function customerNamedMachine(threadId: number): boolean {
  const asked = lastMachineQuestion(threadId);
  if (!asked) return false;
  return hasMessageAfter(threadId, Number(asked.id));
}

/**
 * Is this message the customer's answer to "which machine?"
 *
 * The answer is rarely a coin complaint ("Machine 3, sa may tindahan"), so the
 * checklist must follow it even though no coin word appears in it. Only the
 * message that directly follows the question counts, so an unrelated question
 * an hour later is not forced through the coin checklist. The customer's
 * message is already stored when the responder runs, which is why the newest
 * message is passed in rather than inferred.
 */
export function awaitingMachineAnswer(threadId: number, messageId: number): boolean {
  const asked = lastMachineQuestion(threadId);
  if (!asked) return false;
  try {
    const row = getDb().prepare(
      'SELECT COUNT(*) AS n, MAX(id) AS last FROM chat_messages WHERE thread_id = ? AND id > ?',
    ).get(threadId, Number(asked.id)) as any;
    return Number(row?.n) === 1 && Number(row?.last) === Number(messageId);
  } catch {
    return false;
  }
}

function lastMachineQuestion(threadId: number): any {
  const id = Number(threadId);
  if (!Number.isFinite(id) || id <= 0) return null;
  try {
    return getDb().prepare(
      `SELECT id FROM chat_messages
       WHERE thread_id = ? AND sender = 'bot' AND meta LIKE '%"coinAsk":true%'
         AND created_at >= datetime('now', ?)
       ORDER BY id DESC LIMIT 1`,
    ).get(id, `-${COIN_WINDOW_HOURS} hours`) || null;
  } catch {
    return null;
  }
}

function hasMessageAfter(threadId: number, messageId: number): boolean {
  try {
    const row = getDb().prepare(
      'SELECT 1 AS ok FROM chat_messages WHERE thread_id = ? AND id > ? LIMIT 1',
    ).get(threadId, messageId) as any;
    return !!row;
  } catch {
    return false;
  }
}

/**
 * Ask the open portal to look at the slot again.
 *
 * The widget's poll carries this counter, so a page that is already polling -
 * and nothing says the customer has the chat open - re-checks the coin session
 * the moment the checklist is posted instead of waiting for the next tick.
 */
export function noteCoinRefresh(threadId: number): void {
  const id = Number(threadId);
  if (!Number.isFinite(id) || id <= 0) return;
  try {
    getDb().prepare('UPDATE chat_threads SET coin_refresh = coin_refresh + 1 WHERE id = ?').run(id);
  } catch {
    // An older database mid-heal has no counter; the nudge is a nicety.
  }
}

/* ---- the decision -------------------------------------------------------- */

export interface CoinPlanInput {
  /** Does the newest message complain about inserting coins? */
  complaint: boolean;
  /** DEVICE FACTS placed the customer on a machine's network. */
  machineKnown: boolean;
  /** The machine's own heartbeat: null when it cannot be read. */
  machineOnline: boolean | null;
  /** Check list messages already sent in this conversation. */
  checks: number;
  /** The customer already told us which machine, after we asked. */
  machineNamed: boolean;
  /** The newest message says it is still failing. */
  still: boolean;
}

/**
 * What to do with this message.
 *
 * Order matters: an offline box is reported at once (the customer cannot fix
 * it and waiting only wastes their peso), an unknown machine is asked about,
 * the first complaint gets the checklist, the second one opens the report.
 */
export function coinActionFor(input: CoinPlanInput): CoinAction {
  if (!input.complaint) return 'none';
  if (input.machineOnline === false) return 'offline';
  if (!input.machineKnown && !input.machineNamed) return 'ask_vendo';
  if (input.checks <= 0) return 'checklist';
  return input.still ? 'report' : 'retry';
}

/* ---- the fixed sentences ------------------------------------------------- */

interface CoinCopy {
  fil: string;
  ceb: string;
  en: string;
}

const COPY: Record<string, CoinCopy> = {
  ask_vendo: {
    ceb: 'Unsa nga PisoWiFi machine o vendo number ang imong gihulugan karon? Pwede sad nimo isulti ang landmark duol sa box para ma-check nako.',
    fil: 'Aling PisoWiFi machine o anong vendo number ang nilalagyan ninyo ng barya ngayon? Puwede rin pong sabihin ang landmark malapit sa box para ma-check ko.',
    en: 'Which PisoWiFi machine, or which vendo number, are you inserting coins into right now? You can also name a landmark near the box so I can check it.',
  },
  checklist: {
    ceb: 'Paki-check una: (1) naka-siga ba ang suga sa coin slot? (2) Na-press ba nimo ang INSERT COIN sa screen bago nimo gihulog ang barya? (3) Sulayi ang limpyo ug dili liko nga ₱1, ₱5 o ₱10. Kung nahuman na nimo ni, pindota ang INSERT COIN ug ihulog ang barya. Kung wala gihapon, i-reply lang diri.',
    fil: 'Paki-check po muna: (1) nakasindi ba ang ilaw sa coin slot? (2) Napindot ba ninyo ang INSERT COIN sa screen bago ninyo inihulog ang barya? (3) Subukan ang malinis at tuwid na ₱1, ₱5 o ₱10. Kapag nagawa na po ito, pindutin ang INSERT COIN at ihulog ang barya. Kung wala pa rin, i-reply lang po dito.',
    en: 'Please check first: (1) is the light on the coin slot on? (2) Did you press INSERT COIN on the screen before dropping the coin? (3) Try a clean, flat ₱1, ₱5 or ₱10 coin. Once you have done these, press INSERT COIN and drop the coin. If it still does not work, just reply here.',
  },
  retry: {
    ceb: 'Sulayi pag-usab: pindota ang INSERT COIN, hulata ang "Waiting for coin" sa screen, unya ihulog ang usa ka limpyo nga barya. Kung wala gihapon moabot ang oras, mag-abli nako og report para ma-check sa admin.',
    fil: 'Subukan po ulit: pindutin ang INSERT COIN, hintayin ang "Waiting for coin" sa screen, tapos ihulog ang isang malinis na barya. Kung wala pa ring nadagdag na oras, magbubukas ako ng report para ma-check ng admin.',
    en: 'Please try once more: press INSERT COIN, wait for "Waiting for coin" on the screen, then drop one clean coin. If no time is added, I will open a report so the admin can check.',
  },
  offline: {
    ceb: 'Naka-detect among system nga offline o pawong ang coin slot box. Gi-alert na nako ang admin para ma-check ang box.',
    fil: 'Napansin ng system na offline o patay ang coin slot box. Na-alert na namin ang admin para ma-check ang box.',
    en: 'The system sees that the coin slot box is offline. I have alerted the admin so they can check the box.',
  },
};

/** One fixed sentence in the customer's own language. */
export function coinText(key: string, language: CopyLanguage): string {
  const copy = COPY[key];
  if (!copy) return '';
  return copy[language] || copy.fil;
}
