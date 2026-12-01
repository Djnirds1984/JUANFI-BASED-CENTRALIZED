// Who used a voucher.
//
// A voucher row used to record only that the code was burned and when. When a
// customer comes back saying "my time is gone" or "the voucher did not connect"
// the shop could not tell that customer's phone from any other. Two sources
// answer it, in order of trust:
//
//  1. used_mac / used_hostname, stamped at the moment of redemption by whichever
//     code path had the device in hand (portal redeem, RADIUS Calling-Station-Id,
//     voucher applied to a live session). This survives every cleanup below.
//  2. The device mirror (active_devices by login name, then device_sessions by
//     username), for codes burned before this was recorded and for the router
//     sync, which only ever learns the username.
//
// Nothing here throws for a missing table: an old deployment that has not healed
// its schema yet simply reports "not recorded".

export interface VoucherUsedBy {
  /** AA:BB:CC:DD:EE:FF, or '' when no device is known. */
  mac: string;
  /** DHCP name / shop nickname, '' when unknown. */
  hostname: string;
  /** Last address the device held, '' when unknown. */
  ip: string;
  /** True while the device is still associated (mirror row not ended). */
  online: boolean;
  /** Last time the device was seen, as the DB stores it (UTC, space separated). */
  lastSeen: string | null;
  /** 'recorded' survives cleanup; 'device' / 'session' are the live mirror. */
  source: 'recorded' | 'device' | 'session' | '';
}

const HEX12 = /^[0-9A-F]{12}$/;

/** Any spelling of a MAC (colons, dashes, bare, either case) -> AA:BB:CC:DD:EE:FF. */
export function normalizeMac(raw: unknown): string {
  const bare = String(raw || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (!HEX12.test(bare)) return '';
  return bare.match(/.{2}/g)!.join(':');
}

/**
 * The name to show for a device. A shop nickname beats the DHCP name, which
 * beats nothing - the MAC is always shown beside it, so an unnamed phone is
 * still identifiable.
 */
function pickHostname(row: any): string {
  const custom = String(row?.custom_hostname || '').trim();
  if (custom) return custom;
  return String(row?.hostname || '').trim();
}

/**
 * Stamp a code as used by a device. Called inside whatever transaction already
 * marks the voucher, so a failed credit never leaves a name behind.
 *
 * `hostname` is filled from the device mirror when the caller does not know it.
 */
export function recordVoucherUse(
  db: any,
  voucherId: number,
  mac: unknown,
  hostname?: string
): void {
  if (!voucherId) return;
  const formatted = normalizeMac(mac);
  let name = String(hostname || '').trim();
  if (formatted && !name) {
    try {
      const device = db.prepare(
        `SELECT hostname, custom_hostname FROM active_devices
         WHERE LOWER(REPLACE(REPLACE(mac_address, ':', ''), '-', '')) = ?
         ORDER BY last_seen DESC LIMIT 1`
      ).get(formatted.replace(/:/g, '').toLowerCase()) as any;
      name = pickHostname(device);
    } catch (err) {
      // The mirror is a convenience, never a reason to fail a redemption.
    }
  }
  try {
    db.prepare(
      `UPDATE vouchers
          SET used_mac = CASE WHEN used_mac = '' THEN ? ELSE used_mac END,
              used_hostname = CASE WHEN used_hostname = '' THEN ? ELSE used_hostname END
        WHERE id = ?`
    ).run(formatted, name, voucherId);
  } catch (err) {
    // Pre-heal database: the code is still marked used by the caller.
  }
}

/**
 * Fill `used_by` on voucher rows (as returned by the vouchers list and the
 * sales report) so the panel can print who burned each code.
 *
 * Rows that already carry a recorded MAC only need their hostname resolved;
 * everything else is looked up by login name in the device mirror.
 */
export function attachVoucherUsedBy(db: any, rows: any[]): void {
  if (!Array.isArray(rows) || rows.length === 0) return;

  const byDevice = new Map<string, any>();
  const bySession = new Map<string, any>();

  const usernames = [...new Set(rows.map((r) => String(r?.username || '').trim().toLowerCase()).filter(Boolean))];
  if (usernames.length) {
    const placeholders = usernames.map(() => '?').join(',');
    try {
      // The mirror keeps the router's own login name, so the newest row for a
      // name is the device that held the code last.
      const devices = db.prepare(
        `SELECT router_id, LOWER(TRIM(user)) AS login, mac_address, hostname, custom_hostname,
                ip_address, status, last_seen, ended_at
           FROM active_devices
          WHERE LOWER(TRIM(user)) IN (${placeholders})
          ORDER BY last_seen DESC`
      ).all(...usernames) as any[];
      for (const device of devices) {
        const key = `${device.router_id}:${device.login}`;
        if (!byDevice.has(key)) byDevice.set(key, device);
      }
    } catch (err) {
      // no mirror yet
    }
    try {
      const sessions = db.prepare(
        `SELECT router_id, LOWER(TRIM(username)) AS login, mac_address, last_seen
           FROM device_sessions
          WHERE LOWER(TRIM(username)) IN (${placeholders})
          ORDER BY last_seen DESC`
      ).all(...usernames) as any[];
      for (const session of sessions) {
        const key = `${session.router_id}:${session.login}`;
        if (!bySession.has(key)) bySession.set(key, session);
      }
    } catch (err) {
      // no session table on a stripped deployment
    }
  }

  for (const row of rows) {
    const login = String(row?.username || '').trim().toLowerCase();
    const routerId = Number(row?.router_id) || 0;
    const device = byDevice.get(`${routerId}:${login}`) || byDevice.get(`0:${login}`);
    const session = bySession.get(`${routerId}:${login}`);

    const recorded = normalizeMac(row?.used_mac);
    const mac = recorded || normalizeMac(device?.mac_address) || normalizeMac(session?.mac_address);
    const hostname = String(row?.used_hostname || '').trim() || pickHostname(device);
    const source: VoucherUsedBy['source'] = recorded
      ? 'recorded'
      : normalizeMac(device?.mac_address)
        ? 'device'
        : normalizeMac(session?.mac_address)
          ? 'session'
          : '';

    row.used_by = {
      mac,
      hostname,
      ip: String(device?.ip_address || '').trim(),
      online: !!device && String(device.ended_at || '') === '' && String(device.status || '') !== 'inactive',
      lastSeen: device?.last_seen || session?.last_seen || null,
      source,
    } satisfies VoucherUsedBy;
  }
}

/**
 * The MAC a voucher was burned by, for callers that only know the login name
 * (the RADIUS session path has no Calling-Station-Id).
 */
export function macForVoucherUser(db: any, routerId: number, username: string): string {
  const login = String(username || '').trim().toLowerCase();
  if (!login) return '';
  try {
    const device = db.prepare(
      `SELECT mac_address FROM active_devices
        WHERE router_id = ? AND LOWER(TRIM(user)) = ?
        ORDER BY last_seen DESC LIMIT 1`
    ).get(routerId, login) as any;
    if (device) return normalizeMac(device.mac_address);
  } catch (err) {
    // fall through to the session table
  }
  try {
    const session = db.prepare(
      `SELECT mac_address FROM device_sessions
        WHERE router_id = ? AND LOWER(TRIM(username)) = ?
        ORDER BY last_seen DESC LIMIT 1`
    ).get(routerId, login) as any;
    return normalizeMac(session?.mac_address);
  } catch (err) {
    return '';
  }
}
