import { getDb } from '../database';
import { mikroTikService } from './mikrotik';
import { vendoForClient } from './vendoRoster';
import { findDevice, firmwareTypeOf } from './deviceRegistry';
import { getSettings, getStatus, statusIsOnline, queueCommand } from './aircoins';
import { restoreSession, mikrotikTimeToSeconds } from './deviceSessions';
import { liveConnectionFor, pausedBalance, resolvePortalIdentity, resyncSession, resumePausedSession } from './portalSession';
import { claimUnassignedCredit } from './coinClaim';

/*
 * What the responder is allowed to DO, as opposed to say.
 *
 * The list is deliberately tiny, and every entry restores only what the
 * customer already paid for: a paused session is resumed, the paid time is
 * re-sent to the router, a roamed session is rebound, the vendo is asked to
 * reload its settings. Nothing here can mint minutes from nowhere - not even
 * the coin claim, which needs an unassigned row the machine itself wrote, at
 * the customer's own machine, inside a fifteen-minute window, and can spend
 * that row only once.
 *
 * Each tool also states its own preconditions and re-checks them against the
 * database at call time. The model's arguments are advisory: it can say
 * "resume this device", it cannot say "give this device 60 minutes".
 */

export interface SupportFacts {
  routerId: number;
  routerName: string;
  routerConnected: boolean;
  /** Full MAC, admin-side only; prompts and replies carry the masked form. */
  mac: string;
  /**
   * The MAC the customer's own money is read by: the thread's MAC, or - for a
   * thread that only ever knew the lease - the device the router saw on it.
   * Same rule as the ledger: only this customer's rows are ever read.
   */
  ledgerMac: string;
  macMasked: string;
  clientIp: string;
  vendo: { name: string; ip: string; confident: boolean; value: string } | null;
  account: {
    exists: boolean;
    username: string;
    paused: boolean;
    pausedAuto: boolean;
    disabled: boolean;
    remainingSeconds: number;
    expiresAt: string | null;
  };
  session: { status: string; remainingSeconds: number; isOnline: boolean } | null;
  live: { online: boolean; sessionTimeLeft: number | null };
  coins: { deviceId: number; online: boolean } | null;
  trialUsed: boolean;
  currency: string;
  /**
   * The customer's own ledger. Only rows tied to this device's MAC are read, so
   * the assistant can answer "how many coins have I put in?" with this shop's
   * real numbers and still knows nothing about anybody else's.
   */
  history: SupportHistory;
}

export interface SupportHistory {
  coinsInserted: number;
  coinsLast7Days: number;
  coinMinutes: number;
  lastCoinAt: string | null;
  vouchersRedeemed: number;
  voucherMinutes: number;
  lastVoucherAt: string | null;
  paymentsCount: number;
  paymentMinutes: number;
  paymentsAmount: number;
  lastPaymentAt: string | null;
  sessionsSeen: number;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  /** How many messages this customer has sent in this conversation. */
  messagesFromCustomer: number;
  /** Only when this device is signed in on the customer's own wallet. */
  walletBalance: number | null;
  lastTopupAt: string | null;
}

function emptyHistory(): SupportHistory {
  return {
    coinsInserted: 0, coinsLast7Days: 0, coinMinutes: 0, lastCoinAt: null,
    vouchersRedeemed: 0, voucherMinutes: 0, lastVoucherAt: null,
    paymentsCount: 0, paymentMinutes: 0, paymentsAmount: 0, lastPaymentAt: null,
    sessionsSeen: 0, firstSeenAt: null, lastSeenAt: null,
    messagesFromCustomer: 0, walletBalance: null, lastTopupAt: null,
  };
}

export interface ToolResult {
  ok: boolean;
  /** One line the admin sees in the audit trail and in the AI bubble caption. */
  spoken: string;
  /** Machine details for the model's next turn. */
  data?: Record<string, any>;
  error?: string;
}

export interface ToolContext {
  db: any;
  thread: any;
  facts: SupportFacts;
  maxFixesPerHour: number;
  /** Operator switch: off means the assistant may explain, never touch a session. */
  autofix: boolean;
}

const FIX_ACTIONS = [
  'resume_session', 'resync_session', 'rebind_roam', 'repair_vendo_link', 'claim_coin_credit',
];

/** The Gemini function declarations: name, description, and empty args only. */
export const TOOL_DECLARATIONS = [
  {
    name: 'device_status',
    description: 'Read the current connection state of the customer you are talking to (online, time left, paused, coin machine state). Call this before guessing why the connection is not working.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'customer_history',
    description: 'Read this customer\'s own records: how many coins they have inserted, how much time they bought with coins, vouchers and GCash, how many times they visited, and their wallet balance when their device is signed in. Use it when they ask about their own totals or past purchases.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'wallet_status',
    description: 'Read the wallet of the customer you are talking to: balance, the last top-ups and time purchases, and whether a coin top-up is still waiting to be counted. Only works when this device is signed in to a wallet, because a balance belongs to the account - never guess or reveal a balance otherwise.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'resume_session',
    description: 'Unfreeze a session the system paused automatically. Only works when the device really has a frozen balance. Does not add any time.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'resync_session',
    description: 'Re-send the paid time to the router so a device that shows time left but cannot get online reconnects. May briefly disconnect the device. Does not add any time.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'rebind_roam',
    description: 'Restore a customer session after the device moved to another WiFi access point and lost its time. Does not add any time.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'repair_vendo_link',
    description: 'Ask the coin machine on the customer network to reload its settings when INSERT COIN is not responding.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'claim_coin_credit',
    description: 'Credit coins the machine on this customer\'s own network took with nobody to credit. Use it when the customer says their coins went in but no time was added: it looks at that machine\'s ledger for an unclaimed credit from the last few minutes and moves it to this device. Never use it for a voucher, an online payment or a wallet top-up.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'escalate_to_admin',
    description: 'Hand the conversation to a human. Use only when the customer asks for a person, refuses the records you showed or demands a refund, is abusive, or nothing you checked explains the problem. Do not use it for a coin, voucher or connection problem you have not investigated yet.',
    parameters: {
      type: 'OBJECT',
      properties: {
        reason: { type: 'STRING', description: 'Short internal reason, not shown to the customer.' },
        summary: { type: 'STRING', description: 'One-line summary of the customer problem for the staff.' },
      },
    },
  },
];

function maskMac(mac: string): string {
  const cleaned = String(mac || '').trim();
  if (cleaned.indexOf('ip:') === 0) return 'this device';
  const parts = cleaned.split(':');
  if (parts.length !== 6) return cleaned || 'this device';
  return `${parts[0]}:${parts[1]}:${parts[2]}:••:••:${parts[5]}`;
}

function clientIpOf(thread: any): string {
  const stored = String(thread?.client_ip || '').trim();
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(stored)) return stored;
  const mac = String(thread?.mac || '').trim();
  if (mac.indexOf('ip:') === 0) {
    const inner = mac.slice(3);
    return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(inner) ? inner : '';
  }
  if (!mac) return '';
  const row = getDb().prepare(
    `SELECT ip_address FROM active_devices
     WHERE router_id = ? AND mac_address = ? AND ip_address <> ''
     ORDER BY last_seen DESC LIMIT 1`,
  ).get(Number(thread?.router_id) || 0, mac) as any;
  const found = String(row?.ip_address || '').trim();
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(found) ? found : '';
}

/**
 * The MAC the ledger is read by.
 *
 * A thread opened before the portal could name its device is keyed by the
 * lease instead of a MAC ("ip:10.0.0.5"), and a lease has no ledger row - yet
 * the person asking is still the one who inserted those coins. So a lease-keyed
 * thread reads the records of the most recent device the router saw on that
 * address. Only the history lookup uses this: the connection itself stays tied
 * to the identity the thread actually carries.
 */
function macForHistory(db: any, routerId: number, mac: string, macNoColons: string, clientIp: string): string {
  const leaseKeyed = mac.indexOf('ip:') === 0 || macNoColons.length !== 12;
  if (!leaseKeyed || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(clientIp)) return macNoColons;
  try {
    const row = db.prepare(
      `SELECT mac_address FROM active_devices
       WHERE router_id = ? AND ip_address = ? AND mac_address <> ''
       ORDER BY last_seen DESC, id DESC LIMIT 1`,
    ).get(routerId, clientIp) as any;
    const found = String(row?.mac_address || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    return found.length === 12 ? found : macNoColons;
  } catch {
    return macNoColons;
  }
}

/**
 * Every query here is scoped to one MAC. A missing table or column (an old
 * database mid-heal) yields zero rather than an exception: the customer then
 * hears "let me check with staff" instead of losing the whole reply.
 */
function loadSupportHistory(db: any, routerId: number, macNoColons: string, threadId: number): SupportHistory {
  const history = emptyHistory();
  if (!macNoColons) return history;

  const one = (sql: string, ...args: any[]): any => {
    try {
      return db.prepare(sql).get(...args) || null;
    } catch {
      return null;
    }
  };

  // Coins: the AirCoins ledger, normalised so aa:bb:.. and AABB.. match. A row
  // with router 0 predates per-router records and is still this device's.
  const coinWhere = `(router_id = ? OR router_id = 0)
       AND REPLACE(REPLACE(UPPER(mac), ':', ''), '-', '') = ? AND status = 'ok'`;
  const coins = one(
    `SELECT COUNT(*) AS rows_seen, COALESCE(SUM(coins), 0) AS coins,
            COALESCE(SUM(minutes), 0) AS mins, MAX(created_at) AS last_at
     FROM aircoins_sales WHERE ${coinWhere}`,
    routerId, macNoColons,
  );
  const recentCoins = one(
    `SELECT COALESCE(SUM(coins), 0) AS coins FROM aircoins_sales
     WHERE ${coinWhere} AND created_at >= datetime('now', '-7 days')`,
    routerId, macNoColons,
  );
  history.coinsInserted = Number(coins?.coins) || 0;
  history.coinMinutes = Math.round(Number(coins?.mins) || 0);
  history.lastCoinAt = coins?.last_at || null;
  history.coinsLast7Days = Number(recentCoins?.coins) || 0;

  const vouchers = one(
    `SELECT COUNT(*) AS used, COALESCE(SUM(duration_minutes), 0) AS mins, MAX(used_at) AS last_at
     FROM vouchers
     WHERE router_id = ? AND REPLACE(REPLACE(UPPER(used_mac), ':', ''), '-', '') = ?`,
    routerId, macNoColons,
  );
  history.vouchersRedeemed = Number(vouchers?.used) || 0;
  history.voucherMinutes = Math.round(Number(vouchers?.mins) || 0);
  history.lastVoucherAt = vouchers?.last_at || null;

  const payments = one(
    `SELECT COUNT(*) AS paid, COALESCE(SUM(amount), 0) AS amount,
            COALESCE(SUM(minutes), 0) AS mins, MAX(paid_at) AS last_at
     FROM payments
     WHERE REPLACE(REPLACE(UPPER(mac_address), ':', ''), '-', '') = ? AND status = 'paid'`,
    macNoColons,
  );
  history.paymentsCount = Number(payments?.paid) || 0;
  history.paymentsAmount = Math.round((Number(payments?.amount) || 0) * 100) / 100;
  history.paymentMinutes = Math.round(Number(payments?.mins) || 0);
  history.lastPaymentAt = payments?.last_at || null;

  const visits = one(
    `SELECT COUNT(*) AS seen, MIN(first_seen) AS first_at, MAX(last_seen) AS last_at
     FROM device_sessions
     WHERE REPLACE(REPLACE(UPPER(mac_address), ':', ''), '-', '') = ?`,
    macNoColons,
  );
  history.sessionsSeen = Number(visits?.seen) || 0;
  history.firstSeenAt = visits?.first_at || null;
  history.lastSeenAt = visits?.last_at || null;

  const requests = one(
    "SELECT COUNT(*) AS n FROM chat_messages WHERE thread_id = ? AND sender = 'user'",
    threadId,
  );
  history.messagesFromCustomer = Number(requests?.n) || 0;

  // A wallet balance is only theirs to hear on a device that is signed in on
  // that wallet - otherwise any phone asking would learn somebody's money.
  const wallet = one(
    `SELECT a.balance_centavos AS balance, a.updated_at AS last_at
     FROM wallet_devices d JOIN wallet_accounts a ON a.id = d.account_id
     WHERE REPLACE(REPLACE(UPPER(d.mac), ':', ''), '-', '') = ? AND a.status = 'active'
     LIMIT 1`,
    macNoColons,
  );
  if (wallet) {
    history.walletBalance = Math.round(Number(wallet.balance || 0)) / 100;
    history.lastTopupAt = wallet.last_at || null;
  }

  return history;
}

/**
 * The wallet of the device in this chat, if it is signed in to one.
 *
 * A balance is somebody's money, so this reads only the account this device is
 * signed in on (`wallet_devices`). A phone that never signed in gets
 * `signedIn: false` and the assistant is told to explain how the wallet works
 * instead of quoting a number.
 */
export interface WalletSnapshot {
  signedIn: boolean;
  balance: number;
  lastTopupAt: string | null;
  pending: { coins: number; status: string; since: string } | null;
  recent: Array<{ kind: string; amount: number; minutes: number; at: string; device: string }>;
  coinValue: number;
  minTopup: number;
  minConvert: number;
}

function loadWalletSnapshot(db: any, macNoColons: string): WalletSnapshot {
  const snapshot: WalletSnapshot = {
    signedIn: false, balance: 0, lastTopupAt: null, pending: null, recent: [],
    coinValue: 1, minTopup: 1, minConvert: 1,
  };
  if (!macNoColons) return snapshot;

  const one = (sql: string, ...args: any[]): any => {
    try {
      return db.prepare(sql).get(...args) || null;
    } catch {
      return null;
    }
  };
  const many = (sql: string, ...args: any[]): any[] => {
    try {
      return db.prepare(sql).all(...args) as any[];
    } catch {
      return [];
    }
  };

  const account = one(
    `SELECT a.id, a.balance_centavos, a.updated_at
     FROM wallet_devices d JOIN wallet_accounts a ON a.id = d.account_id
     WHERE REPLACE(REPLACE(UPPER(d.mac), ':', ''), '-', '') = ? AND a.status = 'active'
     LIMIT 1`,
    macNoColons,
  );
  if (!account) return snapshot;

  snapshot.signedIn = true;
  snapshot.balance = Math.round(Number(account.balance_centavos || 0)) / 100;

  const settings = one(
    'SELECT coin_value_centavos, min_topup_centavos, min_convert_centavos FROM wallet_settings WHERE id = 1',
  );
  if (settings) {
    snapshot.coinValue = Math.round(Number(settings.coin_value_centavos || 0)) / 100;
    snapshot.minTopup = Math.round(Number(settings.min_topup_centavos || 0)) / 100;
    snapshot.minConvert = Math.round(Number(settings.min_convert_centavos || 0)) / 100;
  }

  const rows = many(
    `SELECT kind, amount_centavos, minutes, device_name, created_at
     FROM wallet_transactions WHERE account_id = ? ORDER BY id DESC LIMIT 5`,
    account.id,
  );
  snapshot.recent = rows.map((row) => ({
    kind: String(row.kind || ''),
    amount: Math.round(Number(row.amount_centavos || 0)) / 100,
    minutes: Math.round(Number(row.minutes || 0)),
    at: String(row.created_at || '').slice(0, 10),
    device: String(row.device_name || '').slice(0, 40),
  }));
  const topup = rows.find((row) => String(row.kind || '') === 'topup');
  snapshot.lastTopupAt = topup ? String(topup.created_at || '') : null;

  // A top-up still waiting for the machine to settle is the usual reason a
  // customer says their coins "did not go in".
  const pending = one(
    `SELECT coins, status, created_at FROM wallet_topup_sessions
     WHERE account_id = ? AND status IN ('open', 'settled') ORDER BY id DESC LIMIT 1`,
    account.id,
  );
  if (pending) {
    snapshot.pending = {
      coins: Math.round(Number(pending.coins || 0)),
      status: String(pending.status || ''),
      since: String(pending.created_at || ''),
    };
  }

  return snapshot;
}

/**
 * Everything the model (and the admin's audit trail) may know about this one
 * device. Built fresh on every turn: a session that expired while the customer
 * was typing must not be described as live.
 */
export async function buildSupportFacts(thread: any): Promise<SupportFacts> {
  const db = getDb();
  const routerId = Number(thread?.router_id) || 0;
  const mac = String(thread?.mac || '').trim();
  const macNoColons = mac.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  const clientIp = clientIpOf(thread);

  const routerRow = db.prepare('SELECT id, name FROM routers WHERE id = ?').get(routerId) as any;
  const settingsRow = db.prepare('SELECT currency FROM system_settings WHERE id = 1').get() as any;

  const resolved = vendoForClient(clientIp, routerId);
  const vendo = resolved
    ? {
        name: resolved.name,
        ip: resolved.ip,
        value: resolved.value,
        confident: resolved.reason === 'address' || resolved.reason === 'subnet',
      }
    : null;

  const ident = resolvePortalIdentity(db, routerId, mac, macNoColons, false);
  const pausedIdent = ident ? null : resolvePortalIdentity(db, routerId, mac, macNoColons, true);
  const accountRow = ident || pausedIdent;

  let remainingSeconds = 0;
  if (accountRow && accountRow.acct && accountRow.acct.expiry_at) {
    const ms = new Date(String(accountRow.acct.expiry_at).replace(' ', 'T') + 'Z').getTime();
    if (Number.isFinite(ms)) remainingSeconds = Math.max(0, Math.floor((ms - Date.now()) / 1000));
  }
  if (remainingSeconds <= 0) {
    remainingSeconds = pausedBalance(db, routerId, mac, accountRow ? accountRow.username : macNoColons);
  }

  const sessionRow = db.prepare(
    `SELECT status, remaining_seconds, is_online FROM device_sessions
     WHERE router_id = ? AND (mac_address = ? OR (username <> '' AND UPPER(username) = ?))
     ORDER BY is_online DESC, last_seen DESC, id DESC LIMIT 1`,
  ).get(routerId, mac, accountRow ? accountRow.username : macNoColons) as any;

  const liveRow = await liveConnectionFor(routerId, mac, accountRow ? accountRow.username : macNoColons);
  const liveLeft = liveRow ? mikrotikTimeToSeconds(liveRow['session-time-left']) : Infinity;
  const live = {
    online: !!liveRow,
    // `Infinity` is what the shared parser returns for "unlimited"; the panel
    // treats that as "the router is not counting this device down".
    sessionTimeLeft: liveRow && Number.isFinite(liveLeft) ? Math.max(0, Math.floor(liveLeft)) : null,
  };

  // Coin machine state, only when the customer's own network owns one.
  let coins: SupportFacts['coins'] = null;
  if (vendo && vendo.value.indexOf('aircoins:') === 0) {
    const deviceId = parseInt(vendo.value.split(':')[1] || '', 10);
    const device = Number.isFinite(deviceId) ? findDevice(deviceId) : null;
    if (device && firmwareTypeOf(device) === 'aircoins') {
      const vendoSettings = getSettings(device.id);
      coins = { deviceId: device.id, online: statusIsOnline(getStatus(device.id), vendoSettings.pollSeconds) };
    }
  }

  const trial = macNoColons
    ? db.prepare('SELECT id FROM trial_claims WHERE router_id = ? AND mac_address = ? LIMIT 1').get(routerId, macNoColons)
    : null;

  const historyMac = macForHistory(db, routerId, mac, macNoColons, clientIp);
  const history = loadSupportHistory(db, routerId, historyMac, Number(thread?.id) || 0);

  return {
    routerId,
    routerName: String(routerRow?.name || `router ${routerId}`),
    routerConnected: mikroTikService.isConnected(routerId),
    mac,
    ledgerMac: historyMac,
    macMasked: maskMac(mac),
    clientIp,
    vendo,
    account: {
      exists: !!accountRow,
      username: accountRow ? accountRow.username : '',
      paused: !!(accountRow && Number(accountRow.acct.paused) === 1),
      pausedAuto: !!(accountRow && Number(accountRow.acct.paused_auto) === 1),
      disabled: !!(accountRow && Number(accountRow.acct.disabled) === 1),
      remainingSeconds,
      expiresAt: accountRow && accountRow.acct ? accountRow.acct.expiry_at || null : null,
    },
    session: sessionRow
      ? {
          status: String(sessionRow.status || ''),
          remainingSeconds: Math.max(0, Number(sessionRow.remaining_seconds) || 0),
          isOnline: Number(sessionRow.is_online) === 1,
        }
      : null,
    live,
    coins,
    trialUsed: !!trial,
    currency: String(settingsRow?.currency || 'PHP'),
    history,
  };
}

/**
 * How many successful fixes this conversation has already had in the last hour.
 * Counted from the audit table rather than memory so a restart cannot hand a
 * customer a fresh allowance.
 */
export function fixesUsedLastHour(db: any, threadId: number): number {
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM support_actions
     WHERE thread_id = ? AND ok = 1 AND action IN (${FIX_ACTIONS.map(() => '?').join(',')})
       AND created_at >= datetime('now', '-1 hour')`,
  ).get(threadId, ...FIX_ACTIONS) as any;
  return Number(row?.n) || 0;
}

export function recordAction(db: any, params: {
  threadId: number;
  routerId: number;
  mac: string;
  action: string;
  detail: string;
  ok: boolean;
}): void {
  try {
    db.prepare(
      `INSERT INTO support_actions (thread_id, router_id, mac, action, detail, ok) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(params.threadId, params.routerId, params.mac, params.action, params.detail.slice(0, 1000), params.ok ? 1 : 0);
  } catch (error: any) {
    console.warn('ai-support: could not record action:', error.message);
  }
}

function minutes(seconds: number): string {
  return `${Math.max(0, Math.round(seconds / 60))} min`;
}

/** Minutes this customer actually paid for, from every channel the shop sells. */
export function historyMinutesBought(history?: SupportHistory | null): number {
  if (!history) return 0;
  return Math.round(history.coinMinutes + history.voucherMinutes + history.paymentMinutes);
}

/** A date, not a timestamp: the model never needs the second or the timezone. */
function dateOnly(value: string | null): string | null {
  const text = String(value || '').trim();
  return text ? text.slice(0, 10) : null;
}

/** Run one tool. Unknown names are refused, never guessed at. */
export async function runTool(name: string, args: any, ctx: ToolContext): Promise<ToolResult> {
  const { db, thread, facts } = ctx;
  const record = (result: ToolResult) => {
    recordAction(db, {
      threadId: Number(thread.id),
      routerId: facts.routerId,
      mac: facts.mac,
      action: name,
      detail: args ? JSON.stringify(args).slice(0, 400) + ' ' + result.spoken : result.spoken,
      ok: result.ok,
    });
    return result;
  };

  if (FIX_ACTIONS.includes(name)) {
    if (!ctx.autofix) {
      return record({
        ok: false,
        spoken: 'Automatic fixes are switched off. Tell the customer what to press on the portal, or hand the chat to staff.',
        error: 'autofix-disabled',
      });
    }
    if (fixesUsedLastHour(db, Number(thread.id)) >= Math.max(1, ctx.maxFixesPerHour)) {
      return record({
        ok: false,
        spoken: 'The hourly limit for automatic fixes on this conversation was reached.',
        error: 'rate-limited',
      });
    }
  }

  switch (name) {
    case 'device_status': {
      return record({
        ok: true,
        spoken: facts.live.online
          ? `Device is online with ${minutes(facts.account.remainingSeconds)} of paid time left.`
          : `Device is not online right now; paid time left ${minutes(facts.account.remainingSeconds)}.`,
        data: {
          online: facts.live.online,
          remaining_minutes: Math.round(facts.account.remainingSeconds / 60),
          paused: facts.account.paused,
          paused_automatic: facts.account.pausedAuto,
          has_account: facts.account.exists,
          coin_machine_online: facts.coins ? facts.coins.online : null,
          trial_used: facts.trialUsed,
          coins_inserted_total: facts.history ? facts.history.coinsInserted : 0,
          minutes_bought_total: historyMinutesBought(facts.history),
        },
      });
    }

    case 'customer_history': {
      // Read-only and money-free: it reports the ledger, it never touches it.
      const h = facts.history;
      if (!h) {
        return record({ ok: false, spoken: 'No purchase record is available for this device.', error: 'no-history' });
      }
      return record({
        ok: true,
        spoken: `Customer's own records: ${h.coinsInserted} coins inserted`
          + ` (${h.coinsLast7Days} in the last 7 days), ${h.vouchersRedeemed} voucher(s),`
          + ` ${h.paymentsCount} online payment(s), ${h.sessionsSeen} visit(s).`,
        data: {
          coins_inserted_total: h.coinsInserted,
          coins_inserted_last_7_days: h.coinsLast7Days,
          minutes_bought_with_coins: h.coinMinutes,
          last_coin_date: dateOnly(h.lastCoinAt),
          vouchers_used: h.vouchersRedeemed,
          minutes_from_vouchers: h.voucherMinutes,
          online_payments: h.paymentsCount,
          online_payment_amount: h.paymentsAmount,
          minutes_from_online_payments: h.paymentMinutes,
          last_payment_date: dateOnly(h.lastPaymentAt),
          visits: h.sessionsSeen,
          first_seen_date: dateOnly(h.firstSeenAt),
          messages_from_customer: h.messagesFromCustomer,
          wallet_balance: h.walletBalance,
          total_minutes_bought: historyMinutesBought(h),
          currency: facts.currency,
        },
      });
    }

    case 'wallet_status': {
      const wallet = loadWalletSnapshot(db, facts.ledgerMac);
      if (!wallet.signedIn) {
        return record({
          ok: false,
          spoken: 'This device is not signed in to a wallet, so there is no balance to read. Explain how the wallet works and how to sign in; never quote a balance.',
          error: 'not-signed-in',
        });
      }
      const pending = wallet.pending
        ? ` A top-up of ${wallet.pending.coins} coin(s) is still ${wallet.pending.status} since ${wallet.pending.since}.`
        : '';
      return record({
        ok: true,
        spoken: `Wallet balance ${wallet.balance} ${facts.currency}, last top-up ${dateOnly(wallet.lastTopupAt) || 'none'}.${pending}`,
        data: {
          signed_in: true,
          balance: wallet.balance,
          currency: facts.currency,
          last_topup_date: dateOnly(wallet.lastTopupAt),
          pending_topup: wallet.pending
            ? { coins: wallet.pending.coins, status: wallet.pending.status, since: wallet.pending.since }
            : null,
          recent_transactions: wallet.recent,
          coin_value: wallet.coinValue,
          min_topup: wallet.minTopup,
          min_convert: wallet.minConvert,
        },
      });
    }

    case 'resume_session': {
      if (!facts.account.paused) {
        return record({ ok: false, spoken: 'The session is not paused, so there is nothing to resume.', error: 'not-paused' });
      }
      const result = await resumePausedSession({ routerId: facts.routerId, mac: facts.mac });
      if (!result.ok) {
        return record({ ok: false, spoken: `Resume refused (${result.error || 'unknown'}).`, error: result.error });
      }
      return record({
        ok: true,
        spoken: `Resumed the paused session with ${minutes(result.remainingSeconds)} restored.`,
        data: { remaining_minutes: Math.round(result.remainingSeconds / 60) },
      });
    }

    case 'resync_session': {
      const result = await resyncSession({ routerId: facts.routerId, mac: facts.mac, username: facts.account.username });
      if (!result.ok) {
        return record({
          ok: false,
          spoken: `Re-sync refused (${result.error || 'unknown'}).`,
          error: result.error,
          data: { remaining_minutes: Math.round(result.remainingSeconds / 60) },
        });
      }
      return record({
        ok: true,
        spoken: result.kicked
          ? `Re-sent ${minutes(result.remainingSeconds)} to the router and reconnected the device.`
          : `Time on the router already matches the paid balance (${minutes(result.remainingSeconds)}).`,
        data: { remaining_minutes: Math.round(result.remainingSeconds / 60), kicked: !!result.kicked },
      });
    }

    case 'rebind_roam': {
      const row = db.prepare(
        `SELECT session_token FROM device_sessions
         WHERE router_id = ? AND mac_address = ? AND session_token <> '' AND status <> 'merged'
         ORDER BY last_seen DESC LIMIT 1`,
      ).get(facts.routerId, facts.mac) as any;
      if (!row || !row.session_token) {
        return record({ ok: false, spoken: 'No device token is bound to this device, so a roam restore is not possible.', error: 'no-token' });
      }
      const restored = await restoreSession({ token: row.session_token, mac: facts.mac, routerId: facts.routerId });
      if (!restored.restore) {
        return record({ ok: false, spoken: `Roam restore refused (${restored.reason || 'unknown'}).`, error: restored.reason });
      }
      return record({
        ok: true,
        spoken: `Roam restore applied, ${minutes(Number(restored.remaining || 0))} kept.`,
        data: { remaining_minutes: Math.round(Number(restored.remaining || 0) / 60) },
      });
    }

    case 'repair_vendo_link': {
      if (!facts.coins) {
        return record({
          ok: false,
          spoken: facts.vendo
            ? 'The machine on this network is not managed by the panel, so it cannot be refreshed remotely.'
            : 'No coin machine is mapped to this network.',
          error: 'no-managed-vendo',
        });
      }
      if (!facts.coins.online) {
        return record({
          ok: false,
          spoken: 'The coin machine is not reporting to the panel, so a settings refresh cannot reach it.',
          error: 'vendo-offline',
        });
      }
      queueCommand(facts.coins.deviceId, 'sync');
      return record({ ok: true, spoken: 'Asked the coin machine to reload its settings.' });
    }

    case 'claim_coin_credit': {
      // The one action that can add time, so it carries the hardest
      // preconditions: the coins must already be in the ledger as money the
      // machine took with nobody to credit, the machine must be the one this
      // customer's own network owns, and the row must still be unclaimed.
      if (!facts.coins) {
        return record({
          ok: false,
          spoken: facts.vendo
            ? 'The machine on this network is not managed by the panel, so its coin ledger cannot be read. Hand this to staff.'
            : 'No coin machine is mapped to this network, so there is no unassigned coin credit to look for. Hand this to staff.',
          error: 'no-managed-vendo',
        });
      }
      const targetMac = /^[0-9A-F]{12}$/.test(facts.ledgerMac)
        ? facts.ledgerMac
        : String(facts.mac || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
      if (targetMac.length !== 12) {
        return record({
          ok: false,
          spoken: 'This chat is not tied to a device MAC, so time cannot be credited to it. Hand this to staff.',
          error: 'no-device',
        });
      }
      const claim = await claimUnassignedCredit({
        deviceId: facts.coins.deviceId,
        macNoColon: targetMac,
        threadId: Number(thread.id),
      });
      if (claim.status === 'claimed') {
        return record({
          ok: true,
          spoken: `Credited the unassigned coin sale taken ${claim.minutesAgo ?? 0} min ago to this device: `
            + `${claim.coins} coin(s), ${claim.minutes} minutes added, ${Math.round(claim.remainingSeconds / 60)} minutes left now.`,
          data: {
            credited: true,
            coins: claim.coins,
            minutes_added: claim.minutes,
            remaining_minutes: Math.round(claim.remainingSeconds / 60),
            credit_age_minutes: claim.minutesAgo,
            also_unclaimed_at_that_machine: claim.moreUnclaimed,
          },
        });
      }
      if (claim.status === 'already-claimed') {
        return record({
          ok: false,
          spoken: `That unassigned credit was already claimed ${claim.minutesAgo ?? 0} min ago`
            + `${claim.minutes ? ` (${claim.minutes} minutes)` : ''}, so it must not be credited again.`
            + ' Tell the customer it has already been claimed and that staff will check the machine.',
          error: 'already-claimed',
          data: { minutes_claimed: claim.minutes },
        });
      }
      if (claim.status === 'already-credited') {
        return record({
          ok: false,
          spoken: `This device already received its own coin credit at that machine ${claim.minutesAgo ?? 0} min ago`
            + `${claim.minutes ? ` (${claim.minutes} minutes)` : ''}. Nothing is missing for it - explain that credit and ask them to press RESUME.`,
          error: 'already-credited',
          data: { own_credit_minutes: claim.minutes },
        });
      }
      if (claim.status === 'no-rate') {
        return record({
          ok: false,
          spoken: `An unassigned credit of ${claim.coins} coin(s) is waiting at that machine, but no rate covers that amount, so it cannot be turned into time automatically. Hand it to staff.`,
          error: 'no-rate',
        });
      }
      if (claim.status === 'none') {
        return record({
          ok: false,
          spoken: 'No unassigned coin credit was found at that machine in the last 15 minutes. Hand this to staff so they can check the coin box counter.',
          error: 'no-credit',
        });
      }
      return record({
        ok: false,
        spoken: `The coin credit could not be checked (${claim.error || claim.status}). Hand this to staff.`,
        error: claim.status === 'no-device' ? 'no-device' : 'claim-failed',
      });
    }

    case 'escalate_to_admin': {
      const summary = String(args?.summary || '').trim().slice(0, 300);
      return {
        ok: true,
        spoken: summary ? `Handed to staff: ${summary}` : 'Handed to staff.',
        data: { reason: String(args?.reason || '').slice(0, 200) },
      };
    }

    default:
      return record({ ok: false, spoken: `Unknown action "${String(name).slice(0, 40)}" was refused.`, error: 'unknown-tool' });
  }
}
