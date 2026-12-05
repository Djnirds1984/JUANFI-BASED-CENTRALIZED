import { getDb } from '../database';
import { mikrotikTimeToSeconds } from './deviceSessions';
import { propagateTimeToRouter } from './timeCredit';
import { advanceQueuedLots } from './timeLots';

/*
 * ONE PURCHASE AT A TIME.
 *
 * The router is only ever granted the purchase that is running; anything bought
 * after it waits in the queue, keeps its own minutes and starts its own clock
 * when its turn comes. That turn-over has to happen a few seconds BEFORE the
 * running purchase ends, otherwise MikroTik cuts the device at the boundary and
 * the customer has to log in again for time they already paid for.
 *
 * The 5s active-device sync already reads every live `session-time-left`, so it
 * is also the natural place to hand the next purchase over: reconcile the
 * ledger with what the router really has left, promote the oldest queued lot
 * (carrying the unspent tail into it) and CoA the live session with the new
 * allowance. Best-effort: a failure here never bills or cuts anybody, it just
 * leaves the queue for the next tick or the next login.
 */

const keyOf = (value: any) => String(value || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();

export async function advancePurchaseQueues(routerId: number, live: any[]): Promise<number> {
  if (!Array.isArray(live) || live.length === 0) return 0;
  const db = getDb();

  let accounts: any[] = [];
  try {
    // Only accounts that hold BOTH a running and a waiting purchase can turn
    // over, so the loop stays empty for the ordinary single-purchase device.
    accounts = db.prepare(
      `SELECT username FROM time_lots
        WHERE router_id = ?
        GROUP BY UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', ''))
       HAVING SUM(CASE WHEN state = 'active' AND seconds_left > 0 THEN 1 ELSE 0 END) > 0
          AND SUM(CASE WHEN state = 'queued' AND seconds_left > 0 THEN 1 ELSE 0 END) > 0`,
    ).all(routerId) as any[];
  } catch {
    return 0;
  }
  if (!accounts.length) return 0;

  const routerRow = db.prepare('SELECT auth_mode, radius_local_users FROM routers WHERE id = ?')
    .get(routerId) as any;
  const authMode = routerRow?.auth_mode || 'api';
  const hybridLocalUsers = Number(routerRow?.radius_local_users) === 1;

  let advanced = 0;
  for (const account of accounts) {
    const key = keyOf(account.username);
    if (!key) continue;
    const conn = live.find((c: any) =>
      keyOf(c.user) === key || keyOf(c.mac || c['mac-address']) === key);
    if (!conn) continue;

    const left = mikrotikTimeToSeconds(conn['session-time-left']);
    if (!Number.isFinite(left)) continue; // no countdown on the router - nothing to turn over

    try {
      const result = advanceQueuedLots(db, routerId, account.username, left);
      if (!result.promoted) continue;
      advanced++;
      await propagateTimeToRouter({
        db,
        routerId,
        macNoColon: key,
        authMode,
        hybridLocalUsers,
        isExtend: true,
        expiryAt: result.expiryAt,
        hadRemaining: true,
        accountUsername: result.username,
        logTag: 'purchase-queue',
      });
      console.log(
        `[queue] ${key} on router ${routerId}: next purchase is running ` +
        `(${result.activeSeconds}s now, ${Math.max(0, result.remaining - result.activeSeconds)}s still queued)`,
      );
    } catch (err: any) {
      console.error(`[queue] ${key} on router ${routerId}: turn-over failed:`, err.message);
    }
  }
  return advanced;
}
