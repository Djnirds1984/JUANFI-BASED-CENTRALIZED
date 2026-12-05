import crypto from 'crypto';
import { getDb } from '../database';
import { mikroTikService, ActiveSession } from './mikrotik';
import { isAutoPauseOfflineEnabled } from './sessionSettings';
import { stampUtc } from './validityWindow';
import { accountWindowEnded, hasConsumableRunning, hasLots, liveSeconds, rebuildAccountTime } from './timeLots';
import { config } from '../config';

/**
 * Roaming device sessions.
 *
 * One row per browser (`session_token`, never expires) with the *current* MAC
 * binding. When the phone roams to another SSID of the hotspot system the
 * portal posts the token + new MAC, we re-bind, kick the old live session and
 * restore the remaining time by setting `limit-uptime` on the hotspot user.
 *
 * The token IS the device: every path that meets a device (portal init, credit,
 * the 5s sync, pause) has to reuse the token it already owns. Minting one per
 * MAC handed a phone whose MAC changes - randomized MAC, another SSID - a
 * second identity carrying a copy of its own balance, and the browser kept a
 * third one: the paid time then sat on rows the device never logged in with.
 */

const TOKEN_BYTES = 24; // 192-bit token -> 48 hex chars

const nowStamp = (): string => new Date().toISOString().replace('T', ' ').slice(0, 19);

/**
 * When each online session was FIRST seen missing from the router's active
 * table (session id -> { routerId, at }).
 *
 * A single 5s poll without the device is not a disconnect: roaming between
 * SSIDs, a re-auth and a partially read `/ip/hotspot/active` table all look
 * exactly the same. Pausing on that first miss froze the balance (disabled
 * account + RADIUS reject) while the phone was still associated to the SSID,
 * which customers reported as being "disconnected". `syncSessionsWithDevices`
 * now leaves the row untouched until the absence has lasted
 * `config.autoPauseOfflineGraceSec` seconds.
 */
const missingSince = new Map<number, { routerId: number; at: number }>();

export function generateSessionToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString('hex');
}

export function normalizeMac(raw: any): string {
  return String(raw || '').trim().toLowerCase().replace(/-/g, ':');
}

export function isValidToken(token: any): token is string {
  return typeof token === 'string' && /^[a-f0-9]{48}$/.test(token);
}

/**
 * MikroTik/RouterOS time -> seconds.
 *
 * RouterOS returns `session-time-left` / `limit-uptime` in the duration form
 * `1w2d3h4m5s` (e.g. `8m18s`, `1h2m3s`), while some firmware/CLI paths use the
 * clock form `HH:MM:SS` / `NdHH:MM:SS`. Handle both, plus `infinity` / ``.
 *
 * NOTE: reading only the leading digits (the old behaviour) turned `8m18s`
 * into `8` seconds - which is why the portal showed ~8s while the panel showed
 * 08:18.
 */
export function mikrotikTimeToSeconds(value: any): number {
  const str = String(value ?? '').trim().toLowerCase();
  if (!str || str === 'infinity' || str === 'unlimited') return Infinity;

  // Duration form: 1w2d3h4m5s (any subset, in that order).
  const dur = str.match(/^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (dur && (dur[1] || dur[2] || dur[3] || dur[4] || dur[5])) {
    return (
      (parseInt(dur[1] || '0', 10) * 604800) +
      (parseInt(dur[2] || '0', 10) * 86400) +
      (parseInt(dur[3] || '0', 10) * 3600) +
      (parseInt(dur[4] || '0', 10) * 60) +
      parseInt(dur[5] || '0', 10)
    );
  }

  // Clock form: [Nd]HH:MM:SS or MM:SS.
  const daysMatch = str.match(/^(\d+)d/);
  const days = daysMatch ? parseInt(daysMatch[1], 10) : 0;

  const clock = str.includes(':') ? str.slice(str.indexOf(':') - 2) : str;
  const parts = clock.split(':').map((p) => parseInt(p, 10) || 0);
  let seconds = days * 86400;
  if (parts.length === 3) seconds += parts[0] * 3600 + parts[1] * 60 + parts[2];
  else if (parts.length === 2) seconds += parts[0] * 60 + parts[1];
  else if (parts.length === 1 && !daysMatch) seconds += parts[0] || 0;
  return seconds;
}

/** Seconds -> MikroTik `limit-uptime` value (`00:45:10` / `1d02:30:00`). */
export function secondsToLimitUptime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const clock = `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return days > 0 ? `${days}d${clock}` : clock;
}

/** Voucher / hotspot-user credentials so the portal can log back in silently. */
function lookupCredentials(username: string): { password: string | null; profile: string | null } {
  const db = getDb();
  const voucher = db
    .prepare('SELECT password, profile FROM vouchers WHERE username = ? ORDER BY id DESC LIMIT 1')
    .get(username) as any;
  if (voucher) return { password: voucher.password || null, profile: voucher.profile || null };

  const user = db
    .prepare('SELECT password, profile FROM hotspot_users WHERE username = ? ORDER BY id DESC LIMIT 1')
    .get(username) as any;
  if (user) return { password: user.password || null, profile: user.profile || null };

  return { password: null, profile: null };
}

/**
 * A MAC can only be bound to one session. If another session currently owns it
 * (e.g. the device logged in with a fresh browser on this SSID), unbind that
 * session instead of failing on the unique index.
 */
function freeMac(routerId: number, mac: string, exceptSessionId: number): void {
  if (!mac) return;
  const db = getDb();
  const holder = db
    .prepare('SELECT id FROM device_sessions WHERE router_id = ? AND mac_address = ? AND id <> ?')
    .get(routerId, mac, exceptSessionId) as any;
  if (holder) {
    db.prepare("UPDATE device_sessions SET mac_address = '', previous_mac = ?, last_seen = ? WHERE id = ?")
      .run(mac, nowStamp(), holder.id);
  }
}

/**
 * Make `session` the owner of `mac`, recording the MAC it walks away from.
 *
 * Every path that already knows which token belongs to a device (the token the
 * browser presented, the token of its account, the live connection in the 5s
 * sync) calls this: the token stays, only the MAC binding moves. `username` is
 * only ever filled in when the row has none - a MAC-like name must not replace
 * the paid identity, or the next restore loses the account.
 */
function adoptMac(session: any, opts: {
  routerId: number;
  mac: string;
  server?: string;
  username?: string;
  reason: string;
  now: string;
}): void {
  const db = getDb();
  const oldMac = normalizeMac(session.mac_address);
  const rebind = !!opts.mac && opts.mac !== oldMac;

  const apply = db.transaction(() => {
    if (rebind) {
      freeMac(opts.routerId, opts.mac, session.id);
      db.prepare(
        `UPDATE device_sessions SET mac_address = ?, previous_mac = ?,
           hotspot_server = COALESCE(NULLIF(?, ''), hotspot_server),
           last_rebind_at = ?, last_seen = ? WHERE id = ?`
      ).run(opts.mac, oldMac || null, opts.server || '', opts.now, opts.now, session.id);
      db.prepare(
        'INSERT INTO session_bindings (session_id, old_mac, new_mac, hotspot_server, reason) VALUES (?, ?, ?, ?, ?)'
      ).run(session.id, oldMac, opts.mac, opts.server || '', opts.reason);
    } else {
      db.prepare(
        `UPDATE device_sessions SET hotspot_server = COALESCE(NULLIF(?, ''), hotspot_server), last_seen = ? WHERE id = ?`
      ).run(opts.server || '', opts.now, session.id);
    }
    if (opts.username && !session.username) {
      db.prepare('UPDATE device_sessions SET username = ? WHERE id = ?').run(opts.username, session.id);
    }
  });
  apply();

  if (rebind) {
    session.mac_address = opts.mac;
    session.previous_mac = oldMac;
  }
  if (opts.username && !session.username) session.username = opts.username;
}

/**
 * A row folded into another one by the duplicate-token heal keeps its token so
 * a browser that still holds it is not logged out: send it to the row that now
 * carries the account.
 */
function resolveCanonicalSession(session: any): any | null {
  if (!session || session.status !== 'merged') return session || null;
  return findSessionByUsername(String(session.username || ''), session.router_id) || session;
}

export interface SessionInitResult {
  token: string;
  created: boolean;
}

/**
 * First visit of a device: issue (or reuse) its permanent token.
 *
 * `token` is the one the browser already holds. When it is valid the device is
 * simply re-bound to the MAC it shows up with and the SAME token comes back -
 * a second token would be a second identity with its own copy of the balance.
 */
export function initSession(params: {
  mac: any;
  ip?: string;
  server?: string;
  routerId?: number;
  token?: any;
}): SessionInitResult {
  const db = getDb();
  const routerId = params.routerId || 1;
  const mac = normalizeMac(params.mac);
  const now = nowStamp();

  const presented = resolveCanonicalSession(getSessionByToken(params.token));
  if (presented) {
    adoptMac(presented, { routerId, mac, server: params.server, reason: 'token-rebind', now });
    return { token: presented.session_token, created: false };
  }

  if (mac) {
    const existing = db
      .prepare('SELECT session_token FROM device_sessions WHERE router_id = ? AND mac_address = ?')
      .get(routerId, mac) as any;
    if (existing) {
      db.prepare('UPDATE device_sessions SET last_seen = ? WHERE id = (SELECT id FROM device_sessions WHERE session_token = ?)')
        .run(now, existing.session_token);
      return { token: existing.session_token, created: false };
    }
  }

  const token = generateSessionToken();
  try {
    db.prepare(
      `INSERT INTO device_sessions (session_token, mac_address, router_id, hotspot_server, status, first_seen, last_seen)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`
    ).run(token, mac, routerId, params.server || '', now, now);
  } catch (err) {
    // Lost a race with a concurrent init for the same MAC - reuse the winner.
    const existing = mac
      ? (db.prepare('SELECT session_token FROM device_sessions WHERE router_id = ? AND mac_address = ?').get(routerId, mac) as any)
      : null;
    if (existing) return { token: existing.session_token, created: false };
    throw err;
  }

  return { token, created: true };
}

/**
 * The token that owns an account, re-bound to the MAC the device is on now.
 *
 * Server-side credits know the account, not the browser: attach the time to the
 * token that already tracks that account (the one the browser holds) instead of
 * minting one for the current MAC. Falls back to a fresh token only for a
 * device that owns neither.
 */
export function tokenForAccount(params: {
  routerId?: number;
  mac: any;
  username?: string;
  server?: string;
}): string {
  const db = getDb();
  const routerId = params.routerId || 1;
  const mac = normalizeMac(params.mac);
  const username = String(params.username || '').trim();

  if (username) {
    // Prefer the row that already owns this MAC - that is the token /session/init
    // hands this browser - then whatever the device was last online with.
    const existing = db.prepare(
      `SELECT * FROM device_sessions
       WHERE router_id = ? AND username <> '' AND UPPER(username) = UPPER(?)
         AND status <> 'merged'
       ORDER BY CASE WHEN mac_address = ? THEN 0 ELSE 1 END,
                is_online DESC, last_seen DESC, id DESC
       LIMIT 1`
    ).get(routerId, username, mac) as any;
    if (existing) {
      adoptMac(existing, { routerId, mac, server: params.server, reason: 'credit', now: nowStamp() });
      return existing.session_token;
    }
  }

  return initSession({ mac, server: params.server, routerId }).token;
}

/** Look up a session by its (never expiring) token. */
export function getSessionByToken(token: any): any | null {
  if (!isValidToken(token)) return null;
  const db = getDb();
  const row = db.prepare('SELECT * FROM device_sessions WHERE session_token = ?').get(token) as any;
  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null; // defensive: tokens are non-expiring
  return row;
}

export interface RestoreResult {
  restore: boolean;
  reason?: string;
  username?: string;
  password?: string | null;
  remaining?: number;
  rebind?: boolean;
  token?: string;
}

/**
 * Find the best live session for a username (used when the browser token was
 * lost on SSID switch — e.g. captive-portal mini-browser with isolated
 * storage — but the device already authenticated on another SSID/MAC).
 */
export function findSessionByUsername(username: string, routerId?: number): any | null {
  const name = String(username || '').trim();
  if (!name) return null;
  const db = getDb();
  const rows = (
    routerId
      ? db
          .prepare(
            `SELECT * FROM device_sessions WHERE username = ? AND router_id = ?
               AND status <> 'merged'
             ORDER BY is_online DESC, last_seen DESC, id DESC LIMIT 5`
          )
          .all(name, routerId)
      : db
          .prepare(
            `SELECT * FROM device_sessions WHERE username = ?
               AND status <> 'merged'
             ORDER BY is_online DESC, last_seen DESC, id DESC LIMIT 5`
          )
          .all(name)
  ) as any[];
  // Prefer a row that actually still has time left.
  return (
    rows.find((r) => Number(r.remaining_seconds) > 0) ||
    rows[0] ||
    null
  );
}

/**
 * Roam restore: the portal presents the cookie token (possibly from another
 * SSID, with a new MAC). We re-bind, kick the old live session and set
 * `limit-uptime` so the new login starts with the tracked remaining time.
 */
export async function restoreSession(params: {
  token: any;
  mac: any;
  ip?: string;
  server?: string;
  routerId?: number;
}): Promise<RestoreResult> {
  // The browser may still present a token that the duplicate-token heal folded
  // into another row: follow it to the row that now owns the account.
  const session = resolveCanonicalSession(getSessionByToken(params.token));
  if (!session) return { restore: false, reason: 'unknown-token' };
  if (!session.username) return { restore: false, reason: 'never-logged-in' };

  // Remaining time: prefer the synced session value, but fall back to the
  // account's PAID expiry (hotspot_users.expiry_at) so a valid account still
  // restores even if the session-time sync lagged behind.
  let remaining = Math.max(0, Number(session.remaining_seconds) || 0);
  if (remaining <= 0) {
    const db0 = getDb();
    const key = String(session.username).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    const acct = db0.prepare(
      `SELECT expiry_at FROM hotspot_users
       WHERE router_id = ? AND disabled = 0
         AND (LOWER(username) = LOWER(?)
              OR ( ? <> '' AND UPPER(REPLACE(REPLACE(username, ':', ''), '-', '')) = ?))
       ORDER BY id DESC LIMIT 1`
    ).get(session.router_id, session.username, key.length === 12 ? key : '', key) as any;
    if (acct?.expiry_at) {
      const exp = new Date(String(acct.expiry_at).replace(' ', 'T') + 'Z').getTime();
      if (Number.isFinite(exp)) remaining = Math.max(0, Math.floor((exp - Date.now()) / 1000));
    }
  }

  // Consumed time must NOT come back from a stale session balance. When the
  // account's wall-clock expiry has passed (and it is not genuinely paused),
  // whatever remaining_seconds the row still holds is already spent — sync
  // snapshots freeze at the last seen value. Granting it made the portal
  // auto-login with phantom 3s/59s sessions forever, so the router never
  // dropped the device to the captive portal. Zero the stale balance and
  // refuse; a top-up/redeem re-arms the account, a real pause keeps paused=1.
  const dbG = getDb();
  const gKey = String(session.username).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  const guardAcct = dbG.prepare(
    `SELECT disabled, paused, expiry_at FROM hotspot_users
     WHERE router_id = ?
       AND (LOWER(username) = LOWER(?)
            OR (? <> '' AND UPPER(REPLACE(REPLACE(username, ':', ''), '-', '')) = ?))
     ORDER BY id DESC LIMIT 1`
  ).get(session.router_id, session.username, gKey.length === 12 ? gKey : '', gKey) as any;
  if (guardAcct && Number(guardAcct.paused) !== 1) {
    const gExp = guardAcct.expiry_at
      ? new Date(String(guardAcct.expiry_at).replace(' ', 'T') + 'Z').getTime()
      : NaN;
    const consumed = Number.isFinite(gExp) && gExp <= Date.now();
    // Logged-out / disabled accounts without an expiry must not restore
    // either — RADIUS rejects their re-login anyway.
    const inactive = Number(guardAcct.disabled) === 1 && !guardAcct.expiry_at;
    if (consumed || inactive) {
      dbG.prepare(
        `UPDATE device_sessions SET remaining_seconds = 0, status = 'expired', is_online = 0, last_seen = datetime('now') WHERE id = ?`
      ).run(session.id);
      return { restore: false, reason: consumed ? 'expired' : 'disabled', username: session.username };
    }
  }

  if (session.status === 'expired' || remaining <= 0) {
    return { restore: false, reason: 'no-time-remaining', username: session.username };
  }

  const routerId = params.routerId || session.router_id;
  const newMac = normalizeMac(params.mac);
  const oldMac = session.mac_address;
  const rebind = !!newMac && !!oldMac && newMac !== oldMac;

  // A paused session stays paused across roams: the account is disabled, so a
  // silent re-login here would be rejected by RADIUS anyway. Still re-bind the
  // token to the new MAC (the device legitimately owns it) so check-session on
  // the new SSID resolves the frozen balance and the portal keeps showing the
  // paused panel with RESUME. No router kick / limit-uptime while paused.
  //
  // IMPORTANT: device_sessions.status is NOT authoritative for a user pause.
  // The background sync writes 'paused' for any session that merely went
  // OFFLINE with time left (and logout reports do too), and it can flip a real
  // paused row back to 'active' while the router still lists the session.
  // Only the account's paused flag decides: otherwise offline-then-returning
  // devices get stuck on a "paused" panel that /resume refuses (the account
  // was never paused).
  const dbChk = getDb();
  const nameKey = String(session.username).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  const acctChk = dbChk.prepare(
    `SELECT id, username, paused, paused_auto, expiry_at, paid_started_at, radius_profile_id FROM hotspot_users
     WHERE router_id = ?
       AND (LOWER(username) = LOWER(?)
            OR (? <> '' AND UPPER(REPLACE(REPLACE(username, ':', ''), '-', '')) = ?))
     ORDER BY id DESC LIMIT 1`
  ).get(session.router_id, session.username, nameKey.length === 12 ? nameKey : '', nameKey) as any;
  let paused = !!acctChk && Number(acctChk.paused) === 1;

  // Auto-pause only protects a purchase that still owns time inside its own
  // lot window. Once every lot is spent - or the active lot's deadline closed -
  // the row becomes a normal expired account instead of being resumed (or left
  // showing a paused balance the customer can never use).
  if (acctChk && accountWindowEnded(dbChk, session.router_id, acctChk)) {
    dbChk.prepare(
      `UPDATE hotspot_users SET paused = 0, paused_auto = 0, expiry_at = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).run(stampUtc(Date.now() - 1000), acctChk.id);
    dbChk.prepare(
      `UPDATE device_sessions SET status = 'expired', remaining_seconds = 0 WHERE id = ?`
    ).run(session.id);
    console.log(
      `restoreSession: ${session.username} on router ${session.router_id} validity window closed - paid time expired`
    );
    paused = false;
  } else if (paused && acctChk && Number(acctChk.paused_auto) === 1 && remaining > 0) {
    // Auto-pause is a safety net, not a decision the customer made: the sync
    // froze the account because the phone briefly dropped off the router. The
    // device has just presented this token, so it is back — unfreeze it and
    // continue as a normal restore. Leaving it paused put a RESUME panel in
    // front of a customer who never asked to pause ("my time is gone"), and each
    // of those was a manual tap before any internet came back.
    //
    // The ledger decides the balance: rebuilding it also promotes the next lot
    // when the active one was used up, so a resumed session never keeps a wall
    // clock that outlives the lots behind it.
    dbChk.prepare(
      `UPDATE hotspot_users SET disabled = 0, paused = 0, paused_auto = 0, updated_at = datetime('now') WHERE id = ?`
    ).run(acctChk.id);
    if (hasLots(dbChk, session.router_id, acctChk.username)) {
      const rebuilt = rebuildAccountTime(dbChk, session.router_id, acctChk.username);
      if (rebuilt.remaining > 0) remaining = rebuilt.remaining;
    } else {
      const expiryAt = new Date(Date.now() + remaining * 1000).toISOString().replace('T', ' ').slice(0, 19);
      dbChk.prepare(
        `UPDATE hotspot_users SET expiry_at = ?, updated_at = datetime('now') WHERE id = ?`
      ).run(expiryAt, acctChk.id);
    }
    dbChk.prepare(
      `UPDATE device_sessions SET status = 'active', remaining_seconds = ?, last_seen = datetime('now') WHERE id = ?`
    ).run(remaining, session.id);
    console.log(`restoreSession: auto-resumed ${session.username} on router ${session.router_id} with ${remaining}s`);
    paused = false;
  }

  // Same-MAC restore: the session may still be LIVE on the router (the portal
  // reloads while connected). Kicking it here disconnects a working session
  // and the re-login then races the router — the user sees the time vanish
  // seconds after starting. Only a real roam (new MAC) frees the old slot;
  // when this device is already online, just report the live balance.
  //
  // The question is "is THIS device online", i.e. the MAC it is presenting
  // now. Answering it with the session's stored MAC was the bug behind the
  // field reports: after a roam the stored MAC is the OLD one, so the phone's
  // fresh session under its new MAC read as "no session", the next restore
  // kicked it by username (killing real internet) and the portal tried again.
  let liveSnapshot: ActiveSession[] | null = null;
  let liveCurrentMac = false;
  if (!paused && mikroTikService.isConnected(routerId)) {
    try {
      const live = await mikroTikService.getActiveSessions(routerId);
      liveSnapshot = Array.isArray(live) ? live : [];
      const newKey = String(newMac || '').replace(/[^0-9a-f]/g, '');
      const oldKey = String(oldMac || '').replace(/[^0-9a-f]/g, '');
      const nameU = String(session.username).toUpperCase();
      liveCurrentMac = liveSnapshot.some((c: ActiveSession) => {
        const cMac = String(c.mac || '').replace(/[^0-9a-f]/g, '');
        const cUser = String(c.user || '').toUpperCase();
        // Without a current MAC (portal did not send one) fall back to the
        // stored identity, exactly like before.
        if (newKey) return cMac === newKey;
        return (!!oldKey && cMac === oldKey) || (!!nameU && cUser === nameU);
      });
    } catch (err) {
      console.error(`restoreSession live check failed for session ${session.id}:`, (err as Error).message);
    }
  }

  if (!paused && !liveCurrentMac && mikroTikService.isConnected(routerId)) {
    // Fast roam: run the two independent router jobs CONCURRENTLY instead of
    // sequentially. Kicking the old SSID's live session and re-arming the
    // account for the next login used to cost 4-6 serial round trips; now the
    // kick overlaps the counter reset + limit-uptime wave, so the portal gets
    // its credentials back ~2 waves sooner and the device leaves the captive
    // portal faster.
    //
    // 1) free the shared-users slot - the old session may still be live on SSID-A
    const kickOld = (async () => {
      try {
        await mikroTikService.kickActiveSession(routerId, {
          mac: oldMac,
          username: session.username,
          // Never the device in hand: it is about to log in again.
          exceptMac: newMac,
          // Reuse the snapshot already read above instead of asking the router
          // for the same table a second time.
          sessions: liveSnapshot || undefined,
        });
      } catch (err) {
        console.error(`restoreSession kick failed for session ${session.id}:`, (err as Error).message);
      }
    })();

    // 2) the next login must start with the remaining time. IMPORTANT:
    // `limit-uptime` is measured against the user's *accumulated* uptime, so
    // reset the counters first — otherwise the already-used time is subtracted
    // AGAIN from the new limit and the user loses time on every roam.
    const rearmAccount = (async () => {
      try {
        await mikroTikService.resetHotspotUserCounters(routerId, session.username);
        const applied = await mikroTikService.setUserUptimeLimit(
          routerId,
          session.username,
          secondsToLimitUptime(remaining)
        );
        if (!applied) {
          // Normal on a full-RADIUS router: local device users are purged, so
          // there is nothing to clamp and RADIUS sends Session-Timeout on the
          // next accept. Not a failure - do not log it as one.
          console.log(`restoreSession: no local user ${session.username} on router ${routerId} (RADIUS supplies the timeout)`);
        }
      } catch (err) {
        console.error(`restoreSession limit-uptime failed for session ${session.id}:`, (err as Error).message);
      }
    })();

    await Promise.all([kickOld, rearmAccount]);
  }

  const db = getDb();
  const now = nowStamp();
  try {
    const apply = db.transaction(() => {
      freeMac(routerId, newMac, session.id);
      if (rebind) {
        db.prepare(
          `UPDATE device_sessions SET mac_address = ?, previous_mac = ?,
             hotspot_server = COALESCE(NULLIF(?, ''), hotspot_server),
             last_rebind_at = ?, last_seen = ?, is_online = 0
           WHERE id = ?`
        ).run(newMac, oldMac, params.server || '', now, now, session.id);
        db.prepare(
          'INSERT INTO session_bindings (session_id, old_mac, new_mac, hotspot_server, reason) VALUES (?, ?, ?, ?, ?)'
        ).run(session.id, oldMac, newMac, params.server || '', paused ? 'roam-paused' : 'roam');
      } else {
        db.prepare(
          `UPDATE device_sessions SET hotspot_server = COALESCE(NULLIF(?, ''), hotspot_server), last_seen = ? WHERE id = ?`
        ).run(params.server || '', now, session.id);
      }
    });
    apply();
  } catch (err) {
    console.error(`restoreSession DB update failed for session ${session.id}:`, (err as Error).message);
    return { restore: false, reason: 'db-error' };
  }

  if (paused) {
    return { restore: false, reason: 'paused', username: session.username, remaining, rebind, token: session.session_token };
  }

  // The same MAC is already live on the router: nothing to restore — a
  // re-login here would only race the working session. The portal shows the
  // balance and lets the live sync keep it fresh.
  if (liveCurrentMac) {
    return { restore: false, reason: 'already-online', username: session.username, remaining, rebind, token: session.session_token };
  }

  return {
    restore: true,
    username: session.username,
    password: session.password || lookupCredentials(session.username).password,
    remaining,
    rebind,
    token: session.session_token,
  };
}

/**
 * Called by the portal right after a successful login on any SSID: finalises
 * the token <-> MAC binding and adopts MikroTik's session-time-left.
 */
export function bindSession(params: {
  token?: any;
  mac: any;
  username: string;
  server?: string;
  sessionTimeLeft?: any;
  routerId?: number;
}): { ok: boolean; token: string } {
  const db = getDb();
  const routerId = params.routerId || 1;
  const mac = normalizeMac(params.mac);
  const username = String(params.username || '');
  const now = nowStamp();
  const incomingToken = isValidToken(params.token) ? String(params.token) : null;

  let session = incomingToken ? resolveCanonicalSession(getSessionByToken(incomingToken)) : null;
  if (!session && mac) {
    session = db
      .prepare("SELECT * FROM device_sessions WHERE router_id = ? AND mac_address = ? AND status <> 'merged'")
      .get(routerId, mac) as any;
  }
  // STRICT token+MAC binding: a different device presenting the same voucher
  // username but WITHOUT this session's token must NOT adopt it — that would
  // let anyone who knows the voucher steal the remaining time. Username-only
  // adoption was removed for this reason. The genuine roam path is:
  // same device carries its token cookie -> /session/restore rebinds the
  // token to the new MAC -> status page binds with the SAME (adopted) token.
  const adoptedByUsername = false;
  if (!session) {
    session = getSessionByToken(initSession({ mac, server: params.server, routerId }).token);
  }
  if (!session) throw new Error('Could not create device session');

  const creds = lookupCredentials(username);
  const left = mikrotikTimeToSeconds(params.sessionTimeLeft);
  const remaining = left === Infinity ? session.remaining_seconds : left;
  const macChanged = !!mac && !!session.mac_address && mac !== session.mac_address;

  const set: string[] = [];
  const args: any[] = [];
  const put = (column: string, value: any) => {
    set.push(`${column} = ?`);
    args.push(value);
  };

  if (mac) {
    freeMac(routerId, mac, session.id);
    put('mac_address', mac);
  }
  if (macChanged) put('previous_mac', session.mac_address);
  // Identity guard: the portal's post-login bind submits the name it logged in
  // with — usually the CURRENT MAC. When this session already tracks a paid
  // account under a DIFFERENT (original) identity (roam / voucher redeem onto
  // an older account), a MAC-like username must not clobber it: check-session
  // and the next roam restore would lose the paid account and the portal would
  // show "no time" while the device is online. Keep the original identity
  // unless the incoming MAC name has its own enabled account.
  let bindUsername = username;
  if (username && session.username && username.toUpperCase() !== String(session.username).toUpperCase()) {
    const incomingKey = username.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    const currentKey = String(session.username).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    if (incomingKey.length === 12 && incomingKey !== currentKey) {
      const acctByName = (name: string, key: string): any =>
        db.prepare(
          `SELECT id FROM hotspot_users
           WHERE router_id = ? AND disabled = 0
             AND (LOWER(username) = LOWER(?)
                  OR (? <> '' AND UPPER(REPLACE(REPLACE(username, ':', ''), '-', '')) = ?))
           ORDER BY id DESC LIMIT 1`
        ).get(routerId, name, key.length === 12 ? key : '', key);
      const originalAcct = acctByName(String(session.username), currentKey);
      const incomingAcct = acctByName(username, incomingKey);
      if (originalAcct && !incomingAcct) bindUsername = String(session.username);
    }
  }
  if (bindUsername) put('username', bindUsername);
  if (creds.password && !session.password) put('password', creds.password);
  if (creds.profile && !session.profile) put('profile', creds.profile);
  if (params.server) put('hotspot_server', params.server);
  if (left !== Infinity) {
    put('remaining_seconds', remaining);
    put('total_seconds', Math.max(session.total_seconds, remaining));
  }
  put('status', remaining <= 0 ? 'expired' : 'active');
  put('is_online', 1);
  put('last_seen', now);
  if (macChanged) put('last_rebind_at', now);

  const apply = db.transaction(() => {
    db.prepare(`UPDATE device_sessions SET ${set.join(', ')} WHERE id = ?`).run(...args, session.id);
    if (macChanged) {
      db.prepare(
        'INSERT INTO session_bindings (session_id, old_mac, new_mac, hotspot_server, reason) VALUES (?, ?, ?, ?, ?)'
      ).run(session.id, session.mac_address, mac, params.server || '', 'login');
    }
  });
  apply();

  return { ok: true, token: session.session_token };
}


/** Portal status page / pause / logout events for a token. */
export function updateSessionState(params: {
  token: any;
  event?: string;
  remaining?: any;
}): { ok: boolean; reason?: string; remaining?: number } {
  const session = getSessionByToken(params.token);
  if (!session) return { ok: false, reason: 'unknown-token' };

  const db = getDb();
  const now = nowStamp();
  const event = String(params.event || 'active');

  let remaining = session.remaining_seconds;
  if (params.remaining !== undefined && params.remaining !== null && params.remaining !== '') {
    const left = mikrotikTimeToSeconds(params.remaining);
    if (left !== Infinity) remaining = Math.max(0, Math.floor(left));
  }

  let status = session.status;
  if (remaining <= 0) status = 'expired';
  else if (event === 'pause' || event === 'logout') status = 'paused';
  else if (event === 'active') status = 'active';

  const isOnline = event === 'active' ? 1 : 0;

  db.prepare(
    `UPDATE device_sessions SET remaining_seconds = ?, total_seconds = MAX(total_seconds, ?),
       status = ?, is_online = ?, last_seen = ? WHERE id = ?`
  ).run(remaining, remaining, status, isOnline, now, session.id);

  return { ok: true, remaining };
}

/**
 * Auto-pause a device that dropped off the router (RADIUS > Session Settings).
 *
 * Without this the account keeps its wall-clock `expiry_at`, so bought time
 * drains while the phone is away and the customer pays for time nobody used.
 * Freezing mirrors the portal's /pause exactly (disabled account, `paused`
 * flag, expiry cleared, balance stored in device_sessions) so the portal then
 * offers RESUME with the frozen balance.
 *
 * The caller guarantees the session has no live connection, so no router kick
 * is needed. Returns true when the account was paused.
 */
function autoPauseOfflineSession(db: any, session: any, now: string): boolean {
  if (!isAutoPauseOfflineEnabled()) return false;

  const nameKey = String(session.username || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  const acct = db.prepare(
    `SELECT id, username, disabled, paused, expiry_at FROM hotspot_users
     WHERE router_id = ?
       AND (LOWER(username) = LOWER(?)
            OR (? <> '' AND UPPER(REPLACE(REPLACE(username, ':', ''), '-', '')) = ?))
     ORDER BY id DESC LIMIT 1`
  ).get(session.router_id, session.username, nameKey.length === 12 ? nameKey : '', nameKey) as any;

  // Nothing to freeze: no account behind the session, the account is already
  // paused (frozen earlier) or was disabled on purpose (logout / admin).
  if (!acct) return false;
  if (Number(acct.paused) === 1) return false;
  if (Number(acct.disabled) === 1) return false;

  // Consumable time is sold without a pause: the clock keeps running while the
  // phone is away, otherwise walking out of range would freeze it for free.
  // Only the purchase that is RUNNING counts - a consumable voucher waiting in
  // the queue has not started, so pausable time running now still freezes.
  if (hasConsumableRunning(db, session.router_id, acct.username)) return false;

  let remaining = Math.max(0, Math.floor(Number(session.remaining_seconds) || 0));
  if (hasLots(db, session.router_id, acct.username)) {
    // One purchase at a time: the frozen balance is everything still owned.
    // Queued purchases resume with the account even though only the running
    // one is on the router's clock.
    remaining = liveSeconds(db, session.router_id, acct.username);
  } else if (acct.expiry_at) {
    const expiryMs = new Date(String(acct.expiry_at).replace(' ', 'T') + 'Z').getTime();
    if (Number.isFinite(expiryMs)) {
      const left = Math.max(0, Math.floor((expiryMs - Date.now()) / 1000));
      // Whichever clock ran out first wins, so a pause never hands back more
      // time than the customer still had.
      remaining = remaining > 0 ? Math.min(remaining, left) : left;
    }
  }
  if (remaining <= 0) return false;

  db.transaction(() => {
    db.prepare(
      "UPDATE hotspot_users SET disabled = 1, paused = 1, paused_auto = 1, expiry_at = NULL, updated_at = datetime('now') WHERE id = ?"
    ).run(acct.id);
    db.prepare(
      "UPDATE device_sessions SET remaining_seconds = ?, status = 'paused', is_online = 0, last_seen = ? WHERE id = ?"
    ).run(remaining, now, session.id);
  })();

  console.log(`auto-pause (offline): ${acct.username} on router ${session.router_id} frozen at ${remaining}s`);
  return true;
}

/**
 * True when the same account/MAC is still live under ANOTHER router (fresh
 * heartbeat only, so a dead router's stale `is_online` rows can't block a real
 * pause forever). Roaming across controllers leaves the OLD router's row
 * missing indefinitely while the customer is actively online elsewhere.
 */
function stillLiveElsewhere(db: any, session: any): boolean {
  const mac = String(session.mac_address || '');
  const username = String(session.username || '');
  if (!mac && !username) return false;
  const fresh = new Date(Date.now() - Math.max(120, config.autoPauseOfflineGraceSec * 2) * 1000)
    .toISOString().replace('T', ' ').slice(0, 19);
  const row = db.prepare(
    `SELECT 1 AS v FROM device_sessions
     WHERE router_id <> ? AND is_online = 1 AND last_seen >= ?
       AND ((? <> '' AND mac_address = ?) OR (? <> '' AND username = ?))
     LIMIT 1`
  ).get(session.router_id, fresh, mac, mac, username, username) as any;
  return !!row;
}

/**
 * Keep every session in sync with the live MikroTik sessions (runs from the
 * existing 5s background loop). While a device is offline its remaining time
 * freezes (pause semantics), matching the portal's pause/logout flow.
 *
 * "Offline" means continuously absent for `config.autoPauseOfflineGraceSec`
 * seconds, not absent from one snapshot - see `missingSince`.
 */
export function syncSessionsWithDevices(routerId: number, live: any[]): void {
  const db = getDb();
  const now = nowStamp();
  const nowMs = Date.now();
  const graceMs = config.autoPauseOfflineGraceSec * 1000;

  const byMac = new Map<string, any>();
  const byUser = new Map<string, any>();
  for (const conn of live || []) {
    const mac = normalizeMac(conn.mac || conn['mac-address']);
    // Case/whitespace-insensitive: a login that differs only in case must not
    // read as "missing from the router" (that used to trigger a false pause).
    const user = String(conn.user || '').trim().toLowerCase();
    if (mac && !byMac.has(mac)) byMac.set(mac, conn);
    if (user && !byUser.has(user)) byUser.set(user, conn);
  }

  // Only the rows that can change on this tick: sessions the router says are
  // online (they may go missing and need the freeze) and rows still marked
  // active (they can fall to 'expired'). Scanning every historical row - 700+
  // on the live shop - ran a statement per row every 5s for rows that could
  // only ever fall through every branch below.
  const sessions = db
    .prepare(
      `SELECT * FROM device_sessions
        WHERE router_id = ? AND (is_online = 1 OR status = 'active')`
    )
    .all(routerId) as any[];

  // Track which live connections are already represented by a session row so
  // we can seed the untracked ones below (keeps the Sessions tab in sync with
  // Active Devices even when the portal could not reach the controller).
  const trackedConns = new Set<any>();

  for (const session of sessions) {
    const sessionUser = String(session.username || '').trim().toLowerCase();
    const conn =
      (session.mac_address && byMac.get(session.mac_address)) ||
      (sessionUser && byUser.get(sessionUser)) ||
      null;

    if (conn) trackedConns.add(conn);

    if (conn) {
      missingSince.delete(session.id);
      const left = mikrotikTimeToSeconds(conn['session-time-left']);
      const remaining = left === Infinity ? session.remaining_seconds : Math.max(0, Math.floor(left));
      const status = remaining <= 0 ? 'expired' : 'active';
      db.prepare(
        `UPDATE device_sessions SET remaining_seconds = ?, status = ?, is_online = 1, last_seen = ?,
           hotspot_server = COALESCE(NULLIF(?, ''), hotspot_server)
         WHERE id = ?`
      ).run(remaining, status, now, String(conn.server || ''), session.id);
    } else if (session.is_online === 1) {
      // Absent from THIS snapshot - not necessarily offline. A roam, a re-auth
      // or a partial active-table read produces the same single miss, so the
      // row is left untouched until the absence has lasted the grace window.
      const miss = missingSince.get(session.id);
      if (!miss) {
        missingSince.set(session.id, { routerId, at: nowMs });
        if (graceMs > 0) {
          console.log(
            `session ${session.id} (${session.username || session.mac_address}) missing from ` +
            `router ${routerId}; waiting up to ${config.autoPauseOfflineGraceSec}s for it to reappear`
          );
          continue;
        }
      } else if (nowMs - miss.at < graceMs) {
        continue;
      }
      missingSince.delete(session.id);

      // Cross-controller roam: the account is online under another router, so
      // this row is missing only because the device left this one. Freezing it
      // would cut off a customer who never left the WiFi coverage.
      if (stillLiveElsewhere(db, session)) {
        console.log(
          `auto-pause skipped: ${session.username || session.mac_address} is still online on ` +
          `another router (session ${session.id})`
        );
        continue;
      }

      // Gone for longer than the grace window: freeze the paid balance
      // (opt-in, RADIUS > Session Settings) instead of letting the wall clock
      // keep draining.
      if (session.remaining_seconds > 0) autoPauseOfflineSession(db, session, now);
      const status = session.remaining_seconds <= 0 ? 'expired' : 'paused';
      db.prepare('UPDATE device_sessions SET is_online = 0, status = ?, last_seen = ? WHERE id = ?')
        .run(status, now, session.id);
    } else if (session.status === 'active' && session.remaining_seconds <= 0) {
      db.prepare("UPDATE device_sessions SET status = 'expired' WHERE id = ?").run(session.id);
    }
  }

  // Drop grace timers whose session was deleted/replaced so the map cannot
  // grow across restarts of the sync loop.
  const knownSessionIds = new Set(sessions.map((session) => session.id));
  for (const [sessionId, miss] of missingSince) {
    if (miss.routerId === routerId && !knownSessionIds.has(sessionId)) missingSince.delete(sessionId);
  }

  // Seed a session row for every live connection that has no row yet. This is
  // the server-side counterpart of the portal's /session/init + /session/bind:
  // when a phone can't reach the controller pre-login (walled-garden), the
  // token never gets created, so the Sessions tab would stay empty even though
  // the device shows under Active Devices. Seeding here keeps them consistent.
  // We skip MAC-less connections so the (router_id, mac_address) unique index
  // stays clean; if a MAC slot is already taken we just update that row.
  const seedInsert = db.prepare(
    `INSERT INTO device_sessions (session_token, mac_address, router_id, hotspot_server, username, status,
        total_seconds, remaining_seconds, is_online, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?, 1, ?, ?)`
  );

  for (const conn of live || []) {
    if (trackedConns.has(conn)) continue;
    const mac = normalizeMac(conn.mac || conn['mac-address']);
    if (!mac) continue; // only track connections we can dedupe by MAC

    // Respect the unique (router_id, mac_address) index: if a row already owns
    // this MAC under this router, adopt/refresh it instead of inserting a dup.
    const existing = db
      .prepare("SELECT id FROM device_sessions WHERE router_id = ? AND mac_address = ? AND status <> 'merged'")
      .get(routerId, mac) as any;
    if (existing) {
      db.prepare(
        `UPDATE device_sessions SET is_online = 1, status = 'active',
           hotspot_server = COALESCE(NULLIF(?, ''), hotspot_server),
           username = COALESCE(NULLIF(?, ''), username),
           last_seen = ? WHERE id = ?`
      ).run(String(conn.server || ''), String(conn.user || ''), now, existing.id);
      continue;
    }

    // The account already owns a token (the one the browser carries). Minting a
    // second one here is how a phone collected a copy of its own balance under
    // every MAC it used - adopt the account's token and just move its MAC.
    const user = String(conn.user || '').trim();
    if (user) {
      const owned = db
        .prepare(
          `SELECT * FROM device_sessions WHERE router_id = ? AND username <> ''
             AND UPPER(username) = UPPER(?) AND status <> 'merged'
           ORDER BY is_online DESC, last_seen DESC, id DESC LIMIT 1`
        )
        .get(routerId, user) as any;
      if (owned) {
        adoptMac(owned, { routerId, mac, server: String(conn.server || ''), reason: 'sync-adopt', now });
        db.prepare(
          `UPDATE device_sessions SET is_online = 1, status = 'active',
             hotspot_server = COALESCE(NULLIF(?, ''), hotspot_server), last_seen = ?
           WHERE id = ?`
        ).run(String(conn.server || ''), now, owned.id);
        continue;
      }
    }

    const left = mikrotikTimeToSeconds(conn['session-time-left']);
    // Unlimited sessions report "infinity"; store 0 remaining but keep the row
    // active - the next sync tick refines it from the live session-time-left.
    const remaining = left === Infinity ? 0 : Math.max(0, Math.floor(left));
    const token = generateSessionToken();
    seedInsert.run(
      token,
      mac,
      routerId,
      String(conn.server || ''),
      String(conn.user || ''),
      remaining,
      remaining,
      now,
      now
    );
  }
}

/** Admin listing of every session token ever issued for a router. */
export function listSessions(routerId: number): any[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT id, session_token, mac_address, previous_mac, username, profile, router_id, hotspot_server,
              total_seconds, remaining_seconds, status, is_online, first_seen, last_seen, last_rebind_at
       FROM device_sessions WHERE router_id = ?
       ORDER BY is_online DESC, last_seen DESC, id DESC`
    )
    .all(routerId) as any[];
}

/** Revoke a token (forces a fresh session on the device's next visit). */
export function deleteSession(sessionId: number): boolean {
  const db = getDb();
  const info = db.prepare('DELETE FROM device_sessions WHERE id = ?').run(sessionId);
  return info.changes > 0;
}

