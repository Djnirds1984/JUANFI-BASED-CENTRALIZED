import { getDb } from '../database';
import { getSettings, planCoinAllocation } from './aircoins';
import { creditAirCoinsTime } from './aircoinsSale';

/*
 * The coin the machine took with nobody to credit.
 *
 * A box sells a bank the moment it is offered. When no device is open on the
 * portal and the machine has no fixed sale target, the coins are still money the
 * shop took, so they are logged as `unassigned` instead of refused. The customer
 * who dropped them notices within a minute or two and complains in the chat.
 *
 * This module answers that complaint from the ledger instead of with a promise:
 * it finds the newest unassigned credit at the machine the customer's own
 * network owns, prices it with that machine's rates and moves the SAME row onto
 * their device. Keeping the row is what makes it safe - reservations,
 * bookkeeping and revenue stay one row, so the pesos cannot be counted or paid
 * twice, and a second customer complaining about the same coins is told the
 * credit was already claimed.
 *
 * Everything here is deliberately narrow:
 *   - only this customer's own machine (id resolved from their network),
 *   - only the last few minutes, not the whole day,
 *   - only a credit nobody has claimed yet,
 *   - only once per conversation per hour,
 *   - and never when this device already received its own credit at that
 *     machine after the unassigned one was taken: then the missing coins are
 *     somebody else's, and staff has to look.
 */

/** How far back a complaint may reach. Short by design: the coins have to still
 *  be the last thing that machine sold with no owner. */
const CLAIM_WINDOW_MINUTES = 15;

/** One customer, one claim per hour: a second complaint is not a second sale. */
const CLAIM_HOLD_MINUTES = 60;

export type CoinClaimStatus =
  | 'claimed'
  | 'already-claimed'
  | 'already-credited'
  | 'none'
  | 'no-device'
  | 'no-rate'
  | 'error';

export interface CoinClaimResult {
  status: CoinClaimStatus;
  coins: number;
  minutes: number;
  saleId: number;
  remainingSeconds: number;
  /** How many minutes ago the coins were taken (or the row was claimed). */
  minutesAgo: number | null;
  /** Unclaimed credits still left at that machine, for the operator's eye. */
  moreUnclaimed: number;
  error?: string;
}

function empty(status: CoinClaimStatus, extra: Partial<CoinClaimResult> = {}): CoinClaimResult {
  return {
    status,
    coins: 0,
    minutes: 0,
    saleId: 0,
    remainingSeconds: 0,
    minutesAgo: null,
    moreUnclaimed: 0,
    ...extra,
  };
}

function minutesSince(stamp: any): number | null {
  const text = String(stamp || '').trim();
  if (!text) return null;
  const ms = new Date(text.replace(' ', 'T') + (text.indexOf('T') === -1 ? 'Z' : '')).getTime();
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.round((Date.now() - ms) / 60000));
}

/**
 * Move one unassigned coin credit from a machine onto a customer's device.
 *
 * The caller supplies the machine (from the customer's own network) and the
 * MAC the time belongs to; nothing about the amount is taken from the model or
 * the customer - the ledger row is the only source of coins, and the machine's
 * own rates decide the minutes.
 */
export async function claimUnassignedCredit(opts: {
  deviceId: number;
  macNoColon: string;
  threadId?: number;
}): Promise<CoinClaimResult> {
  const deviceId = Math.max(0, Math.floor(Number(opts.deviceId) || 0));
  const mac = String(opts.macNoColon || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  const threadId = Math.max(0, Math.floor(Number(opts.threadId) || 0));
  if (deviceId <= 0) return empty('no-device');
  if (!/^[0-9A-F]{12}$/.test(mac)) return empty('no-device');

  const db = getDb();
  const window = `-${CLAIM_WINDOW_MINUTES} minutes`;
  const macKey = "REPLACE(REPLACE(UPPER(mac), ':', ''), '-', '')";

  try {
    // 1. This conversation already won a claim. The next message is not a new
    //    coin drop, and paying it again is how a chat becomes a free-time
    //    machine.
    if (threadId > 0) {
      const mine = db.prepare(
        `SELECT id, coins, minutes, claimed_at FROM aircoins_sales
          WHERE claim_thread_id = ? AND claimed_at <> ''
            AND claimed_at >= datetime('now', ?)
          ORDER BY id DESC LIMIT 1`,
      ).get(threadId, `-${CLAIM_HOLD_MINUTES} minutes`) as any;
      if (mine) {
        return empty('already-claimed', {
          coins: Number(mine.coins) || 0,
          minutes: Number(mine.minutes) || 0,
          saleId: Number(mine.id) || 0,
          minutesAgo: minutesSince(mine.claimed_at),
        });
      }
    }

    // 2. The newest credit the machine took with nobody to credit.
    const row = db.prepare(
      `SELECT id, coins, created_at FROM aircoins_sales
        WHERE device_id = ? AND status = 'unassigned' AND mac = '' AND coins > 0
          AND claimed_at = '' AND created_at >= datetime('now', ?)
        ORDER BY id DESC LIMIT 1`,
    ).get(deviceId, window) as any;

    // 3. This device's own coins arrived at that machine - either after the
    //    unassigned row was taken, or with no unassigned row at all. Nothing is
    //    missing for this customer, and the older unclaimed money is somebody
    //    else's, so it is left alone.
    const own = db.prepare(
      `SELECT id, coins, minutes, created_at FROM aircoins_sales
        WHERE device_id = ? AND status = 'ok' AND ${macKey} = ?
          AND created_at >= datetime('now', ?)
        ORDER BY id DESC LIMIT 1`,
    ).get(deviceId, mac, window) as any;
    if (own && (!row || String(own.created_at) > String(row.created_at))) {
      return empty('already-credited', {
        coins: Number(own.coins) || 0,
        minutes: Number(own.minutes) || 0,
        saleId: Number(own.id) || 0,
        minutesAgo: minutesSince(own.created_at),
      });
    }

    // 4. Somebody claimed a credit here in the last minutes. That is the
    //    answer to this complaint too - the coins are already somebody's.
    if (!row) {
      const claimed = db.prepare(
        `SELECT id, coins, minutes, claimed_at FROM aircoins_sales
          WHERE device_id = ? AND claimed_at <> '' AND claimed_at >= datetime('now', ?)
          ORDER BY id DESC LIMIT 1`,
      ).get(deviceId, window) as any;
      if (claimed) {
        return empty('already-claimed', {
          coins: Number(claimed.coins) || 0,
          minutes: Number(claimed.minutes) || 0,
          saleId: Number(claimed.id) || 0,
          minutesAgo: minutesSince(claimed.claimed_at),
        });
      }
      return empty('none');
    }

    // 5. Price the coins exactly like a coin insert: the same ladder of rates,
    //    over the whole bank, so a claim is worth what the drop was worth.
    const coins = Math.max(0, Math.floor(Number(row.coins) || 0));
    const saleId = Number(row.id) || 0;
    const plan = planCoinAllocation(getSettings(deviceId).rates, coins);
    if (plan.minutes <= 0) {
      return empty('no-rate', { coins, saleId, minutesAgo: minutesSince(row.created_at) });
    }

    const result = await creditAirCoinsTime(deviceId, mac, {
      coins,
      minutes: plan.minutes,
      spent: plan.spent,
      leftover: plan.leftover,
      applied: plan.applied.map((rate) => rate.name),
      claimSaleId: saleId,
      claimThreadId: threadId,
    });

    if (result.status !== 'ok') {
      const taken = String(result.error || '') === 'claim-taken';
      return empty(taken ? 'already-claimed' : 'error', {
        coins,
        saleId,
        minutesAgo: minutesSince(row.created_at),
        error: result.error,
      });
    }

    const more = db.prepare(
      `SELECT COUNT(*) AS n FROM aircoins_sales
        WHERE device_id = ? AND status = 'unassigned' AND mac = '' AND coins > 0
          AND claimed_at = '' AND created_at >= datetime('now', ?)`,
    ).get(deviceId, window) as any;

    console.log(`coin-claim: sale ${saleId} (${coins} coins from ${row.created_at}) -> ${mac}, ${plan.minutes}min`);
    return {
      status: 'claimed',
      coins,
      minutes: plan.minutes,
      saleId,
      remainingSeconds: result.remainingSeconds,
      minutesAgo: minutesSince(row.created_at),
      moreUnclaimed: Number(more?.n) || 0,
    };
  } catch (error: any) {
    console.error('coin-claim: could not check the ledger:', error?.message || error);
    return empty('error', { error: error?.message || String(error) });
  }
}
