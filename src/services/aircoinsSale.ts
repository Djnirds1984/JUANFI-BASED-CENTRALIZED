import crypto from 'crypto';
import { getDb } from '../database';
import { findDevice } from './deviceRegistry';
import { getSettings, planCoinAllocation, recordRedeem } from './aircoins';
import { creditMacAccount, bindMacToken, propagateTimeToRouter } from './timeCredit';
import { mikroTikService } from './mikrotik';
import { shopToday } from './shopTime';
import {
  AirCoinsSession, livePulses, previewSession, recordSettled, sessionTxnId, stampSessionTxn,
} from './aircoinsSession';

/*
 * Turning a vendo's coins into hotspot time for one device. Two callers reach
 * this: the board itself when it sells a bank on its own, and a portal coin
 * session when the customer presses SAVE. Both must credit through the same
 * path as a coin dropped at a JuanFi machine - bind the MAC, stack onto what is
 * left, and push the new expiry to the router - or the session would hand out
 * time that the router never learns about.
 */

export type AirCoinsSaleStatus = 'ok' | 'no-rate' | 'no-router' | 'unassigned' | 'error';

export interface AirCoinsSaleResult {
  status: AirCoinsSaleStatus;
  coins: number;
  minutes: number;
  spent: number;
  leftover: number;
  applied: string[];
  username: string;
  expiryAt: string;
  remainingSeconds: number;
  error?: string;
}

/** The router a vendo belongs to, preferring the one it is registered against. */
function vendoRouterId(preferred: number): number {
  const rows = getDb().prepare('SELECT id FROM routers WHERE is_active = 1 ORDER BY id').all() as any[];
  const ids = rows.map((row) => Number(row.id));
  const wanted = Number(preferred) || 0;
  if (wanted > 0) {
    if (mikroTikService.isConnected(wanted)) return wanted;
    if (ids.includes(wanted)) return wanted;
  }
  return ids.find((id) => mikroTikService.isConnected(id)) || wanted;
}

/**
 * Writes one row per sale attempt, successful or not. The coins left the
 * customer's pocket either way, so the shop has to be able to see them - a
 * failed credit is a sale to sort out, not a sale that never happened.
 */
function recordSale(opts: {
  deviceId: number;
  routerId?: number;
  mac?: string;
  coins: number;
  minutes?: number;
  status: AirCoinsSaleStatus;
  error?: string;
  /** Coin slot this batch belongs to; empty when the board sold alone. */
  sessionId?: string;
  /** That slot's running totals up to and including this batch. */
  batchCoins?: number;
  batchMinutes?: number;
  /** The slot's transaction id, so every batch of one feed lands on one row. */
  txnId?: string;
}): number {
  const coins = Math.max(0, Math.floor(Number(opts.coins) || 0));
  const minutes = Math.max(0, Math.floor(Number(opts.minutes) || 0));
  const sessionId = String(opts.sessionId || '');
  const txnId = String(opts.txnId || '') || newTxnId();
  try {
    // A slot sells one customer's feed under one id: the row is moved forward
    // to that feed's running totals, never repeated.
    if (sessionId) return writeSlotSale(opts, coins, minutes, sessionId, txnId);

    // A credit that has to be retried - no rate covers the amount, the router is
    // down - is the same coins coming back on the next poll. Logging it again
    // every couple of seconds would bury the real sales, so one row per attempt
    // window is enough for the operator to see it.
    if (opts.status === 'no-rate' || opts.status === 'error') {
      const seen = getDb().prepare(
        `SELECT id FROM aircoins_sales
          WHERE device_id = ? AND coins = ? AND status = ?
            AND created_at >= datetime('now', '-15 minutes')
          ORDER BY id DESC LIMIT 1`
      ).get(opts.deviceId, coins, opts.status) as any;
      if (seen) return Number(seen.id) || 0;
    }

    const result = getDb().prepare(
      `INSERT INTO aircoins_sales
         (device_id, router_id, mac, coins, minutes, status, error,
          session_id, batch_coins, batch_minutes, txn_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      opts.deviceId,
      Number(opts.routerId) || 0,
      String(opts.mac || ''),
      coins,
      minutes,
      opts.status,
      String(opts.error || '').slice(0, 200),
      '',
      Math.max(0, Math.floor(Number(opts.batchCoins) || 0)),
      Math.max(0, Math.floor(Number(opts.batchMinutes) || 0)),
      txnId,
    );
    return Number(result.lastInsertRowid) || 0;
  } catch (error: any) {
    // A bookkeeping failure must never lose the sale itself.
    console.error('AirCoins sale log failed:', error.message);
    return 0;
  }
}

/** Ledger id for a bank the board sold on its own, with no slot session. */
function newTxnId(): string {
  return `TX-${shopToday().replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

/**
 * One feed, one row. The slot credits each handful of coins as it lands, so the
 * row is carried forward to that feed's running totals instead of being written
 * again: the report then shows the ₱10 the customer paid, not ₱3, ₱6 and ₱1
 * that read like three separate sales - and the minutes shown are the minutes
 * those coins actually bought in total.
 */
function writeSlotSale(
  opts: {
    deviceId: number; routerId?: number; mac?: string; status: AirCoinsSaleStatus;
    error?: string; batchCoins?: number; batchMinutes?: number;
  },
  coins: number,
  minutes: number,
  sessionId: string,
  txnId: string,
): number {
  const db = getDb();
  const paid = opts.status === 'ok' || opts.status === 'unassigned';
  // What the whole feed has paid so far. A batch is the smallest unit, so it is
  // also the fallback when the caller has no running total to give.
  const totalCoins = paid
    ? Math.max(0, Math.floor(Number(opts.batchCoins) || 0)) || coins
    : coins;
  const totalMinutes = paid
    ? Math.max(0, Math.floor(Number(opts.batchMinutes) || 0)) || minutes
    : minutes;
  const error = String(opts.error || '').slice(0, 200);
  const existing = db.prepare(
    'SELECT id FROM aircoins_sales WHERE session_id = ? ORDER BY id LIMIT 1'
  ).get(sessionId) as any;

  if (existing) {
    const id = Number(existing.id) || 0;
    if (paid) {
      db.prepare(
        `UPDATE aircoins_sales
            SET router_id = ?, mac = ?, coins = ?, minutes = ?,
                status = ?, error = ?, batch_coins = ?, batch_minutes = ?,
                txn_id = CASE WHEN txn_id = '' THEN ? ELSE txn_id END
          WHERE id = ?`
      ).run(
        Number(opts.routerId) || 0,
        String(opts.mac || ''),
        totalCoins,
        totalMinutes,
        opts.status,
        error,
        totalCoins,
        totalMinutes,
        txnId,
        id,
      );
    } else {
      // A retry of coins that never went through only annotates the row: what
      // the feed already paid stays what the report counts.
      db.prepare(
        `UPDATE aircoins_sales
            SET error = ?, txn_id = CASE WHEN txn_id = '' THEN ? ELSE txn_id END
          WHERE id = ?`
      ).run(error, txnId, id);
    }
    return id;
  }

  const result = db.prepare(
    `INSERT INTO aircoins_sales
       (device_id, router_id, mac, coins, minutes, status, error,
        session_id, batch_coins, batch_minutes, txn_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    opts.deviceId,
    Number(opts.routerId) || 0,
    String(opts.mac || ''),
    totalCoins,
    totalMinutes,
    opts.status,
    error,
    sessionId,
    totalCoins,
    totalMinutes,
    txnId,
  );
  return Number(result.lastInsertRowid) || 0;
}

/**
 * Coins taken with no device to credit: no fixed sale target on the box and no
 * MAC from the board. Recorded as revenue so the machine keeps selling and the
 * operator can see what came in, instead of the box refusing the bank forever.
 */
export function recordUnassignedSale(deviceId: number, coins: number, reason = 'No device was open to credit'): number {
  recordRedeem(deviceId, coins, 0, reason);
  return recordSale({ deviceId, coins, minutes: 0, status: 'unassigned', error: reason });
}

export async function creditAirCoinsSale(
  deviceId: number,
  macNoColon: string,
  coins: number,
): Promise<AirCoinsSaleResult> {
  const settings = getSettings(deviceId);
  const plan = planCoinAllocation(settings.rates, coins);
  if (plan.minutes <= 0) {
    const base: AirCoinsSaleResult = {
      status: 'no-rate',
      coins,
      minutes: 0,
      spent: plan.spent,
      leftover: plan.leftover,
      applied: [],
      username: '',
      expiryAt: '',
      remainingSeconds: 0,
    };
    recordRedeem(deviceId, coins, 0, 'No rate covers this amount');
    recordSale({ deviceId, mac: macNoColon, coins, minutes: 0, status: 'no-rate', error: 'No rate covers this amount' });
    return base;
  }
  return creditAirCoinsTime(deviceId, macNoColon, {
    coins,
    minutes: plan.minutes,
    spent: plan.spent,
    leftover: plan.leftover,
    applied: plan.applied.map((rate) => rate.name),
  });
}

/**
 * Credits time that has already been priced. The coin slot prices the whole
 * bank the customer has fed - like JuanFi's calculateAddTime() over totalCoin -
 * and pays only the difference, so this is where a top-up in the middle of a
 * session lands.
 */
export async function creditAirCoinsTime(
  deviceId: number,
  macNoColon: string,
  credit: {
    coins: number; minutes: number; spent?: number; leftover?: number; applied?: string[];
    /** Coin slot the coins came from, so the ledger can group a feed's batches. */
    sessionId?: string;
    /** That slot's totals once this batch is paid, for the operator to check. */
    batchCoins?: number;
    batchMinutes?: number;
    /** The slot's transaction id; every batch of one feed shares it. */
    txnId?: string;
    /**
     * An unassigned row this credit is paying for. The row already exists - the
     * machine took the coins with nobody to credit - so it is moved onto this
     * device inside the credit's transaction instead of a new sale being
     * written: the same pesos stay one row, and the update is what stops a
     * second chat from claiming them too.
     */
    claimSaleId?: number;
    claimThreadId?: number;
  },
): Promise<AirCoinsSaleResult> {
  const coins = Math.max(0, Math.floor(Number(credit.coins) || 0));
  const sessionId = String(credit.sessionId || '');
  const txnId = String(credit.txnId || '');
  const batchCoins = Math.max(0, Math.floor(Number(credit.batchCoins) || 0));
  const batchMinutes = Math.max(0, Math.floor(Number(credit.batchMinutes) || 0));
  const claimSaleId = Math.max(0, Math.floor(Number(credit.claimSaleId) || 0));
  const claimThreadId = Math.max(0, Math.floor(Number(credit.claimThreadId) || 0));
  const base: AirCoinsSaleResult = {
    status: 'ok',
    coins,
    minutes: Math.max(0, Math.floor(Number(credit.minutes) || 0)),
    spent: Math.max(0, Math.floor(Number(credit.spent) || coins)),
    leftover: Math.max(0, Math.floor(Number(credit.leftover) || 0)),
    applied: Array.isArray(credit.applied) ? credit.applied : [],
    username: '',
    expiryAt: '',
    remainingSeconds: 0,
  };
  if (base.minutes <= 0) return { ...base, status: 'no-rate' };

  const device = findDevice(deviceId);
  if (!device) {
    recordRedeem(deviceId, coins, 0, 'Device not found');
    recordSale({ deviceId, mac: macNoColon, coins, minutes: 0, status: 'error', error: 'Device not found', sessionId, txnId });
    return { ...base, status: 'error', error: 'Device not found' };
  }

  const routerId = vendoRouterId(device.routerId || 0);
  const db = getDb();
  const routerRow = db.prepare(
    'SELECT id, auth_mode, radius_local_users FROM routers WHERE id = ? AND is_active = 1'
  ).get(routerId) as any;
  if (!routerRow) {
    recordRedeem(deviceId, coins, 0, 'Router not found or inactive');
    recordSale({ deviceId, routerId, mac: macNoColon, coins, minutes: 0, status: 'no-router', error: 'Router not found or inactive', sessionId, txnId });
    return { ...base, status: 'no-router', error: 'Router not found or inactive' };
  }

  try {
    const authMode = routerRow.auth_mode || 'api';
    const hybridLocalUsers = Number(routerRow.radius_local_users) === 1;
    const { expiryAt, hadRemaining, accountUsername } = db.transaction(() => {
      if (claimSaleId > 0) {
        // Reserve the row first, in the same transaction as the credit: either
        // the claim is won and the time lands, or nothing happens at all. A
        // second complaint answering at the same moment reaches 0 changes here
        // and must not be paid. `claim-taken` rolls the whole transaction back.
        const claimed = db.prepare(
          `UPDATE aircoins_sales
              SET mac = ?, minutes = ?, status = 'ok',
                  error = 'Claimed from an unassigned coin sale',
                  claimed_at = datetime('now'), claimed_mac = ?, claim_thread_id = ?,
                  batch_minutes = MAX(batch_minutes, ?)
            WHERE id = ? AND status = 'unassigned' AND claimed_at = ''`
        ).run(macNoColon, base.minutes, macNoColon, claimThreadId, base.minutes, claimSaleId);
        if (Number(claimed.changes) !== 1) throw new Error('claim-taken');
      }
      return creditMacAccount(db, routerId, macNoColon, base.minutes, authMode, {
        txnId,
        source: 'coin',
      });
    })();

    bindMacToken(routerId, macNoColon, accountUsername, expiryAt);
    await propagateTimeToRouter({
      db, routerId, macNoColon, authMode, hybridLocalUsers,
      isExtend: hadRemaining, expiryAt, hadRemaining, accountUsername,
      logTag: 'aircoins',
    });

    const remainingSeconds = Math.max(
      0,
      Math.floor((new Date(expiryAt.replace(' ', 'T') + 'Z').getTime() - Date.now()) / 1000)
    );
    recordRedeem(deviceId, coins, base.minutes);
    // A claimed row already exists and was moved forward above; writing the
    // sale again would count the same pesos twice in the report.
    if (claimSaleId <= 0) {
      recordSale({
        deviceId, routerId, mac: macNoColon, coins, minutes: base.minutes, status: 'ok',
        sessionId, batchCoins, batchMinutes, txnId,
      });
    }
    console.log(`aircoins: vendo ${deviceId} took ${coins} -> ${base.minutes}min for ${macNoColon} (router ${routerId})`);
    return {
      ...base,
      status: 'ok',
      username: accountUsername,
      expiryAt,
      remainingSeconds,
    };
  } catch (error: any) {
    // Losing the race for the row is not a machine fault: no time was credited,
    // so it is reported to the caller and nothing is written to the vendo's
    // status. The coins stay where they were, unclaimed.
    if (String(error.message) === 'claim-taken') {
      console.log(`aircoins: claim on sale ${claimSaleId} was already taken`);
      return { ...base, status: 'error', error: 'claim-taken' };
    }
    recordRedeem(deviceId, coins, 0, error.message);
    if (claimSaleId <= 0) {
      recordSale({ deviceId, routerId, mac: macNoColon, coins, minutes: 0, status: 'error', error: error.message, sessionId, txnId });
    }
    console.error('AirCoins redeem error:', error);
    return { ...base, status: 'error', error: error.message };
  }
}

export interface AirCoinsSessionCredit {
  /** Pulses taken since the last settlement, i.e. what this call priced. */
  pulses: number;
  coins: number;
  minutes: number;
  leftover: number;
  result: AirCoinsSaleResult | null;
}

/** Sessions currently being priced, so two polls cannot pay the same coins. */
const settling = new Set<string>();

/**
 * Prices whatever the machine has taken for this slot and credits it. This is
 * JuanFi's `checkCoin`: every batch of coins is money the moment it lands, so it
 * is committed as soon as the session is polled - not held back until somebody
 * presses SAVE.
 *
 * The price is computed over the WHOLE bank, exactly like the vendo's own
 * calculateAddTime() over totalCoin, and only the difference is credited. Rates
 * are a ladder - 1 peso/10min, 5/1h, 10/2h - so pricing each pulse on its own
 * would hand out ten times the smallest rate for a 10-peso feed and never reach
 * the 2-hour one the operator set.
 *
 * The amount paid is remembered on the session, so polling twice cannot pay
 * twice, and a batch that no rate can cover is left for the next poll rather
 * than swallowed.
 */
export async function settleAirCoinsSession(
  deviceId: number,
  session: AirCoinsSession,
): Promise<AirCoinsSessionCredit> {
  const reported = livePulses(deviceId, session.id);
  const pulses = Math.max(0, reported - session.settledPulses);
  if (!reported) {
    return { pulses, coins: 0, minutes: 0, leftover: 0, result: null };
  }
  // The first coin of the feed starts the transaction: one id from here on, so
  // the whole feed is written to the ledger as one sale.
  const txnId = stampSessionTxn(session.id) || sessionTxnId(session);

  // Two callers reach this at once - the phone polling and the board's own
  // heartbeat - and both read the same stored session.
  if (settling.has(session.id)) {
    return { pulses, coins: 0, minutes: 0, leftover: 0, result: null };
  }
  settling.add(session.id);
  try {
    const total = previewSession(deviceId, reported);
    const paidSeconds = Math.max(0, Math.floor(session.settledSeconds || 0));
    const paidCoins = Math.max(0, Math.floor(session.coins || 0));
    const paidMinutes = Math.round(paidSeconds / 60);
    const minutes = Math.max(0, total.minutes - paidMinutes);
    const coins = Math.max(0, total.coins - paidCoins);

    if (coins <= 0 || minutes <= 0) {
      return { pulses, coins: 0, minutes: 0, leftover: total.leftover, result: null };
    }

    const result = await creditAirCoinsTime(deviceId, session.mac, {
      coins,
      minutes,
      spent: Math.max(0, total.coins - total.leftover),
      leftover: total.leftover,
      applied: total.applied,
      // The row shows the difference, these show what the whole feed came to:
      // a small batch stepping onto a bigger rate tier is the one row that
      // looks like a duplicate credit but is not.
      sessionId: session.id,
      batchCoins: paidCoins + coins,
      batchMinutes: paidMinutes + minutes,
      txnId,
    });
    if (result.status === 'ok') {
      // Only a batch that went through moves the watermark: a failed credit has to
      // stay unpaid so the customer's coins are still worth something next poll.
      recordSettled(session.id, reported, paidSeconds + minutes * 60, {
        coins: paidCoins + coins,
        minutes: paidMinutes + minutes,
      });
    }
    return { pulses, coins, minutes, leftover: total.leftover, result };
  } finally {
    settling.delete(session.id);
  }
}
