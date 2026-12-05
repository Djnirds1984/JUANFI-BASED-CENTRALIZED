import { getDb } from '../database';
import { deviceMacKey } from './activeDevices';

/**
 * RADIUS page cleanup.
 *
 * A busy shop writes roughly one accounting row per finished session, and the
 * device mirror keeps one row per MAC ever seen, so table growth is constant:
 * measured 13k accounting rows / 2k device rows within nine days on production,
 * of which only ~130 were live. The Devices tab reads all of it on every poll,
 * which is what makes the page feel heavy.
 *
 * This removes only rows that can no longer matter:
 *  - RADIUS sessions that already stopped (a live one is never touched);
 *  - visitor tokens that expired or were merged, are offline and own no time;
 *  - device rows that are offline, unblocked, unnamed, not referenced by any
 *    remaining token or MAC binding, and not backed by an account that still
 *    holds time.
 *
 * Paused balances (auto-pause), blocked/bypassed devices, named devices and
 * anything with paid time left are never deleted.
 */

export interface OldSessionPurgeReport {
  days: number;
  dryRun: boolean;
  radiusSessions: number;
  deviceSessions: number;
  devices: number;
  total: number;
}

export function normalizePurgeDays(value: any): number {
  const days = Math.floor(Number(value));
  if (!Number.isFinite(days) || days < 1) return 1;
  return Math.min(365, days);
}

/** SQLite stamps are bare UTC ("YYYY-MM-DD HH:MM:SS"). */
function cutoffStamp(days: number): string {
  return new Date(Date.now() - days * 86400000).toISOString().replace('T', ' ').slice(0, 19);
}

function stampMs(value: any): number {
  const text = String(value == null ? '' : value).trim();
  if (!text) return 0;
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text.replace(' ', 'T')}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * MACs that still belong to a visitor identity: the current/previous MAC of a
 * surviving token plus every MAC swap recorded in its bindings.
 */
function identityMacs(db: any, routerId: number): Set<string> {
  const macs = new Set<string>();
  const add = (value: any) => {
    const key = deviceMacKey(value);
    if (key) macs.add(key);
  };
  for (const row of db.prepare(
    'SELECT mac_address, previous_mac FROM device_sessions WHERE router_id = ?'
  ).all(routerId) as any[]) {
    add(row.mac_address);
    add(row.previous_mac);
  }
  for (const row of db.prepare(
    `SELECT sb.old_mac, sb.new_mac FROM session_bindings sb
       JOIN device_sessions ds ON ds.id = sb.session_id
      WHERE ds.router_id = ?`
  ).all(routerId) as any[]) {
    add(row.old_mac);
    add(row.new_mac);
  }
  return macs;
}

/**
 * Accounts that still hold paid time (running or frozen by auto-pause). A paused
 * account keeps `disabled = 1`, so the expiry comparison is what protects it.
 */
function paidAccounts(db: any, routerId: number): (row: any) => boolean {
  const names = new Set<string>();
  const macs = new Set<string>();
  const nowMs = Date.now();
  for (const row of db.prepare(
    'SELECT username, expiry_at, paused, paused_auto FROM hotspot_users WHERE router_id = ?'
  ).all(routerId) as any[]) {
    const frozen = Number(row.paused) === 1 || Number(row.paused_auto) === 1;
    if (!frozen && stampMs(row.expiry_at) <= nowMs) continue;
    const name = String(row.username || '').trim().toLowerCase();
    if (name) names.add(name);
    const key = deviceMacKey(row.username);
    if (key) macs.add(key);
  }
  return (row: any) =>
    names.has(String(row.user || '').trim().toLowerCase()) ||
    macs.has(deviceMacKey(row.mac_address));
}

// A finished session: never 'active', old by whichever stamp is newest.
const STOPPED_SESSION_WHERE = `router_id = ? AND status <> 'active'
  AND COALESCE(stopped_at, updated_at, started_at) < ?`;

// A visitor token nobody can still be using: offline, dead status, no balance.
const IDLE_TOKEN_WHERE = `router_id = ? AND is_online = 0
  AND status IN ('expired', 'merged')
  AND COALESCE(remaining_seconds, 0) <= 0
  AND COALESCE(last_seen, first_seen) < ?`;

const DEVICE_CANDIDATE_SQL = `SELECT id, mac_address, user FROM active_devices
  WHERE router_id = ? AND status <> 'active'
    AND COALESCE(ended_at, last_seen) < ?
    AND COALESCE(access_mode, 'normal') = 'normal'
    AND COALESCE(custom_hostname, '') = ''`;

class PreviewRollback extends Error {}

/** Deletes the eligible rows and reports exactly what it removed. */
function purge(routerId: number, cutoff: string): Omit<OldSessionPurgeReport, 'days' | 'dryRun'> {
  const db = getDb();

  const radiusSessions = db.prepare(`DELETE FROM radius_sessions WHERE ${STOPPED_SESSION_WHERE}`)
    .run(routerId, cutoff).changes;

  // Tokens go first: their bindings cascade, and their MACs stop protecting
  // device rows below (an old visitor must not keep a ghost row alive).
  const deviceSessions = db.prepare(`DELETE FROM device_sessions WHERE ${IDLE_TOKEN_WHERE}`)
    .run(routerId, cutoff).changes;

  const identity = identityMacs(db, routerId);
  const hasPaidTime = paidAccounts(db, routerId);
  const doomed = (db.prepare(DEVICE_CANDIDATE_SQL).all(routerId, cutoff) as any[])
    .filter((row) => !identity.has(deviceMacKey(row.mac_address)) && !hasPaidTime(row))
    .map((row) => Number(row.id));

  let devices = 0;
  const remove = db.prepare('DELETE FROM active_devices WHERE id = ?');
  for (const id of doomed) devices += remove.run(id).changes;

  return { radiusSessions, deviceSessions, devices, total: radiusSessions + deviceSessions + devices };
}

/**
 * One code path for preview and delete: the preview runs the real purge inside
 * a transaction and rolls it back, so the numbers shown to the operator are
 * exactly what the confirmed call removes.
 */
export function purgeOldSessions(
  routerId: number,
  options: { days?: any; confirm?: boolean } = {}
): OldSessionPurgeReport {
  const id = Number(routerId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid router id');

  const days = normalizePurgeDays(options.days);
  const cutoff = cutoffStamp(days);
  const dryRun = options.confirm !== true;
  const db = getDb();

  let report: Omit<OldSessionPurgeReport, 'days' | 'dryRun'> = {
    radiusSessions: 0, deviceSessions: 0, devices: 0, total: 0,
  };

  const run = db.transaction(() => {
    report = purge(id, cutoff);
    if (dryRun) throw new PreviewRollback();
  });

  try {
    run();
  } catch (error) {
    if (!(error instanceof PreviewRollback)) throw error;
  }

  return { days, dryRun, ...report };
}
