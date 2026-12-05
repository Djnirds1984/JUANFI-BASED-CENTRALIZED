import { getDb } from '../database';
import { config } from '../config';
import { createAccountLookup, deviceMacKey } from './activeDevices';

/**
 * RADIUS > Devices: one row per physical device.
 *
 * `active_devices` keeps one row per MAC, so a phone that randomises its MAC
 * leaves its previous row behind as a permanent "offline" ghost. The permanent
 * identity is the portal token in `device_sessions` (the old MACs live in
 * `previous_mac` and in `session_bindings`), so grouping by that token folds
 * the ghosts back into the device the operator actually watches.
 *
 * Everything here is database-only: `active_devices` is refreshed by the 5s
 * background sync, and the page polls this at 1-2s, so no router read belongs
 * on this path.
 */

export type RadiusDeviceState = 'online' | 'roaming' | 'offline';

interface DeviceGroup {
  key: string;
  /** Permanent session that owns this device, when the portal ever issued one. */
  session: any | null;
  rows: any[];
}

const emptyToNull = (value: any): string => String(value == null ? '' : value).trim();

/** SQLite stamps are bare UTC ("YYYY-MM-DD HH:MM:SS") - read both shapes. */
export function stampMs(value: any): number {
  const text = emptyToNull(value);
  if (!text) return 0;
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text.replace(' ', 'T')}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/** Lower-case colon MAC, the shape device_sessions stores. */
function colonMac(value: any): string {
  const key = deviceMacKey(value);
  return key ? key.match(/.{2}/g)!.join(':') : '';
}

function loadContext(routerId: number): { rows: any[]; sessions: any[]; bindings: any[]; byId: Map<number, any> } {
  const db = getDb();
  const rows = db.prepare(
    `SELECT * FROM active_devices WHERE router_id = ?
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, last_seen DESC, id DESC`
  ).all(routerId) as any[];

  const sessions = db.prepare('SELECT * FROM device_sessions WHERE router_id = ?').all(routerId) as any[];

  const byId = new Map<number, any>();
  for (const session of sessions) byId.set(Number(session.id), session);

  let bindings: any[] = [];
  if (sessions.length) {
    const placeholders = sessions.map(() => '?').join(',');
    bindings = db.prepare(
      `SELECT * FROM session_bindings WHERE session_id IN (${placeholders}) ORDER BY id`
    ).all(...sessions.map((s) => s.id)) as any[];
  }

  return { rows, sessions, bindings, byId };
}

/**
 * Same rule the 5s sync uses: the account is live on another controller.
 *
 * The lookup is built once per request. Asking per device meant one scan of
 * device_sessions for every card on the page.
 */
function createElsewhereLookup(
  db: any,
  routerId: number,
  graceSec: number
): (macKeys: Set<string>, username: string) => boolean {
  const fresh = new Date(Date.now() - Math.max(120, graceSec * 2) * 1000)
    .toISOString().replace('T', ' ').slice(0, 19);
  const rows = db.prepare(
    'SELECT mac_address, username FROM device_sessions WHERE router_id <> ? AND is_online = 1 AND last_seen >= ?'
  ).all(routerId, fresh) as any[];

  const usernames = new Set<string>();
  const macs = new Set<string>();
  for (const row of rows) {
    const name = emptyToNull(row.username).toLowerCase();
    if (name) usernames.add(name);
    const key = deviceMacKey(row.mac_address);
    if (key) macs.add(key);
  }

  return (macKeys: Set<string>, username: string) => {
    if (username && usernames.has(username.toLowerCase())) return true;
    for (const key of macKeys) if (macs.has(key)) return true;
    return false;
  };
}

/**
 * online   - a row of this identity is live on the router right now.
 * roaming  - gone for less than the grace window, or still online elsewhere:
 *            a MAC change or an SSID switch, never a customer who left.
 * offline  - "surely offline": past the grace window and nowhere else online.
 */
function deviceState(group: DeviceGroup, options: {
  graceSec: number;
  nowMs: number;
  elsewhere: boolean;
}): RadiusDeviceState {
  if (group.rows.some((row) => row.status === 'active')) return 'online';

  const graceMs = options.graceSec * 1000;
  const goneMs = Math.max(
    ...group.rows.map((row) => stampMs(row.ended_at) || stampMs(row.last_seen)),
    0
  );
  const withinGrace = goneMs > 0 && options.nowMs - goneMs < graceMs;
  if (withinGrace || options.elsewhere) return 'roaming';

  const session = group.session;
  if (session && Number(session.is_online) === 1) {
    const seenMs = stampMs(session.last_seen);
    if (seenMs > 0 && options.nowMs - seenMs < Math.max(120, options.graceSec * 2) * 1000) return 'roaming';
  }

  return 'offline';
}

function groupDevices(ctx: ReturnType<typeof loadContext>): Map<string, DeviceGroup> {
  const macToSession = new Map<string, any>();
  const index = (mac: any, session: any) => {
    const key = deviceMacKey(mac);
    if (key && !macToSession.has(key)) macToSession.set(key, session);
  };

  for (const session of ctx.sessions) {
    index(session.mac_address, session);
    index(session.previous_mac, session);
  }
  for (const binding of ctx.bindings) {
    const session = ctx.byId.get(Number(binding.session_id));
    if (!session) continue;
    index(binding.old_mac, session);
    index(binding.new_mac, session);
  }

  const groups = new Map<string, DeviceGroup>();
  for (const row of ctx.rows) {
    const session = macToSession.get(deviceMacKey(row.mac_address)) || null;
    const key = session ? `s${session.id}` : `d${row.id}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, session, rows: [] };
      groups.set(key, group);
    }
    group.rows.push(row);
  }

  // A token that is live on the router but whose MAC the device table has not
  // recorded yet still belongs on the page. Historical tokens without a device
  // row are noise (uninstalled browsers), so only live ones are added.
  for (const session of ctx.sessions) {
    const key = `s${session.id}`;
    if (groups.has(key) || Number(session.is_online) !== 1) continue;
    groups.set(key, { key, session, rows: [] });
  }

  return groups;
}

/** Every MAC this device has used, oldest knowledge first, deduplicated. */
function identityMacs(group: DeviceGroup, bindings: any[]): string[] {
  const keys = new Set<string>();
  const ordered: string[] = [];
  const push = (value: any) => {
    const key = deviceMacKey(value);
    if (!key || keys.has(key)) return;
    keys.add(key);
    ordered.push(colonMac(value));
  };

  for (const row of group.rows) push(row.mac_address);
  if (group.session) {
    push(group.session.mac_address);
    push(group.session.previous_mac);
  }
  // Newest binding last, so the current MAC ends up in front for display use.
  for (const binding of bindings) {
    push(binding.old_mac);
    push(binding.new_mac);
  }
  return ordered;
}

function representativeRow(group: DeviceGroup): any | null {
  return group.rows.find((row) => row.status === 'active') || group.rows[0] || null;
}

function worstAccessMode(group: DeviceGroup): string {
  const modes = new Set<string>(group.rows.map((row) => String(row.access_mode || 'normal')));
  if (modes.has('blocked')) return 'blocked';
  if (modes.has('bypassed')) return 'bypassed';
  return 'normal';
}

function secondsLeft(account: any): number | null {
  if (!account?.expiry_at) return null;
  const expiryMs = stampMs(account.expiry_at);
  return expiryMs ? Math.max(0, Math.floor((expiryMs - Date.now()) / 1000)) : null;
}

function toDeviceRow(
  routerId: number,
  group: DeviceGroup,
  lookups: RequestLookups,
  graceSec: number,
  nowMs: number
): any {
  const rep = representativeRow(group);
  const session = group.session;
  const bindings = session ? (lookups.bindingsBySession.get(Number(session.id)) || []) : [];
  const macs = identityMacs(group, bindings);
  const currentMac = colonMac(session?.mac_address) || colonMac(rep?.mac_address) || (macs[0] || '');
  const macKeys = new Set(macs.map(deviceMacKey).filter(Boolean) as string[]);
  const username = emptyToNull(rep?.user) || emptyToNull(session?.username);
  const isActive = group.rows.some((row) => row.status === 'active');
  const elsewhere = isActive
    ? false
    : lookups.liveElsewhere(macKeys, username);
  const state = deviceState(group, { graceSec, nowMs, elsewhere });
  const hostname = emptyToNull(rep?.custom_hostname) || emptyToNull(rep?.hostname);
  const account = lookups.accountFor({ router_id: routerId, mac_address: currentMac, user: username });
  const paid = secondsLeft(account);

  return {
    key: group.key,
    id: rep ? rep.id : null,
    'device-ids': group.rows.map((row) => row.id),
    '.id': rep?.mikrotik_active_id || '',
    'session-id': session ? Number(session.id) : null,
    'session-token': session?.session_token || null,
    'mac-address': currentMac,
    'left-behind-macs': macs.filter((mac) => deviceMacKey(mac) !== deviceMacKey(currentMac)),
    address: rep?.ip_address || '',
    'host-name': hostname || '-',
    hostname: rep?.hostname || '',
    'custom-hostname': rep?.custom_hostname || '',
    user: username,
    server: rep?.server || '',
    uptime: isActive ? (rep?.uptime || '') : '',
    'session-time-left': isActive ? (rep?.session_time_left || '') : '',
    'bytes-in': String(rep?.bytes_in || 0),
    'bytes-out': String(rep?.bytes_out || 0),
    // Per-device throughput is deliberately not part of this payload: the
    // Devices tab no longer shows it (it lives in the device screen) and the
    // poll repeats this row set every 2s, so the rates were pure traffic.
    'login-by': rep?.login_by || '',
    'is-active': isActive,
    state,
    'access-mode': worstAccessMode(group),
    'paid-seconds-left': paid,
    'first-seen': rep?.first_seen || '',
    'last-seen': rep?.last_seen || '',
    'ended-at': rep?.ended_at || '',
  };
}

function bindingsBySession(ctx: ReturnType<typeof loadContext>): Map<number, any[]> {
  const map = new Map<number, any[]>();
  for (const binding of ctx.bindings) {
    const id = Number(binding.session_id);
    if (!map.has(id)) map.set(id, []);
    map.get(id)!.push(binding);
  }
  return map;
}

const STATE_RANK: Record<RadiusDeviceState, number> = { online: 0, roaming: 1, offline: 2 };

/** Lookups shared by every card of one request - built once, never per device. */
interface RequestLookups {
  bindingsBySession: Map<number, any[]>;
  accountFor: (device: any) => any;
  liveElsewhere: (macKeys: Set<string>, username: string) => boolean;
}

function requestLookups(
  ctx: ReturnType<typeof loadContext>,
  routerId: number,
  graceSec: number
): RequestLookups {
  return {
    bindingsBySession: bindingsBySession(ctx),
    accountFor: createAccountLookup(routerId),
    liveElsewhere: createElsewhereLookup(getDb(), routerId, graceSec),
  };
}

export interface RadiusDeviceList {
  devices: any[];
  graceSec: number;
  counts: { all: number; online: number; roaming: number; offline: number; blocked: number; bypassed: number };
}

export function listRadiusDevices(routerId: number): RadiusDeviceList {
  const graceSec = config.autoPauseOfflineGraceSec || 90;
  const nowMs = Date.now();
  const ctx = loadContext(routerId);
  const groups = groupDevices(ctx);
  const lookups = requestLookups(ctx, routerId, graceSec);

  const devices = [...groups.values()]
    .map((group) => toDeviceRow(routerId, group, lookups, graceSec, nowMs))
    .sort((a, b) => {
      const rank = STATE_RANK[a.state as RadiusDeviceState] - STATE_RANK[b.state as RadiusDeviceState];
      if (rank !== 0) return rank;
      return stampMs(b['last-seen']) - stampMs(a['last-seen']);
    });

  const counts = {
    all: devices.length,
    online: devices.filter((d) => d.state === 'online').length,
    roaming: devices.filter((d) => d.state === 'roaming').length,
    offline: devices.filter((d) => d.state === 'offline').length,
    blocked: devices.filter((d) => d['access-mode'] === 'blocked').length,
    bypassed: devices.filter((d) => d['access-mode'] === 'bypassed').length,
  };

  return { devices, graceSec, counts };
}

/**
 * Everything one device screen shows: the live row, every session that ever
 * carried this device (including the ones left behind by a MAC change), the
 * MAC history, the account flags and the RADIUS accounting for the account.
 */
export function getRadiusDeviceDetail(routerId: number, key: string): any | null {
  const match = /^([sd])(\d+)$/.exec(String(key || '').trim());
  if (!match) return null;

  const db = getDb();
  const graceSec = config.autoPauseOfflineGraceSec || 90;
  const nowMs = Date.now();
  const ctx = loadContext(routerId);
  const group = groupDevices(ctx).get(`${match[1]}${Number(match[2])}`);
  if (!group) return null;

  const rep = representativeRow(group);
  const lookups = requestLookups(ctx, routerId, graceSec);
  const device = toDeviceRow(routerId, group, lookups, graceSec, nowMs);

  const identityKeys = new Set(
    [
      ...group.rows.map((row) => row.mac_address),
      group.session?.mac_address,
      group.session?.previous_mac,
    ].map(deviceMacKey).filter(Boolean) as string[]
  );

  // Sessions that ever carried one of this device's MACs. Normally that is the
  // single token; a browser that was reset can leave a second one behind.
  const chain = ctx.sessions.filter((session) =>
    (session.id === group.session?.id) ||
    identityKeys.has(deviceMacKey(session.mac_address)) ||
    identityKeys.has(deviceMacKey(session.previous_mac))
  );
  const chainIds = new Set(chain.map((session) => Number(session.id)));
  const bindings = ctx.bindings.filter((binding) => chainIds.has(Number(binding.session_id)));

  const currentKey = deviceMacKey(device['mac-address']);
  const sessions: any[] = chain
    .map((session) => ({
      id: Number(session.id),
      sessionId: `#${session.id}`,
      token: session.session_token || '',
      tokenShort: String(session.session_token || '').slice(0, 8),
      mac: colonMac(session.mac_address),
      previousMac: colonMac(session.previous_mac),
      username: session.username || '',
      profile: session.profile || '',
      status: session.status || '',
      isOnline: Number(session.is_online) === 1,
      remainingSeconds: Number(session.remaining_seconds) || 0,
      totalSeconds: Number(session.total_seconds) || 0,
      firstSeen: session.first_seen || '',
      lastSeen: session.last_seen || '',
      lastRebindAt: session.last_rebind_at || '',
      leftBehind: !!session.mac_address && deviceMacKey(session.mac_address) !== currentKey,
    }))
    .sort((a, b) => stampMs(b.lastSeen) - stampMs(a.lastSeen));

  // The MAC a roaming device walked away from is not a session row any more -
  // the token was rebound in place. Surface each abandoned MAC as its own
  // read-only entry so the operator can see the session that was left behind.
  const seenLeftBehind = new Set<string>();
  for (const binding of [...bindings].sort((a, b) => stampMs(b.created_at) - stampMs(a.created_at))) {
    const oldKey = deviceMacKey(binding.old_mac);
    if (!oldKey || oldKey === currentKey || seenLeftBehind.has(oldKey)) continue;
    seenLeftBehind.add(oldKey);
    sessions.push({
      id: null,
      sessionId: '',
      token: '',
      tokenShort: '',
      mac: colonMac(binding.old_mac),
      previousMac: '',
      username: '',
      profile: '',
      status: 'replaced',
      isOnline: false,
      remainingSeconds: null as any,
      totalSeconds: null as any,
      firstSeen: '',
      lastSeen: binding.created_at || '',
      lastRebindAt: binding.created_at || '',
      leftBehind: true,
      reason: binding.reason || 'roam',
    });
  }
  // Legacy rows only kept one previous_mac and no binding.
  const legacyOld = deviceMacKey(group.session?.previous_mac);
  if (legacyOld && legacyOld !== currentKey && !seenLeftBehind.has(legacyOld)) {
    sessions.push({
      id: null,
      sessionId: '',
      token: '',
      tokenShort: '',
      mac: colonMac(group.session?.previous_mac),
      previousMac: '',
      username: '',
      profile: '',
      status: 'replaced',
      isOnline: false,
      remainingSeconds: null as any,
      totalSeconds: null as any,
      firstSeen: '',
      lastSeen: group.session?.last_rebind_at || group.session?.last_seen || '',
      lastRebindAt: group.session?.last_rebind_at || '',
      leftBehind: true,
      reason: 'roam',
    });
  }

  const account = lookups.accountFor({
    router_id: routerId,
    mac_address: device['mac-address'],
    user: device.user,
  });
  const accounting = account?.username
    ? db.prepare(
      `SELECT id, username, session_id, nas_ip, status, started_at, stopped_at, session_time,
              input_octets, output_octets, terminate_cause
         FROM radius_sessions WHERE router_id = ? AND LOWER(username) = LOWER(?)
         ORDER BY started_at DESC LIMIT 50`
    ).all(routerId, account.username) as any[]
    : [];

  return {
    device,
    activeRow: rep ? {
      id: rep.id,
      mikrotikActiveId: rep.mikrotik_active_id || '',
      address: rep.ip_address || '',
      uptime: rep.uptime || '',
      sessionTimeLeft: rep.session_time_left || '',
      rxRate: rep.rx_rate || '0 bps',
      txRate: rep.tx_rate || '0 bps',
      bytesIn: Number(rep.bytes_in) || 0,
      bytesOut: Number(rep.bytes_out) || 0,
      loginBy: rep.login_by || '',
      server: rep.server || '',
      status: rep.status || '',
    } : null,
    sessions,
    macHistory: bindings
      .slice()
      .sort((a, b) => stampMs(b.created_at) - stampMs(a.created_at))
      .map((binding) => ({
        oldMac: colonMac(binding.old_mac),
        newMac: colonMac(binding.new_mac),
        reason: binding.reason || 'roam',
        server: binding.hotspot_server || '',
        createdAt: binding.created_at || '',
      })),
    account: account ? {
      username: account.username,
      profile: account.profile || '',
      expiryAt: account.expiry_at || '',
      paused: Number(account.paused) === 1,
      pausedAuto: Number(account.paused_auto) === 1,
      disabled: Number(account.disabled) === 1,
    } : null,
    radiusSessions: accounting,
    graceSec,
  };
}
