import { getDb } from '../database';
import { mikroTikService } from './mikrotik';
import { syncSessionsWithDevices, mikrotikTimeToSeconds } from './deviceSessions';
import { advancePurchaseQueues } from './purchaseQueue';
import { isRadiusRunning, sendCoASessionTimeout } from './radiusServer';
import { listVendoAddresses } from './vendoConfig';
import { isIP } from 'net';
import { config } from '../config';
import crypto from 'crypto';

const nowStamp = (): string => new Date().toISOString().replace('T', ' ').slice(0, 19);

const toInt = (value: any): number => {
  const parsed = parseInt(String(value ?? '0'), 10);
  return Number.isFinite(parsed) ? parsed : 0;
};

const cleanIp = (raw: any): string => String(raw || '').split('/')[0].trim();

/**
 * Sync coin-insert sessions: auto-create sessions for new users and mark
 * as stopped when users disconnect. This detects all hotspot users from
 * MikroTik polling, so no NodeMCU firmware changes are needed.
 */
export function syncCoinInsertSessions(routerId: number, live: any[] | null): void {
  if (!live) return;

  const db = getDb();
  const now = nowStamp();

  // Build a map of active users from live connections
  const activeUsers = new Map<string, any>();
  for (const conn of live) {
    const user = String(conn.user || '');
    if (user) activeUsers.set(user.toLowerCase(), conn);
  }

  // Get all active sessions for this router (any session_id pattern)
  const activeSessions = db.prepare(
    "SELECT id, username, session_id, started_at FROM radius_sessions WHERE router_id = ? AND status = 'active'"
  ).all(routerId) as any[];

  const existingUsernames = new Set<string>();
  for (const session of activeSessions) {
    existingUsernames.add(String(session.username).toLowerCase());
  }

  // Real NAS IP = the router itself (the fallback previously stored the device
  // IP here, which made the column wrong and broke Disconnect targeting).
  const routerRow = db.prepare('SELECT host FROM routers WHERE id = ?').get(routerId) as any;
  const nasIp = String(routerRow?.host || '').split(':')[0];

  // Elapsed seconds since the session started (UTC).
  const elapsedSecs = (startedAt: any): number => {
    const start = new Date(String(startedAt || '').replace(' ', 'T') + 'Z').getTime();
    if (!Number.isFinite(start)) return 0;
    return Math.max(0, Math.floor((Date.now() - start) / 1000));
  };

  // Create sessions for new users that don't have a session yet. `session_time`
  // starts at 0 and is refreshed on each sync (no more hardcoded 8h), and the
  // live byte counters are stored so Download/Upload are real.
  const insert = db.prepare(`
    INSERT INTO radius_sessions (router_id, username, session_id, nas_ip, status, started_at, updated_at,
                                 mac_address, session_time, input_octets, output_octets)
    VALUES (?, ?, ?, ?, 'active', datetime('now'), datetime('now'), ?, 0, ?, ?)
  `);

  for (const [username, conn] of activeUsers) {
    if (!existingUsernames.has(username)) {
      const sessionId = 'coin_' + crypto.randomBytes(8).toString('hex');
      const mac = String(conn.mac || conn['mac-address'] || '');
      insert.run(routerId, username, sessionId, nasIp, mac, toInt(conn['bytes-in']), toInt(conn['bytes-out']));
    }
  }

  // Refresh the elapsed duration + octets of live (panel-created) sessions.
  const touch = db.prepare(
    'UPDATE radius_sessions SET session_time = ?, input_octets = ?, output_octets = ?, updated_at = ? WHERE id = ?'
  );
  // Freeze the final duration when the device goes away.
  const stop = db.prepare(
    "UPDATE radius_sessions SET status = 'stopped', stopped_at = ?, session_time = ?, updated_at = ?, terminate_cause = 'User-Request' WHERE id = ?"
  );

  for (const session of activeSessions) {
    const conn = activeUsers.get(String(session.username).toLowerCase());
    if (conn) {
      // Only the panel-created rows; never overwrite real RADIUS accounting data.
      if (!String(session.session_id || '').startsWith('coin_')) continue;
      touch.run(
        elapsedSecs(session.started_at),
        toInt(conn['bytes-in']), toInt(conn['bytes-out']),
        now, session.id
      );
    } else if (String(session.session_id || '').startsWith('coin_')) {
      stop.run(now, elapsedSecs(session.started_at), now, session.id);
    }
  }
}

/**
 * Upsert every live connection and flag rows whose session ended as `offline`.
 * Pass `live = null` to skip the sync (e.g. router is disconnected) so stored
 * rows keep their last known status.
 */
export function syncActiveDevices(routerId: number, live: any[] | null): void {
  if (!live) return;

  const db = getDb();
  const now = nowStamp();

  const insert = db.prepare(`
    INSERT INTO active_devices (
      router_id, mac_address, ip_address, hostname, user, server, login_by, status,
      uptime, session_time_left, bytes_in, bytes_out, rx_rate, tx_rate,
      mikrotik_active_id, first_seen, last_seen, ended_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `);

  const update = db.prepare(`
    UPDATE active_devices SET
      mac_address = CASE WHEN ? <> '' THEN ? ELSE mac_address END,
      ip_address = CASE WHEN ? <> '' THEN ? ELSE ip_address END,
      hostname = CASE WHEN ? <> '' THEN ? ELSE hostname END,
      user = ?, server = ?, login_by = ?, status = 'active',
      uptime = ?, session_time_left = ?, bytes_in = ?, bytes_out = ?,
      rx_rate = ?, tx_rate = ?, mikrotik_active_id = ?, last_seen = ?, ended_at = NULL
    WHERE id = ?
  `);

  const markOffline = db.prepare(`
    UPDATE active_devices SET
      status = 'offline', session_time_left = '', rx_rate = '0 bps', tx_rate = '0 bps',
      mikrotik_active_id = '', ended_at = ?
    WHERE id = ?
  `);

  const apply = db.transaction(() => {
    const known = db
      .prepare('SELECT id, mac_address, ip_address FROM active_devices WHERE router_id = ?')
      .all(routerId) as any[];

    const byMac = new Map<string, any>();
    const byIp = new Map<string, any>();
    for (const row of known) {
      const mac = deviceMacKey(row.mac_address);
      const ip = String(row.ip_address || '').toLowerCase();
      if (mac && !byMac.has(mac)) byMac.set(mac, row);
      if (ip && !byIp.has(ip)) byIp.set(ip, row);
    }

    const touched = new Set<number>();

    for (const conn of live) {
      const mac = String(conn.mac || conn['mac-address'] || '').trim();
      const ip = cleanIp(conn.address);
      const macKey = deviceMacKey(mac);
      const ipKey = ip.toLowerCase();

      let row: any = macKey ? byMac.get(macKey) : undefined;
      if (!row && ipKey) {
        const candidate = byIp.get(ipKey);
        // DHCP address reuse must never transfer a hostname or access policy.
        if (candidate && (!macKey || !deviceMacKey(candidate.mac_address))) row = candidate;
      }

      const hostname = String(conn.hostname || conn['host-name'] || '');
      const sessionLeft = String(conn['session-time-left'] || '');
      const rxRate = String(conn['rx-rate'] || '0 bps');
      const txRate = String(conn['tx-rate'] || '0 bps');

      if (row) {
        update.run(
          mac, mac, ip, ip, hostname, hostname,
          String(conn.user || ''), String(conn.server || ''), String(conn['login-by'] || ''),
          String(conn.uptime || ''), sessionLeft,
          toInt(conn['bytes-in']), toInt(conn['bytes-out']),
          rxRate, txRate, String(conn['.id'] || ''), now,
          row.id
        );
        touched.add(row.id);

        const refreshed = {
          id: row.id,
          mac_address: mac || row.mac_address,
          ip_address: ip || row.ip_address,
        };
        if (macKey) byMac.set(macKey, refreshed);
        if (ipKey) byIp.set(ipKey, refreshed);
      } else {
        const info = insert.run(
          routerId, mac, ip, hostname,
          String(conn.user || ''), String(conn.server || ''), String(conn['login-by'] || ''),
          String(conn.uptime || ''), sessionLeft,
          toInt(conn['bytes-in']), toInt(conn['bytes-out']),
          rxRate, txRate, String(conn['.id'] || ''), now, now
        );
        const newId = Number(info.lastInsertRowid);
        touched.add(newId);

        const created = { id: newId, mac_address: mac, ip_address: ip };
        if (macKey) byMac.set(macKey, created);
        if (ipKey) byIp.set(ipKey, created);
      }
    }

    const stillActive = db
      .prepare("SELECT id FROM active_devices WHERE router_id = ? AND status = 'active'")
      .all(routerId) as any[];
    for (const entry of stillActive) {
      if (!touched.has(entry.id)) markOffline.run(now, entry.id);
    }
  });

  try {
    apply();
  } catch (err) {
    console.error(`syncActiveDevices failed for router ${routerId}:`, (err as Error).message);
  }
}

/** Every device ever recorded for this router, active sessions first. */
export function listActiveDevices(routerId: number): any[] {
  const db = getDb();

  const rows = db.prepare(`
    SELECT * FROM active_devices
    WHERE router_id = ?
    ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, last_seen DESC, id DESC
  `).all(routerId) as any[];

  // Resolve accounts once for the whole list: findDeviceAccount() scans
  // hotspot_users and device_macs, which is far too much per row.
  const accountFor = createAccountLookup(routerId);

  return rows.map((row) => {
    const isActive = row.status === 'active';
    const account = accountFor(row);
    const expiry = account?.expiry_at ? Date.parse(String(account.expiry_at).replace(' ', 'T') + 'Z') : NaN;
    return {
      'access-mode': row.access_mode || 'normal',
      'paid-seconds-left': Number.isFinite(expiry) ? Math.max(0, Math.floor((expiry - Date.now()) / 1000)) : null,
      id: row.id,
      '.id': row.mikrotik_active_id || '',
      'mac-address': row.mac_address || '',
      address: row.ip_address || '',
      // Operator-editable override wins over the router-reported name.
      'host-name': row.custom_hostname || row.hostname || '-',
      hostname: row.hostname || '',
      'custom-hostname': row.custom_hostname || '',
      user: row.user || '',
      server: row.server || '',
      uptime: row.uptime || '',
      'session-time-left': isActive ? (row.session_time_left || '') : '',
      'bytes-in': String(row.bytes_in || 0),
      'bytes-out': String(row.bytes_out || 0),
      'rx-rate': isActive ? (row.rx_rate || '0 bps') : '0 bps',
      'tx-rate': isActive ? (row.tx_rate || '0 bps') : '0 bps',
      'login-by': row.login_by || '',
      'is-active': isActive,
      'first-seen': row.first_seen || '',
      'last-seen': row.last_seen || '',
      'ended-at': row.ended_at || '',
    };
  });
}

/**
 * Set/clear the operator-editable hostname override for a stored device. The
 * override is kept in a separate column so the background sync (which refreshes
 * the router-reported `hostname`) never clobbers it. Pass an empty hostname to
 * clear the override.
 */
export function updateActiveDevice(
  routerId: number,
  deviceId: number,
  patch: { hostname?: string }
): any | null {
  const db = getDb();
  const row = db.prepare('SELECT id FROM active_devices WHERE id = ? AND router_id = ?')
    .get(deviceId, routerId) as any;
  if (!row) return null;

  const custom = validateHostname(patch.hostname);
  requireDevice(routerId, deviceId);
  db.prepare('UPDATE active_devices SET custom_hostname = ? WHERE id = ?').run(custom, deviceId);
  return { id: deviceId, 'custom-hostname': custom };
}

export class DeviceError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// Accept only complete MAC addresses; never turn arbitrary usernames into MACs.
export function deviceMacKey(value: any): string {
  const mac = String(value || '').trim();
  return /^(?:[\da-f]{12}|[\da-f]{2}(?::[\da-f]{2}){5}|[\da-f]{2}(?:-[\da-f]{2}){5})$/i.test(mac)
    ? mac.replace(/[:-]/g, '').toLowerCase() : '';
}

function requireDevice(routerId: number, deviceId: number): any {
  if (!Number.isSafeInteger(routerId) || routerId <= 0 || !Number.isSafeInteger(deviceId) || deviceId <= 0) {
    throw new DeviceError(400, 'Invalid router or device id');
  }
  const device = getDb().prepare('SELECT * FROM active_devices WHERE id = ? AND router_id = ?').get(deviceId, routerId);
  if (!device) throw new DeviceError(404, 'Device not found');
  return device;
}

function validateHostname(value: any): string {
  if (typeof value !== 'string' || value.trim().length > 253 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new DeviceError(400, 'Hostname must be a string of at most 253 characters without control characters');
  }
  return value.trim();
}

/**
 * Batch form of findDeviceAccount(): load every hotspot account and MAC alias
 * once, then resolve devices in memory. The per-device form needs three full
 * table scans per call, which a device list multiplies by its row count on
 * every poll.
 */
export function createAccountLookup(routerId: number): (device: any) => any {
  const db = getDb();
  const users = db.prepare('SELECT * FROM hotspot_users').all() as any[];
  const aliases = db.prepare('SELECT username, mac_address FROM device_macs').all() as any[];

  // Same precedence as the SQL: this router first, then the newest account.
  const prefer = (a: any, b: any) => {
    if (!a) return b;
    if (!b) return a;
    const aHere = Number(a.router_id) === routerId ? 1 : 0;
    const bHere = Number(b.router_id) === routerId ? 1 : 0;
    if (aHere !== bHere) return aHere ? a : b;
    return Number(b.id) > Number(a.id) ? b : a;
  };

  const byName = new Map<string, any>();
  const byMac = new Map<string, any>();
  for (const row of users) {
    const name = String(row.username == null ? '' : row.username).toLowerCase();
    if (name) byName.set(name, prefer(byName.get(name), row));
    const key = deviceMacKey(row.username);
    if (key) byMac.set(key, prefer(byMac.get(key), row));
  }

  const aliasByMac = new Map<string, string>();
  for (const row of aliases) {
    const key = deviceMacKey(row.mac_address);
    if (key && !aliasByMac.has(key)) aliasByMac.set(key, String(row.username || ''));
  }

  const pick = (name: string) => {
    if (!name) return null;
    const key = deviceMacKey(name);
    return prefer(byName.get(String(name).toLowerCase()), key ? byMac.get(key) : null) || null;
  };

  return (device: any) => {
    const mac = deviceMacKey(device?.mac_address);
    const alias = mac ? aliasByMac.get(mac) || '' : '';
    const username = device?.user || alias || (mac ? mac.match(/.{2}/g)!.join(':') : '');
    if (!username) return null;
    return pick(username) || (alias ? pick(alias) : null) || (mac ? byMac.get(mac) || null : null);
  };
}

export function findDeviceAccount(device: any): any {
  return createAccountLookup(Number(device?.router_id) || 0)(device);
}

export function createActiveDevice(routerId: number, data: any): any {
  const db = getDb();
  if (!Number.isSafeInteger(routerId) || routerId <= 0) throw new DeviceError(400, 'Invalid router id');
  if (!db.prepare('SELECT id FROM routers WHERE id = ?').get(routerId)) throw new DeviceError(404, 'Router not found');
  const key = deviceMacKey(data?.macAddress);
  if (!key) throw new DeviceError(400, 'A valid MAC address is required');
  const hostname = validateHostname(data?.hostname ?? '');
  if (data?.ipAddress != null && typeof data.ipAddress !== 'string') throw new DeviceError(400, 'Invalid IPv4 address');
  const ip = typeof data?.ipAddress === 'string' ? data.ipAddress.trim() : '';
  if (ip && isIP(ip) !== 4) throw new DeviceError(400, 'Invalid IPv4 address');
  const duplicate = db.prepare(`SELECT id FROM active_devices WHERE router_id = ?
    AND LOWER(REPLACE(REPLACE(mac_address, ':', ''), '-', '')) = ?`).get(routerId, key);
  if (duplicate) throw new DeviceError(409, 'This MAC address is already recorded on this router');
  const mac = key.match(/.{2}/g)!.join(':');
  const result = db.prepare(`INSERT INTO active_devices
    (router_id, mac_address, ip_address, custom_hostname, status)
    VALUES (?, ?, ?, ?, 'offline')`).run(routerId, mac, ip, hostname);
  return { id: Number(result.lastInsertRowid), 'mac-address': mac, 'custom-hostname': hostname };
}

const deviceMutations = new Set<string>();
async function withDeviceMutation<T>(routerId: number, deviceId: number, action: () => Promise<T>): Promise<T> {
  const key = `${routerId}:${deviceId}`;
  if (deviceMutations.has(key)) throw new DeviceError(409, 'Another device action is in progress');
  deviceMutations.add(key);
  try { return await action(); } finally { deviceMutations.delete(key); }
}

async function disconnectDevice(device: any): Promise<void> {
  const key = deviceMacKey(device.mac_address);
  const live = await mikroTikService.getActiveConnections(device.router_id);
  for (const conn of live) {
    if (key && deviceMacKey(conn.mac) === key && conn['.id']) {
      await mikroTikService.removeActiveConnection(device.router_id, conn['.id']);
    }
  }
  // Bypassed devices have host entries but no authenticated active session.
  const hosts = await mikroTikService.getHotspotHosts(device.router_id);
  for (const host of hosts) {
    if (key && deviceMacKey(host['mac-address']) === key && host['.id']) {
      await mikroTikService.removeHotspotHost(device.router_id, host['.id']);
    }
  }
}

function bindingMatchesDevice(binding: any, device: any): boolean {
  const bindingMac = deviceMacKey(binding['mac-address']);
  if (bindingMac && bindingMac !== '000000000000') return bindingMac === deviceMacKey(device.mac_address);
  const address = String(binding.address || '').trim();
  if (!address || address === '0.0.0.0' || !device.ip_address) return true;
  const number = (ip: string): number => ip.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
  if (isIP(device.ip_address) !== 4) return true;
  const ip = number(device.ip_address);
  if (isIP(address) === 4) return ip === number(address);
  const [network, prefix] = address.split('/');
  if (isIP(network) === 4 && /^\d+$/.test(prefix || '') && Number(prefix) <= 32) {
    const size = 2 ** (32 - Number(prefix));
    return Math.floor(ip / size) === Math.floor(number(network) / size);
  }
  const [start, end] = address.split('-');
  if (isIP(start) === 4 && isIP(end || '') === 4) return ip >= number(start) && ip <= number(end);
  // An unrecognized router selector cannot safely be assumed non-matching.
  return true;
}

async function applyDeviceAccess(device: any, mode: string): Promise<void> {
  const routerId = device.router_id;
  if (!mikroTikService.isConnected(routerId)) throw new DeviceError(409, 'Connect the router before changing device access');
  const key = deviceMacKey(device.mac_address);
  if (!key) throw new DeviceError(400, 'Device has no valid MAC address');
  const comment = `JuanFi managed device ${device.id}`;
  const bindings = await mikroTikService.getIpBindings(routerId);
  const owned = bindings.filter((b: any) => b.comment === comment);
  const conflict = bindings.find((b: any) => b.comment !== comment &&
    ![true, 'true', 'yes', 1, '1'].includes(b.disabled) && bindingMatchesDevice(b, device));
  if (conflict) throw new DeviceError(409, 'An existing hotspot IP binding may control this device. Resolve it in IP Bindings first.');
  if (mode === 'normal') {
    for (const binding of owned) await mikroTikService.deleteIpBinding(routerId, binding['.id']);
  } else {
    const data = { 'mac-address': key.match(/.{2}/g)!.join(':'), type: mode, server: 'all', disabled: 'false', comment };
    if (owned.length) {
      await mikroTikService.updateIpBinding(routerId, owned[0]['.id'], data);
      for (const binding of owned.slice(1)) await mikroTikService.deleteIpBinding(routerId, binding['.id']);
    } else {
      await mikroTikService.createIpBinding(routerId, data);
    }
  }
  getDb().prepare('UPDATE active_devices SET access_mode = ? WHERE id = ? AND router_id = ?')
    .run(mode, device.id, routerId);
}

export async function setActiveDeviceAccess(routerId: number, deviceId: number, mode: any): Promise<any> {
  if (!['normal', 'blocked', 'bypassed'].includes(mode)) throw new DeviceError(400, 'Invalid access mode');
  return withDeviceMutation(routerId, deviceId, async () => {
    const device = requireDevice(routerId, deviceId);
    await applyDeviceAccess(device, mode);
    let warning: string | undefined;
    try { await disconnectDevice(device); } catch {
      warning = 'Access rule saved, but the current session could not be disconnected. Reconnect the device to apply it.';
    }
    return { message: `Device access set to ${mode}`, accessMode: mode, warning };
  });
}

export async function deleteActiveDevice(routerId: number, deviceId: number): Promise<boolean> {
  return withDeviceMutation(routerId, deviceId, async () => {
    const device = requireDevice(routerId, deviceId);
    if (device.access_mode !== 'normal') await applyDeviceAccess(device, 'normal');
    if (mikroTikService.isConnected(routerId)) await disconnectDevice(device);
    else if (device.status === 'active') throw new DeviceError(409, 'Connect the router before deleting an active device');
    return getDb().prepare('DELETE FROM active_devices WHERE id = ? AND router_id = ?').run(deviceId, routerId).changes > 0;
  });
}

export async function addActiveDeviceTime(routerId: number, deviceId: number, minutes: any): Promise<any> {
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 525600) {
    throw new DeviceError(400, 'Minutes must be a whole number from 1 to 525600');
  }
  return withDeviceMutation(routerId, deviceId, async () => {
    const db = getDb();
    const device = requireDevice(routerId, deviceId);
    const router = db.prepare('SELECT auth_mode, host FROM routers WHERE id = ?').get(routerId) as any;
    if (router?.auth_mode !== 'radius') throw new DeviceError(409, 'Time top-ups require RADIUS authentication');
    const mac = deviceMacKey(device.mac_address);
    let live: Awaited<ReturnType<typeof mikroTikService.getActiveConnections>> = [];
    if (mikroTikService.isConnected(routerId)) {
      try { live = await mikroTikService.getActiveConnections(routerId); } catch { /* The credit can still be saved offline. */ }
    }
    const connection = live.find((conn) => mac && deviceMacKey(conn.mac) === mac);
    // Resolve the account after network I/O so concurrent credits to a shared
    // account are stacked using the latest expiry inside the transaction.
    const accountDevice = { ...device, user: connection?.user || device.user };
    let user = findDeviceAccount(accountDevice);
    if (user?.disabled) throw new DeviceError(409, 'Enable the linked RADIUS account before adding time');
    if (!user && (!mac || (accountDevice.user && deviceMacKey(accountDevice.user) !== mac))) {
      throw new DeviceError(404, 'The linked RADIUS account was not found');
    }
    const result = db.transaction(() => {
      if (!user) {
        const username = mac.match(/.{2}/g)!.join(':');
        const info = db.prepare(`INSERT INTO hotspot_users (router_id, username, password, source)
          VALUES (?, ?, '', 'radius')`).run(routerId, username);
        user = db.prepare('SELECT * FROM hotspot_users WHERE id = ?').get(info.lastInsertRowid) as any;
      }
      let current = user.expiry_at ? Date.parse(String(user.expiry_at).replace(' ', 'T') + 'Z') : 0;
      if (!user.expiry_at) {
        const existingSeconds = connection ? mikrotikTimeToSeconds(connection['session-time-left'])
          : Math.max(0, mikrotikTimeToSeconds(user.uptime_limit) - Number(user.total_session_time || 0));
        if (Number.isFinite(existingSeconds)) current = Date.now() + existingSeconds * 1000;
      }
      const expiry = Math.max(Date.now(), Number.isFinite(current) ? current : 0) + minutes * 60000;
      const expiryAt = new Date(expiry).toISOString().replace('T', ' ').slice(0, 19);
      const remainingSeconds = Math.max(1, Math.floor((expiry - Date.now()) / 1000));
      db.prepare("UPDATE hotspot_users SET expiry_at = ?, updated_at = datetime('now') WHERE id = ?").run(expiryAt, user.id);
      db.prepare('UPDATE active_devices SET user = ? WHERE id = ? AND router_id = ?').run(user.username, deviceId, routerId);
      if (mac) {
        db.prepare(`INSERT INTO device_macs (mac_address, username, router_id) VALUES (?, ?, ?)
          ON CONFLICT(mac_address) DO UPDATE SET username = excluded.username,
          router_id = excluded.router_id, updated_at = datetime('now')`)
          .run(mac.match(/.{2}/g)!.join(':'), user.username, routerId);
      }
      db.prepare(`UPDATE device_sessions SET remaining_seconds = ?, total_seconds = MAX(total_seconds, ?),
        status = CASE WHEN is_online = 1 THEN 'active' ELSE 'paused' END
        WHERE router_id = ? AND LOWER(username) = LOWER(?)`)
        .run(remainingSeconds, remainingSeconds, routerId, user.username);
      return { expiryAt, remainingSeconds };
    })();
    // CoA is best-effort; do not report an unacknowledged UDP request as applied.
    let coa = 'not-sent';
    const warnings: string[] = [];
    try {
      const client = db.prepare('SELECT id FROM radius_clients WHERE router_id = ? AND is_active = 1').get(routerId);
      const nasIp = String(router.host || '').split(':')[0];
      if (isRadiusRunning() && client && mikroTikService.isConnected(routerId)) {
        for (const conn of live) {
          if (!mac || deviceMacKey(conn.mac) !== mac) continue;
          // MikroTik matches a CoA by the client IP and keeps counting from the
          // session's current uptime, so both travel with the request.
          const sent = sendCoASessionTimeout(routerId, nasIp, {
            remainingSeconds: result.remainingSeconds,
            framedIp: cleanIp(conn.address),
            username: conn.user || user.username,
            uptimeSeconds: Math.max(0, Math.floor(mikrotikTimeToSeconds((conn as any).uptime) || 0)),
          });
          if (sent) coa = 'requested';
        }
      }
    } catch {
      warnings.push('The live session update could not be requested.');
    }
    if (coa === 'not-sent') warnings.push('Time is saved for the next login; reconnect the device to use it.');
    else warnings.push('Live timeout update requested; reconnect if the router does not apply it.');
    if (device.access_mode !== 'normal') warnings.push(`The device remains ${device.access_mode}; adding time does not change access.`);
    return { message: `Added ${minutes} minutes to ${user.username}`, ...result, coa, warning: warnings.join(' ') };
  });
}


// ---------------------------------------------------------------------------
// Background sync
//
// Keeps `active_devices` up to date even when nobody has the Active Devices
// tab open, so sessions that start and end between UI polls are still recorded.
// Routers that are not connected are skipped: their rows keep their last known
// status instead of being wrongly flagged offline.
// ---------------------------------------------------------------------------

let syncInterval: NodeJS.Timeout | null = null;
let syncInFlight = false;

/*
 * Pre-login the portal pages call the controller (POST /api/session/*), so the
 * controller IP must be allowed in each router's IP > Hotspot > Walled Garden
 * before authentication. This makes that idempotent - it only adds the entry
 * when it is missing.
 *
 * It is also SELF-THROTTLED: the device sync calls this every few seconds, so a
 * pass that succeeded is not repeated for minutes, and a failed pass waits a
 * minute instead of retrying on every tick. The old once-per-process flag plus
 * "clear the flag on any error" turned one permanent-but-harmless router answer
 * into a maintenance storm (900+ failing calls per hour observed), which steals
 * router REST API capacity from the exact operation that needs it most: a
 * roaming device waiting for its session to be restored.
 */
const walledGardenRuns = new Map<number, { at: number; ok: boolean }>();
const WG_OK_TTL_MS = 5 * 60_000;
const WG_FAIL_TTL_MS = 60_000;

const radiusOnlyChecked = new Set<number>();

/*
 * FULL RADIUS: on a radius-mode router, leftover LOCAL hotspot users (named like
 * a MAC or a rate/voucher) are checked by MikroTik BEFORE RADIUS, so once their
 * limit runs out they block the device even after a top-up. Remove them so
 * RADIUS is the only authentication path.
 *
 * `purgeLocalDeviceUsers` does the actual removal and applies NO auth-mode
 * guard - the caller decides when a purge is appropriate. It is shared by the
 * background sync (ensureRadiusOnlyLocalUsers, once per router per process) and
 * the coin-insert flow (every successful coin, full RADIUS only).
 */
export async function purgeLocalDeviceUsers(routerId: number): Promise<number> {
  const users = await mikroTikService.getHotspotUsers(routerId);
  // A device user is either MAC-named OR named like a rate/voucher (e.g.
  // `240m,10,1,TEST1`). Operator accounts like `admin` are left alone.
  const isDeviceUserName = (name: any) => {
    const s = String(name || '').trim();
    if (!s) return false;
    const isMacLike = /^[0-9a-fA-F]{2}([:-]?[0-9a-fA-F]{2}){5}$/.test(s) || /^[0-9a-fA-F]{12}$/.test(s);
    return isMacLike || s.includes(',');
  };
  const deviceUsers = (Array.isArray(users) ? users : []).filter((u: any) => u['.id'] && isDeviceUserName(u.name));
  let removed = 0;
  for (const u of deviceUsers) {
    try { await mikroTikService.removeHotspotUser(routerId, u['.id']); removed++; } catch { /* keep going */ }
  }
  if (removed > 0) {
    console.log(`[RADIUS] full-RADIUS: removed ${removed} local device user(s) on router ${routerId} (RADIUS is now the only auth path)`);
  }
  return removed;
}

export async function ensureRadiusOnlyLocalUsers(routerId: number): Promise<void> {
  if (radiusOnlyChecked.has(routerId)) return;

  const db = getDb();
  const row = db.prepare('SELECT auth_mode, radius_local_users FROM routers WHERE id = ?').get(routerId) as any;
  if (!row || row.auth_mode !== 'radius') return;
  // Hybrid mode keeps a local user as a fallback - do not purge it.
  if (Number(row.radius_local_users) === 1) return;

  radiusOnlyChecked.add(routerId);
  try {
    await purgeLocalDeviceUsers(routerId);
    await disableTrialLogin(routerId);
  } catch (err) {
    radiusOnlyChecked.delete(routerId);
    console.error(`[RADIUS] local-user cleanup failed for router ${routerId}:`, (err as Error).message);
  }
}

/*
 * FULL RADIUS: `trial` in a hotspot profile's login-by lets MikroTik accept a
 * device WITHOUT ever asking RADIUS (free daily trial). The captive popup then
 * closes on a "connected" device the panel knows nothing about (no session
 * time shown) - and once the daily trial allowance is spent, the login is
 * still accepted with ZERO time left: connected, but no internet. Strip trial
 * from every profile so RADIUS stays the only authentication path.
 */
async function disableTrialLogin(routerId: number): Promise<void> {
  const profiles = await mikroTikService.getHotspotProfiles(routerId);
  for (const p of Array.isArray(profiles) ? profiles : []) {
    const methods = String(p['login-by'] || '').split(',').map((m: string) => m.trim()).filter(Boolean);
    if (!methods.includes('trial')) continue;
    const kept = methods.filter((m: string) => m !== 'trial').join(',') || 'http-chap';
    try {
      await mikroTikService.updateHotspotProfile(routerId, p['.id'], { 'login-by': kept });
      console.log(`[RADIUS] full-RADIUS: disabled trial login on profile "${p.name}" (router ${routerId})`);
    } catch (err) {
      console.error(`[RADIUS] trial-disable failed for profile "${p.name}" on router ${routerId}:`, (err as Error).message);
    }
  }
}


export async function ensureWalledGardenForController(routerId: number): Promise<void> {
  const last = walledGardenRuns.get(routerId);
  if (last && Date.now() - last.at < (last.ok ? WG_OK_TTL_MS : WG_FAIL_TTL_MS)) return;

  const lanIp = config.controllerLanIp;
  if (!lanIp) return;

  try {
    const entries = await mikroTikService.getWalledGarden(routerId);
    const list = Array.isArray(entries) ? entries : [];
    // Only the IP sub-menu decides whether an address still has to be opened:
    // a hostname-menu row carrying an IP looks like a match but installs no
    // firewall rule, so trusting a merged list would hide the missing rule.
    const ipRules = await mikroTikService.getWalledGardenIp(routerId);
    const addresses = Array.isArray(ipRules) ? ipRules : [];
    const existing = addresses.find((entry: any) => hasAddress(entry, lanIp));

    if (!existing) {
      await mikroTikService.createWalledGardenIp(routerId, {
        'dst-address': lanIp,
        action: 'accept',
        comment: 'JuanFi controller (session tokens)',
      });
      console.log(`Walled garden entry added for controller ${lanIp} on router ${routerId}`);
    }

    await dropDeadAddressRules(routerId, list);
    await ensureVendoAddressesAllowed(routerId, addresses);
    await ensureCaptiveProbeHostsDenied(routerId, list);
    walledGardenRuns.set(routerId, { at: Date.now(), ok: true });
  } catch (err) {
    // Non-fatal: the token restore simply won't work until the entry is added
    // manually; retry after a cooldown so one stubborn router answer cannot
    // make this loop busy.
    walledGardenRuns.set(routerId, { at: Date.now(), ok: false });
    console.error(`Walled garden check failed for router ${routerId}:`, (err as Error).message);
  }
}

/*
 * INSERT COIN happens while the phone is still UNAUTHENTICATED: the portal posts
 * /topUp and /checkCoin straight to the coin machine's IP, only the resulting
 * credit goes through the controller. RouterOS answers every other destination
 * of an unauthenticated client with the login page, so the portal receives HTML
 * instead of JSON and tells the customer "coin slot is not available" - on a
 * machine the panel shows as online, because the controller polls it over the
 * LAN where no hotspot is involved. Allow each registered sub-vendo address, the
 * same way the controller allows its own IP for the pre-login session calls.
 *
 * Goes through the IP sub-menu: a general walled-garden rule with the address in
 * `dst-host` is accepted by RouterOS but installs no firewall rule, so the phone
 * stays intercepted (verified on RouterOS 7.25 - only the ip/menu entry created
 * chain=hs-unauth action=return dst=<vendo>).
 */
async function ensureVendoAddressesAllowed(routerId: number, entries: any[]): Promise<void> {
  const list = Array.isArray(entries) ? entries : [];
  for (const ip of listVendoAddresses()) {
    // One unreachable machine must not stop the others from being allowed.
    try {
      if (list.some((entry: any) => hasAddress(entry, ip))) continue;
      await mikroTikService.createWalledGardenIp(routerId, {
        'dst-address': ip,
        action: 'accept',
        comment: 'sub-vendo coin machine (insert coin before login)',
      });
      console.log(`Walled garden: allowed sub-vendo ${ip} on router ${routerId}`);
    } catch (err) {
      console.error(`Walled garden: could not allow sub-vendo ${ip} on router ${routerId}:`, (err as Error).message);
    }
  }
}

/** Does this walled-garden IP rule point at exactly this address? */
function hasAddress(entry: any, ip: string): boolean {
  return String(entry['dst-address'] || '').trim().split('/')[0] === ip;
}

// Comments the controller writes on its own address rules. Only a rule with one
// of these is ever deleted automatically - an operator's entry is left alone.
const OUR_ADDRESS_COMMENTS = ['JuanFi controller', 'sub-vendo coin machine'];

/*
 * Earlier controller builds wrote coin-machine and controller addresses into the
 * hostname menu, where RouterOS 7.25 accepts the rule and installs nothing: the
 * phone stays intercepted, INSERT COIN answers "slot is not available", and the
 * leftover row hides the real rule from any check that looks at both menus. Now
 * that the address lives in the IP menu, those dead rows are removed - including
 * the empty destination a rejected POST left behind with our comment on it.
 */
async function dropDeadAddressRules(routerId: number, entries: any[]): Promise<void> {
  for (const entry of Array.isArray(entries) ? entries : []) {
    const comment = String(entry.comment || '');
    if (!OUR_ADDRESS_COMMENTS.some((prefix) => comment.startsWith(prefix))) continue;
    const host = String(entry['dst-host'] || '').trim();
    const address = String(entry['dst-address'] || '').trim();
    const dead = (host !== '' && isIP(host) !== 0) || (host === '' && address === '');
    if (!dead) continue;
    const id = String(entry['.id'] || '');
    if (!id) continue;
    try {
      await mikroTikService.deleteWalledGarden(routerId, id);
      console.log(`Walled garden: removed dead hostname-menu rule for ${host || '(no destination)'} on router ${routerId}`);
    } catch (err) {
      console.error(`Walled garden: could not remove dead rule for ${host} on router ${routerId}:`, (err as Error).message);
    }
  }
}

/*
 * Samsung/Android captive-portal detection probes these exact hosts. When a
 * walled-garden WILDCARD allow (*.gstatic.com / *.googleapis.com, typically
 * added for checkout-page assets) covers them, the probe receives a real 204
 * while the device is still UNAUTHENTICATED: Samsung then closes the portal
 * popup by itself and reports "connected" with zero time (OPPO probes other
 * hosts, so it stays captive). Deny the exact probe hosts and keep them at
 * the TOP of the list — walled garden is first-match, so the deny must win
 * against any later wildcard allow.
 */
const CAPTIVE_PROBE_HOSTS = [
  'connectivitycheck.gstatic.com',
  'www.googleapis.com',
];

async function ensureCaptiveProbeHostsDenied(routerId: number, entries: any[]): Promise<void> {
  let list = Array.isArray(entries) ? entries : [];
  for (const host of CAPTIVE_PROBE_HOSTS) {
    // One bad host must not abandon the rest of the list: the previous version
    // threw out of the first iteration and never maintained the others.
    try {
      const idx = list.findIndex((e: any) => String(e['dst-host'] || '').toLowerCase() === host);
      if (idx >= 0) {
        const row = list[idx];
        if (String(row.action) !== 'deny') {
          console.warn(`Walled garden: probe host ${host} is explicitly ALLOWED on router ${routerId}; devices may skip the captive portal`);
          continue;
        }
        // Already first-match-proof: no allow ahead of it can match this probe,
        // so moving it again only asks RouterOS to move it before itself.
        if (!shadowedByAllow(list, idx, host)) continue;
        await moveProbeDenyToFront(routerId, String(row['.id']));
        continue;
      }
      const created = await mikroTikService.createWalledGarden(routerId, {
        'dst-host': host,
        action: 'deny',
        comment: 'captive-portal probe - must stay captive',
      });
      const item = Array.isArray(created) ? created[0] : created;
      let id = item && (item['.id'] || item.id);
      if (!id) {
        // Some firmwares return no body on add: look the new entry up instead.
        const refreshed = await mikroTikService.getWalledGarden(routerId);
        list = Array.isArray(refreshed) ? refreshed : [];
        const row = list.find((e: any) => String(e['dst-host'] || '').toLowerCase() === host);
        id = row && row['.id'];
      }
      if (id) await moveProbeDenyToFront(routerId, String(id));
      console.log(`Walled garden: denied captive-probe host ${host} on router ${routerId}`);
    } catch (err) {
      console.error(`Walled garden: could not maintain probe host ${host} on router ${routerId}:`, (err as Error).message);
    }
  }
}

/*
 * True when an `allow` rule ahead of the deny at `idx` actually covers this
 * host, i.e. would win the first-match evaluation and let the probe through
 * unauthenticated. Matching on anything weaker ("any allow above me") would
 * re-order rules forever and keep hitting the router API for nothing.
 */
function shadowedByAllow(list: any[], idx: number, host: string): boolean {
  return list.slice(0, idx).some((entry: any) => allowsHost(entry, host));
}

function allowsHost(entry: any, host: string): boolean {
  if (String(entry.action) !== 'allow') return false;
  const pattern = String(entry['dst-host'] || '').trim().toLowerCase();
  const address = String(entry['dst-address'] || '').trim();
  // A rule with no destination at all matches everything (RouterOS also uses
  // such a placeholder for its "place hotspot rules here" marker).
  if (!pattern && !address) return true;
  if (!pattern) return false;                       // IP-scoped: cannot match a name
  if (pattern === host) return true;
  if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1));
  return false;
}

/*
 * A rule that is already on top answers the move with
 *   400 "failure: can not move object before itself"
 * which is the outcome we wanted, not an error. Treating it as one used to fail
 * the whole walled-garden pass on every healthy router, forever.
 */
async function moveProbeDenyToFront(routerId: number, id: string): Promise<void> {
  try {
    await mikroTikService.moveWalledGarden(routerId, id, 0);
  } catch (err) {
    const msg = (err as Error).message || '';
    if (msg.includes('before itself')) return;
    throw err;
  }
}

export async function syncActiveDevicesOnce(): Promise<void> {
  const db = getDb();
  const routers = db.prepare('SELECT id FROM routers WHERE is_active = 1').all() as any[];

  for (const router of routers) {
    if (!mikroTikService.isConnected(router.id)) continue;

    try {
      await ensureWalledGardenForController(router.id);
    } catch (err) {
      // ignore - handled inside
    }

    try {
      await ensureRadiusOnlyLocalUsers(router.id);
    } catch (err) {
      // ignore - handled inside
    }

    try {
      const live = await mikroTikService.getActiveConnections(router.id);
      syncActiveDevices(router.id, live);
      syncSessionsWithDevices(router.id, live);
      syncCoinInsertSessions(router.id, live);
      // One purchase at a time: hand the next queued purchase to a session whose
      // running one is about to end, so a coin drop behind a voucher starts on
      // its own turn instead of being burned while it waits.
      await advancePurchaseQueues(router.id, live);
    } catch (err) {
      console.error(`Active devices sync failed for router ${router.id}:`, (err as Error).message);
    }
  }
}

export function startActiveDeviceSync(intervalSeconds?: number): void {
  stopActiveDeviceSync();

  const seconds = Math.max(1, intervalSeconds || 5);
  console.log(`Starting active devices sync (every ${seconds}s)`);

  syncActiveDevicesOnce().catch((err) => console.error('Initial active devices sync failed:', err.message));

  syncInterval = setInterval(() => {
    if (syncInFlight) return; // previous pass still running - skip this tick
    syncInFlight = true;
    syncActiveDevicesOnce()
      .catch((err) => console.error('Active devices sync failed:', err.message))
      .finally(() => {
        syncInFlight = false;
      });
  }, seconds * 1000);
}

export function stopActiveDeviceSync(): void {
  if (syncInterval) {
    clearInterval(syncInterval);
    syncInterval = null;
  }
  syncInFlight = false;
}

