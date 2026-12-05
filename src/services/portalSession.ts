import { getDb } from '../database';
import { mikroTikService } from './mikrotik';
import { secondsToLimitUptime, mikrotikTimeToSeconds } from './deviceSessions';
import { accountWindowEnded, hasLots, rebuildAccountTime } from './timeLots';

/*
 * The panel's own "this device's session" operations, in one place.
 *
 * They used to live inside api/portal.ts. The chat responder now has to do the
 * same two things the customer's RESUME button does - unfreeze a paused balance
 * and re-arm a session the panel and the router disagree about - and a second
 * copy of that logic is exactly how paid time starts drifting between the money
 * path and a support path. So the rules live here and both callers read them.
 */

export interface PortalIdentity {
  username: string;
  acct: any;
}

/**
 * The account behind a MAC: normally username = MAC without colons, but after a
 * roam the device presents a NEW MAC while the account keeps the ORIGINAL
 * identity (token binding).
 */
export function resolvePortalIdentity(
  db: any,
  routerId: number,
  macWithColons: string,
  macNoColons: string,
  pausedOnly: boolean,
): PortalIdentity | null {
  const filter = pausedOnly ? 'paused = 1' : 'disabled = 0';
  let acct = db.prepare(
    `SELECT id, username, expiry_at, paused, paid_started_at, radius_profile_id FROM hotspot_users WHERE router_id = ? AND username = ? AND ${filter}`,
  ).get(routerId, macNoColons) as any;
  let username = macNoColons;
  if (!acct) {
    const bound = db.prepare(
      `SELECT username FROM device_sessions
       WHERE router_id = ? AND mac_address = ? AND username <> ''
       ORDER BY last_seen DESC LIMIT 1`,
    ).get(routerId, macWithColons) as any;
    if (bound && bound.username) {
      username = String(bound.username).trim().toUpperCase();
      acct = db.prepare(
        `SELECT id, username, expiry_at, paused, paid_started_at, radius_profile_id FROM hotspot_users WHERE router_id = ? AND username = ? AND ${filter}`,
      ).get(routerId, username) as any;
    }
  }
  if (!acct) return null;
  return { username: String(acct.username).trim().toUpperCase(), acct };
}

/** Frozen balance for a paused identity (device_sessions is the canonical store). */
export function pausedBalance(db: any, routerId: number, macWithColons: string, username: string): number {
  const sess = db.prepare(
    `SELECT remaining_seconds FROM device_sessions
     WHERE router_id = ? AND (mac_address = ? OR (username <> '' AND UPPER(username) = ?))
     ORDER BY last_seen DESC LIMIT 1`,
  ).get(routerId, macWithColons, username) as any;
  return sess ? Math.max(0, Math.floor(Number(sess.remaining_seconds) || 0)) : 0;
}

/** The live active-session row for this device, when the router is reachable. */
export async function liveConnectionFor(routerId: number, macWithColons: string, username: string): Promise<any | null> {
  if (!mikroTikService.isConnected(routerId)) return null;
  const macKey = String(macWithColons || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  const user = String(username || '').toUpperCase();
  try {
    const live = await mikroTikService.getActiveSessions(routerId);
    return (Array.isArray(live) ? live : []).find((conn: any) => {
      const connMac = String(conn.mac || conn['mac-address'] || '').toLowerCase().replace(/[^0-9a-f]/g, '');
      const connUser = String(conn.user || '').toUpperCase();
      return (!!connMac && connMac === macKey) || (!!connUser && connUser === user);
    }) || null;
  } catch {
    return null;
  }
}

export interface SessionFixResult {
  ok: boolean;
  username: string;
  remainingSeconds: number;
  /** Router side: was the live session dropped / were the counters reset. */
  kicked?: boolean;
  reset?: boolean;
  error?: string;
}

/**
 * Unfreeze a paused balance.
 *
 * Same steps as the portal's RESUME button: re-enable the account with
 * `expiry_at = now + frozen balance` (RADIUS then grants exactly that as its
 * Session-Timeout on the next login), reset the router counters and set
 * `limit-uptime` so the full balance applies. It never invents time: the
 * amount restored is the amount that was frozen.
 */
export async function resumePausedSession(params: { routerId: number; mac: string }): Promise<SessionFixResult> {
  const mac = String(params.mac || '').trim().toLowerCase().replace(/-/g, ':');
  const routerId = Number(params.routerId) || 0;
  const macNoColons = mac.replace(/:/g, '').toUpperCase();
  const db = getDb();

  const ident = resolvePortalIdentity(db, routerId, mac, macNoColons, true);
  if (!ident) {
    return { ok: false, username: '', remainingSeconds: 0, error: 'no-paused-session' };
  }

  // Lots are the hard stop: past a lot's Validity Period its leftover is
  // spent, and resuming would hand back time the window already closed on.
  if (accountWindowEnded(db, routerId, ident.acct)) {
    return { ok: false, username: ident.username, remainingSeconds: 0, error: 'no-paused-session' };
  }

  const remaining = pausedBalance(db, routerId, mac, ident.username);
  if (remaining <= 0) {
    return { ok: false, username: ident.username, remainingSeconds: 0, error: 'nothing-to-resume' };
  }

  // The ledger decides what is left when it exists: activate the next lot (the
  // previous one may have been used up) and rebuild the wall clock from
  // everything still owned. Accounts without lots keep the frozen balance.
  let owned = remaining;
  if (hasLots(db, routerId, ident.username)) {
    db.prepare(
      `UPDATE hotspot_users SET disabled = 0, paused = 0, paused_auto = 0, updated_at = datetime('now') WHERE id = ?`,
    ).run(ident.acct.id);
    const rebuilt = rebuildAccountTime(db, routerId, ident.username);
    owned = rebuilt.remaining;
    if (owned <= 0) {
      return { ok: false, username: ident.username, remainingSeconds: 0, error: 'no-paused-session' };
    }
  } else {
    const expiryAt = new Date(Date.now() + remaining * 1000).toISOString().replace('T', ' ').slice(0, 19);
    db.prepare(
      `UPDATE hotspot_users SET disabled = 0, paused = 0, paused_auto = 0, expiry_at = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(expiryAt, ident.acct.id);
  }
  db.prepare(
    `UPDATE device_sessions SET status = 'active', is_online = 0, remaining_seconds = ?, last_seen = datetime('now')
     WHERE router_id = ? AND (mac_address = ? OR (username <> '' AND UPPER(username) = ?))`,
  ).run(owned, routerId, mac, ident.username);

  let reset = false;
  if (mikroTikService.isConnected(routerId)) {
    try {
      await mikroTikService.resetHotspotUserCounters(routerId, ident.username);
      await mikroTikService.setUserUptimeLimit(routerId, ident.username, secondsToLimitUptime(owned));
      reset = true;
    } catch (error: any) {
      // RADIUS still hands out the new expiry on the next login, so this is
      // "not fully applied yet", never a failed fix.
      console.warn('ai-resume: router limits not re-armed:', error.message);
    }
  }

  console.log(`ai-resume: ${ident.username} on router ${routerId} restored ${owned}s`);
  return { ok: true, username: ident.username, remainingSeconds: owned, reset };
}

/**
 * Make the router agree with the panel again.
 *
 * A device can be "connected" with the panel showing time left while the live
 * session's counters were never re-armed (an older top-up, a duplicated user,
 * a router reload). Re-arming means: drop the live session, zero the counters
 * and set `limit-uptime` to the paid balance, so the device's next login starts
 * with exactly what it paid for. Refuses when there is nothing paid to protect.
 */
export async function resyncSession(params: { routerId: number; mac: string; username?: string }): Promise<SessionFixResult> {
  const mac = String(params.mac || '').trim().toLowerCase().replace(/-/g, ':');
  const routerId = Number(params.routerId) || 0;
  const macNoColons = mac.replace(/:/g, '').toUpperCase();
  const db = getDb();

  const ident = resolvePortalIdentity(db, routerId, mac, macNoColons, false);
  const username = String(params.username || '').trim().toUpperCase()
    || (ident ? ident.username : '')
    || macNoColons;
  if (!username) {
    return { ok: false, username: '', remainingSeconds: 0, error: 'unknown-device' };
  }

  // An account whose paid time already ran out owns nothing: the stored
  // balance belongs to a pause, and a non-paused expired account only got this
  // far because the router still had leftover local uptime. Re-arming it would
  // hand back time the panel already spent - the same defect the portal's
  // PAUSE and RESUME now refuse.
  if (accountWindowEnded(db, routerId, ident ? ident.acct : null)) {
    return { ok: false, username, remainingSeconds: 0, error: 'no-paid-time' };
  }
  if (ident && ident.acct && !ident.acct.paused && ident.acct.expiry_at) {
    const ms = new Date(String(ident.acct.expiry_at).replace(' ', 'T') + 'Z').getTime();
    if (Number.isFinite(ms) && ms <= Date.now()) {
      return { ok: false, username, remainingSeconds: 0, error: 'no-paid-time' };
    }
  }

  // Paid balance: the account's wall clock first, then the stored session row.
  let remaining = 0;
  if (ident && ident.acct && ident.acct.expiry_at) {
    const ms = new Date(String(ident.acct.expiry_at).replace(' ', 'T') + 'Z').getTime();
    if (Number.isFinite(ms)) remaining = Math.max(0, Math.floor((ms - Date.now()) / 1000));
  }
  if (remaining <= 0) remaining = pausedBalance(db, routerId, mac, username);
  if (remaining <= 0) {
    return { ok: false, username, remainingSeconds: 0, error: 'no-paid-time' };
  }

  if (!mikroTikService.isConnected(routerId)) {
    return { ok: false, username, remainingSeconds: remaining, error: 'router-offline' };
  }

  let kicked = false;
  try {
    const conn = await liveConnectionFor(routerId, mac, username);
    if (conn) {
      const left = mikrotikTimeToSeconds(conn['session-time-left']);
      // A healthy session already counting the right time needs no repair: the
      // customer would only lose the seconds it takes to log back in.
      if (Number.isFinite(left) && left > 0 && Math.abs(left - remaining) < 60) {
        return { ok: true, username, remainingSeconds: remaining, kicked: false, reset: false };
      }
      await mikroTikService.kickActiveSession(routerId, { mac, username });
      kicked = true;
    }
  } catch (error: any) {
    console.warn('ai-resync: kick failed:', error.message);
  }

  let reset = false;
  try {
    await mikroTikService.resetHotspotUserCounters(routerId, username);
    reset = await mikroTikService.setUserUptimeLimit(routerId, username, secondsToLimitUptime(remaining));
  } catch (error: any) {
    return { ok: false, username, remainingSeconds: remaining, kicked, error: error.message };
  }
  if (!reset) {
    return { ok: false, username, remainingSeconds: remaining, kicked, error: 'router-rejected-limit' };
  }

  db.prepare(
    `UPDATE device_sessions SET remaining_seconds = ?, status = 'active', last_seen = datetime('now')
     WHERE router_id = ? AND (mac_address = ? OR (username <> '' AND UPPER(username) = ?))`,
  ).run(remaining, routerId, mac, username);

  console.log(`ai-resync: ${username} on router ${routerId} re-armed with ${remaining}s (kicked=${kicked})`);
  return { ok: true, username, remainingSeconds: remaining, kicked, reset };
}
