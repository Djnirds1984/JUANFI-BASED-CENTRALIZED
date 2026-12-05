import { stampUtc, paidWindowStatus, PaidWindowStatus } from './validityWindow';

/*
 * Time sold as LOTS, one per coin transaction.
 *
 * Each purchase keeps its own minutes and its own Validity Period clock. The
 * oldest lot is burned first: only when it is used up (or its window ends) does
 * the next lot become ACTIVE and start its own clock. The customer sees one
 * total in the portal; the panel keeps the transactions apart so a lot that is
 * never used can be closed on its own deadline instead of silently extending
 * every later purchase.
 *
 * `hotspot_users.expiry_at` stays the single number RADIUS hands the router: it
 * is rebuilt as `now + sum(seconds_left of live lots)` on every credit, pause,
 * resume and sweep. The router never learns about lots - it cannot.
 *
 * States: queued (not started) -> active (clock running) -> consumed (burned to
 * zero) or expired (window ended with time left, which is dropped).
 */

export type TimeLotState = 'queued' | 'active' | 'consumed' | 'expired';

/**
 * Whether a purchase may be frozen. A consumable purchase never is: its clock
 * keeps running whether the device is online or not.
 */
export type TimeLotRule = 'pausable' | 'consumable';

export interface TimeLotInput {
  routerId: number;
  username: string;
  /** Seconds bought by this transaction. */
  seconds: number;
  /** Minutes as the operator sold them (for the portal list). */
  minutes: number;
  /** Profile Validity Period at purchase time; 0 = no deadline. */
  validitySeconds: number;
  /** Pausable (default) or consumable. */
  rule?: TimeLotRule | string;
  /** Coin-slot transaction id: further batches of one feed add to the same lot. */
  txnId?: string;
  source?: string;
}

const keyOf = (username: any) => String(username || '').trim().toUpperCase();

/*
 * The same account is spelled several ways: the portal asks for
 * `4C3488A431ED` (MAC without colons, which is also what device_sessions and
 * the router use), while the hotspot_users row - and therefore the lot - can
 * be `4c:34:88:a4:31:ed`. Every ledger lookup therefore compares with
 * separators stripped instead of demanding one exact spelling, otherwise the
 * portal reports the paid time but an empty purchase list.
 */
const matchOf = (username: any) => keyOf(username).replace(/[:\-.\s]/g, '');
const macColonsOf = (username: any): string => {
  const key = matchOf(username);
  return /^[0-9A-F]{12}$/.test(key) ? (key.toLowerCase().match(/.{2}/g) || []).join(':') : '';
};

/** All live seconds this account still owns (active + queued). */
export function liveSeconds(db: any, routerId: number, username: string): number {
  const row = db.prepare(
    `SELECT COALESCE(SUM(seconds_left), 0) AS s FROM time_lots
     WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
       AND state IN ('active', 'queued')`,
  ).get(routerId, matchOf(username)) as any;
  return Math.max(0, Math.floor(Number(row?.s) || 0));
}

/**
 * Seconds owned by the purchase that is RUNNING right now (0 = nothing runs).
 *
 * This is the number the router is allowed to see: one purchase at a time.
 * Whatever waits in the queue keeps its own minutes and its own clock until its
 * turn, so a coin drop after a voucher cannot be burned while it waits.
 */
export function activeSeconds(db: any, routerId: number, username: string): number {
  const row = db.prepare(
    `SELECT COALESCE(SUM(seconds_left), 0) AS s FROM time_lots
     WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
       AND state = 'active' AND seconds_left > 0`,
  ).get(routerId, matchOf(username)) as any;
  return Math.max(0, Math.floor(Number(row?.s) || 0));
}

/** Seconds waiting for their turn behind the running purchase. */
export function queuedSeconds(db: any, routerId: number, username: string): number {
  const row = db.prepare(
    `SELECT COALESCE(SUM(seconds_left), 0) AS s FROM time_lots
     WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
       AND state = 'queued' AND seconds_left > 0`,
  ).get(routerId, matchOf(username)) as any;
  return Math.max(0, Math.floor(Number(row?.s) || 0));
}

/**
 * The running purchase that owns the clock: the oldest live ACTIVE lot.
 */
export function runningLot(db: any, routerId: number, username: string): any | null {
  return db.prepare(
    `SELECT * FROM time_lots
     WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
       AND state = 'active' AND seconds_left > 0
     ORDER BY id LIMIT 1`,
  ).get(routerId, matchOf(username)) as any || null;
}

export function hasLots(db: any, routerId: number, username: string): boolean {
  const row = db.prepare(
    `SELECT 1 AS v FROM time_lots WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ? LIMIT 1`,
  ).get(routerId, matchOf(username)) as any;
  return !!row;
}

/**
 * Does this account still hold time that must NOT be pausable? While a
 * consumable lot is live (running or waiting its turn) the account-wide answer
 * is yes. The PORTAL and the pause guards use `hasConsumableRunning` instead:
 * each purchase keeps its own rule, so a consumable code waiting in the queue
 * must not take PAUSE away from pausable time that is running now.
 */
export function hasConsumableTime(db: any, routerId: number, username: string): boolean {
  const row = db.prepare(
    `SELECT 1 AS v FROM time_lots WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
       AND COALESCE(rule, 'pausable') = 'consumable'
       AND state IN ('active', 'queued') AND seconds_left > 0 LIMIT 1`,
  ).get(routerId, matchOf(username)) as any;
  return !!row;
}

/**
 * Does the purchase that is RUNNING forbid pausing right now?
 *
 * Rules belong to each purchase. Pausable time keeps PAUSE even while a
 * consumable voucher waits in the queue; once only consumable time is left
 * running, PAUSE disappears. Buying more time cannot bring it back - the new
 * purchase waits in the queue with its own rule - until every second of the
 * running consumable purchase is spent and the next purchase starts.
 */
export function hasConsumableRunning(db: any, routerId: number, username: string): boolean {
  const row = db.prepare(
    `SELECT 1 AS v FROM time_lots WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
       AND COALESCE(rule, 'pausable') = 'consumable'
       AND state = 'active' AND seconds_left > 0 LIMIT 1`,
  ).get(routerId, matchOf(username)) as any;
  return !!row;
}

/**
 * Close every ACTIVE lot whose window already ended, dropping what was left.
 * Returns the seconds dropped so the caller can tell the operator (and kick a
 * live session that still holds the old, larger allowance).
 */
export function expireDueLots(
  db: any,
  routerId: number,
  username: string,
  at: number = Date.now(),
): { droppedSeconds: number; lots: number } {
  const due = db.prepare(
    `SELECT id, txn_id, seconds_left FROM time_lots
     WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
       AND state = 'active'
       AND expires_at IS NOT NULL AND expires_at <> '' AND expires_at <= ?`,
  ).all(routerId, matchOf(username), stampUtc(at)) as any[];
  let dropped = 0;
  for (const lot of due) {
    const left = Math.max(0, Math.floor(Number(lot.seconds_left) || 0));
    dropped += left;
    db.prepare(
      `UPDATE time_lots SET state = 'expired', seconds_left = 0, updated_at = datetime('now') WHERE id = ?`,
    ).run(lot.id);
  }
  return { droppedSeconds: dropped, lots: due.length };
}

/**
 * The lot that owns the account's clock right now: the oldest live one. A
 * queued lot is promoted here and only then starts its Validity Period, so a
 * purchase waits its turn instead of expiring behind the customer's back.
 */
export function promoteNextLot(
  db: any,
  routerId: number,
  username: string,
  at: number = Date.now(),
): any | null {
  const active = db.prepare(
    `SELECT * FROM time_lots
     WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
       AND state = 'active' AND seconds_left > 0
     ORDER BY id LIMIT 1`,
  ).get(routerId, matchOf(username)) as any;
  if (active) return active;

  const next = db.prepare(
    `SELECT * FROM time_lots
     WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
       AND state = 'queued' AND seconds_left > 0
     ORDER BY id LIMIT 1`,
  ).get(routerId, matchOf(username)) as any;
  if (!next) return null;

  const validitySec = Math.max(0, Number(next.validity_seconds) || 0);
  const startsAt = stampUtc(at);
  const expiresAt = validitySec > 0 ? stampUtc(at + validitySec * 1000) : null;
  db.prepare(
    `UPDATE time_lots SET state = 'active', starts_at = ?, expires_at = ?, updated_at = datetime('now')
     WHERE id = ?`,
  ).run(startsAt, expiresAt, next.id);
  console.log(
    `[lots] ${keyOf(username)} lot ${next.id}${next.txn_id ? ` (${next.txn_id})` : ''} is now active: ` +
    `${next.seconds_left}s, ${expiresAt ? `expires ${expiresAt} UTC` : 'no deadline'}`,
  );
  return { ...next, state: 'active', starts_at: startsAt, expires_at: expiresAt };
}

/**
 * Recompute the account from its lots and publish the derived values:
 * `hotspot_users.expiry_at` (what RADIUS hands out) and the frozen balance in
 * `device_sessions`. A paused account keeps `expiry_at` NULL - the pause
 * invariant - and only sees its balance refreshed.
 */
export function rebuildAccountTime(
  db: any,
  routerId: number,
  username: string,
  at: number = Date.now(),
): { remaining: number; expiryAt: string; active: any | null; activeSeconds: number } {
  expireDueLots(db, routerId, username, at);
  const active = promoteNextLot(db, routerId, username, at);
  const remaining = liveSeconds(db, routerId, username);
  // ONE PURCHASE AT A TIME. `expiry_at` is the single number RADIUS and the
  // CoA hand to the router, so it is the end of the RUNNING purchase only.
  // Queued time is never granted up front: it waits for its turn and is handed
  // over by `advanceQueuedLots` when the running purchase is about to end.
  const running = Math.max(0, Math.floor(Number(active?.seconds_left) || 0));
  const expiryAt = running > 0 ? stampUtc(at + running * 1000) : stampUtc(at - 1000);

  // Publish to EVERY spelling of the identity: RADIUS reads one row while the
  // panel may read another, and a duplicate left behind would keep showing the
  // old expiry. Paused rows keep their NULL wall clock (the pause invariant).
  db.prepare(
    `UPDATE hotspot_users SET expiry_at = ?, updated_at = datetime('now')
      WHERE router_id = ?
        AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
        AND COALESCE(paused, 0) <> 1`,
  ).run(expiryAt, routerId, matchOf(username));
  const macColon = macColonsOf(username);
  db.prepare(
    `UPDATE device_sessions
        SET remaining_seconds = ?, total_seconds = MAX(total_seconds, ?)
      WHERE router_id = ? AND ((? <> '' AND mac_address = ?)
        OR (username <> '' AND UPPER(REPLACE(REPLACE(username, ':', ''), '-', '')) = ?))`,
  ).run(remaining, remaining, routerId, macColon, macColon, matchOf(username));

  return { remaining, expiryAt, active, activeSeconds: running };
}

/**
 * Hand the NEXT purchase to a session that is still running.
 *
 * `liveLeft` is the router's own `session-time-left` for the running purchase.
 * While it is above the lead window nothing happens. Once it drops into it,
 * what is left of the running lot is carried into the oldest queued lot (so no
 * paid second is lost), that lot is promoted with a fresh window, and the
 * account is republished - the caller CoAs the live session with the returned
 * `expiryAt` instead of letting the router cut the customer off at the boundary
 * between two purchases.
 */
export function advanceQueuedLots(
  db: any,
  routerId: number,
  username: string,
  liveLeft: number,
  at: number = Date.now(),
  leadSeconds: number = 20,
): { promoted: boolean; expiryAt: string; username: string; activeSeconds: number; remaining: number } {
  const empty = { promoted: false, expiryAt: '', username: '', activeSeconds: 0, remaining: 0 };
  const queued = db.prepare(
    `SELECT * FROM time_lots
     WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
       AND state = 'queued' AND seconds_left > 0
     ORDER BY id LIMIT 1`,
  ).get(routerId, matchOf(username)) as any;
  if (!queued) return { ...empty, remaining: liveSeconds(db, routerId, username) };

  // The router is the truth about what the running purchase just spent: burn
  // the difference from the oldest lot before deciding whose turn it is.
  const left = Math.max(0, Math.floor(Number(liveLeft) || 0));
  const queuedSec = queuedSeconds(db, routerId, username);
  reconcileTimeLots(db, routerId, username, left + queuedSec);

  const running = runningLot(db, routerId, username);
  const runningSec = running ? Math.max(0, Math.floor(Number(running.seconds_left) || 0)) : 0;
  if (runningSec > Math.max(0, leadSeconds)) {
    return { ...empty, username: String(queued.username || ''), activeSeconds: runningSec,
      remaining: liveSeconds(db, routerId, username) };
  }

  // Carry the unspent tail into the lot that takes over, close the finished
  // purchase, and let the rebuild promote the queue (it starts its window now).
  // When the ledger already closed the running lot, the router's own remainder
  // is the truth and is carried instead of being dropped.
  const carry = runningSec > 0 ? Math.min(left, runningSec) : left;
  const total = Math.max(0, Math.floor(Number(queued.seconds_left) || 0)) + carry;
  db.prepare(
    `UPDATE time_lots SET seconds_left = ?, minutes = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(total, Math.ceil(total / 60), queued.id);
  if (running) {
    db.prepare(
      `UPDATE time_lots SET state = 'consumed', seconds_left = 0, updated_at = datetime('now') WHERE id = ?`,
    ).run(running.id);
  }

  const rebuilt = rebuildAccountTime(db, routerId, queued.username, at);
  console.log(
    `[lots] ${keyOf(queued.username)} next purchase took over: ${total}s ` +
    `${queued.txn_id ? `(${queued.txn_id}) ` : ''}${rebuilt.expiryAt} UTC`,
  );
  return {
    promoted: true,
    expiryAt: rebuilt.expiryAt,
    username: String(queued.username || ''),
    activeSeconds: rebuilt.activeSeconds,
    remaining: rebuilt.remaining,
  };
}

/**
 * Add a purchase. A coin feed is ONE transaction even though its batches are
 * credited one poll at a time, so a repeated `txnId` adds to that lot instead of
 * opening a second one with its own clock.
 */
export function addTimeLot(db: any, input: TimeLotInput): number {
  const username = keyOf(input.username);
  const seconds = Math.max(0, Math.floor(Number(input.seconds) || 0));
  const minutes = Math.max(0, Math.floor(Number(input.minutes) || 0));
  const validitySec = Math.max(0, Math.floor(Number(input.validitySeconds) || 0));
  const txnId = String(input.txnId || '').trim();
  const source = String(input.source || 'coin');
  const rule: TimeLotRule = input.rule === 'consumable' ? 'consumable' : 'pausable';

  if (txnId) {
    const existing = db.prepare(
      `SELECT id FROM time_lots
       WHERE router_id = ?
         AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
         AND txn_id = ? AND state IN ('active', 'queued')
       ORDER BY id LIMIT 1`,
    ).get(input.routerId, matchOf(username), txnId) as any;
    if (existing) {
      db.prepare(
        `UPDATE time_lots SET seconds_left = seconds_left + ?, minutes = minutes + ?,
           updated_at = datetime('now') WHERE id = ?`,
      ).run(seconds, minutes, existing.id);
      return Number(existing.id);
    }
  }

  const result = db.prepare(
    `INSERT INTO time_lots
       (router_id, username, txn_id, source, rule, minutes, seconds_left, validity_seconds, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', datetime('now'), datetime('now'))`,
  ).run(input.routerId, username, txnId, source, rule, minutes, seconds, validitySec);
  const id = Number(result.lastInsertRowid) || 0;
  console.log(
    `[lots] ${username} bought ${minutes}min (${seconds}s) as lot ${id}` +
    `${txnId ? ` txn ${txnId}` : ''}${rule === 'consumable' ? ' (consumable, no pause)' : ''}` +
    `${validitySec > 0 ? `, window ${validitySec}s from activation` : ', no deadline'}`,
  );
  return id;
}

/**
 * Accounts that predate lots (or were credited by an older build) keep the time
 * they already hold: it is seeded as one ACTIVE lot so nothing is lost and the
 * FIFO order starts from the oldest purchase still alive.
 */
export function seedLegacyLot(
  db: any,
  routerId: number,
  username: string,
  validitySeconds: number,
  at: number = Date.now(),
): number {
  if (hasLots(db, routerId, username)) return 0;
  // Duplicate rows (compact `AABB..` next to colon-form `aa:bb:..`) can hold
  // different expiries; the account owns the BEST one, exactly what the credit
  // path stacks on. Reading only the newest row dropped that balance.
  const accts = db.prepare(
    `SELECT expiry_at, paused FROM hotspot_users
     WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?`,
  ).all(routerId, matchOf(username)) as any[];
  let leftover = 0;
  for (const row of accts) {
    if (!row?.expiry_at) continue;
    const ms = new Date(String(row.expiry_at).replace(' ', 'T') + 'Z').getTime();
    if (Number.isFinite(ms)) leftover = Math.max(leftover, Math.floor((ms - at) / 1000));
  }
  leftover = Math.max(0, leftover);
  if (leftover <= 0 && accts.some((row) => Number(row.paused) === 1)) {
    const macColon = macColonsOf(username);
    const sess = db.prepare(
      `SELECT remaining_seconds FROM device_sessions
       WHERE router_id = ? AND ((? <> '' AND mac_address = ?)
         OR (username <> '' AND UPPER(REPLACE(REPLACE(username, ':', ''), '-', '')) = ?))
       ORDER BY last_seen DESC LIMIT 1`,
    ).get(routerId, macColon, macColon, matchOf(username)) as any;
    leftover = Math.max(0, Math.floor(Number(sess?.remaining_seconds) || 0));
  }
  if (leftover <= 0) return 0;

  const validitySec = Math.max(0, Math.floor(Number(validitySeconds) || 0));
  db.prepare(
    `INSERT INTO time_lots
       (router_id, username, txn_id, source, minutes, seconds_left, validity_seconds,
        state, starts_at, expires_at, created_at, updated_at)
     VALUES (?, ?, '', 'legacy', ?, ?, ?, 'active', ?, ?, datetime('now'), datetime('now'))`,
  ).run(
    routerId,
    keyOf(username),
    Math.ceil(leftover / 60),
    leftover,
    validitySec,
    stampUtc(at),
    validitySec > 0 ? stampUtc(at + validitySec * 1000) : null,
  );
  console.log(`[lots] ${keyOf(username)} opened with ${leftover}s carried over as the first lot`);
  return leftover;
}

/** Burn `seconds` from the account oldest-first (active lot before queued). */
export function debitTimeLots(db: any, routerId: number, username: string, seconds: number): number {
  let left = Math.max(0, Math.floor(Number(seconds) || 0));
  if (left <= 0) return 0;
  const lots = db.prepare(
    `SELECT id, state, seconds_left FROM time_lots
     WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
       AND state IN ('active', 'queued') AND seconds_left > 0
     ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, id`,
  ).all(routerId, matchOf(username)) as any[];
  let debited = 0;
  for (const lot of lots) {
    if (left <= 0) break;
    const take = Math.min(left, Math.max(0, Math.floor(Number(lot.seconds_left) || 0)));
    if (take <= 0) continue;
    const remaining = Math.max(0, Math.floor(Number(lot.seconds_left) || 0) - take);
    db.prepare(
      `UPDATE time_lots SET seconds_left = ?, state = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(remaining, remaining > 0 ? lot.state : 'consumed', lot.id);
    left -= take;
    debited += take;
  }
  return debited;
}

export interface PortalLot {
  txnId: string;
  source: string;
  rule: string;
  minutes: number;
  leftSeconds: number;
  state: string;
  boughtAt: string;
  startsAt: string | null;
  expiresAt: string | null;
}

/** What the portal shows under the total: which transaction owns which time. */
export function listTimeLots(db: any, routerId: number, username: string): PortalLot[] {
  const rows = db.prepare(
    `SELECT txn_id, source, COALESCE(rule, 'pausable') AS rule, minutes, seconds_left, state,
            created_at, starts_at, expires_at
     FROM time_lots
     WHERE router_id = ?
       AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
       AND state IN ('active', 'queued')
     ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, id`,
  ).all(routerId, matchOf(username)) as any[];
  return rows.map((row) => ({
    txnId: String(row.txn_id || ''),
    source: String(row.source || 'coin'),
    rule: String(row.rule || 'pausable'),
    minutes: Math.max(0, Number(row.minutes) || 0),
    leftSeconds: Math.max(0, Number(row.seconds_left) || 0),
    state: String(row.state || 'queued'),
    boughtAt: String(row.created_at || ''),
    startsAt: row.starts_at ? String(row.starts_at) : null,
    expiresAt: row.expires_at ? String(row.expires_at) : null,
  }));
}

/**
 * Bring the ledger down to what the account really still owns. `targetSeconds`
 * is the authoritative balance (the router's live session-time-left at a pause,
 * or expiry_at - now while online); whatever is missing was used and is burned
 * oldest-lot-first. Never invents time: a target above the ledger is ignored.
 */
export function reconcileTimeLots(
  db: any,
  routerId: number,
  username: string,
  targetSeconds: number,
): number {
  const target = Math.max(0, Math.floor(Number(targetSeconds) || 0));
  const live = liveSeconds(db, routerId, username);
  if (live <= target) return 0;
  return debitTimeLots(db, routerId, username, live - target);
}

/**
 * Has this account's paid time run out? Lots answer it directly once they
 * exist; accounts that never bought through the lot ledger fall back to the
 * purchase-window rule so their behaviour does not change.
 */
export function accountWindowEnded(
  db: any,
  routerId: number,
  acct: any,
  nowMs: number = Date.now(),
): boolean {
  if (!acct) return false;
  if (hasLots(db, routerId, acct.username)) {
    // Close any active lot whose own deadline passed before answering: its
    // leftover is not time the customer may resume.
    expireDueLots(db, routerId, acct.username, nowMs);
    return liveSeconds(db, routerId, acct.username) <= 0;
  }
  const legacy: PaidWindowStatus = paidWindowStatus(db, acct, nowMs);
  return legacy.ended;
}
