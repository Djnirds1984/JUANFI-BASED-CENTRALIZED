const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

// Same isolation as the rest of the RADIUS suite: in-memory database, a
// throwaway secret, and no router or RADIUS traffic at all.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

// Keep the suite runnable on Node 22+ workstations without the native addon.
try {
  const probe = new (require('better-sqlite3'))(':memory:');
  probe.close();
} catch (error) {
  if (!/bindings file|NODE_MODULE_VERSION/.test(error.message)) throw error;
  const { DatabaseSync } = require('node:sqlite');
  class TestDatabase extends DatabaseSync {
    pragma(sql) { this.exec(`PRAGMA ${sql}`); }
    transaction(action) {
      return (...args) => {
        this.exec('BEGIN');
        try { const result = action(...args); this.exec('COMMIT'); return result; }
        catch (error) { this.exec('ROLLBACK'); throw error; }
      };
    }
  }
  require.cache[require.resolve('better-sqlite3')].exports = TestDatabase;
  console.log('Grouped device tests: using in-memory node:sqlite fallback');
}

const { initializeDatabase, getDb } = require('../src/database');
const { listRadiusDevices, getRadiusDeviceDetail } = require('../src/services/radiusDevices');
initializeDatabase();
const db = getDb();

// A phone that randomised its MAC: the token moved from OLD_MAC to NEW_MAC and
// the router still lists the abandoned MAC as an offline device row.
const OLD_MAC = '50:7b:9d:3c:0a:d2';
const NEW_MAC = '4c:34:88:a4:31:ed';
const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

beforeEach(() => {
  db.exec('DELETE FROM session_bindings; DELETE FROM device_sessions; DELETE FROM active_devices; DELETE FROM routers;');
  db.prepare("INSERT INTO routers (id, name, host, username, password, auth_mode) VALUES (1, 'Test', '127.0.0.1', 'test', '', 'radius')").run();
});

after(() => db.close());

function deviceRow(overrides = {}) {
  const data = {
    router_id: 1,
    mac_address: NEW_MAC,
    ip_address: '192.168.88.20',
    hostname: 'Phone',
    custom_hostname: '',
    user: '',
    server: 'hotspot1',
    login_by: 'http-chap',
    access_mode: 'normal',
    status: 'active',
    uptime: '1h2m',
    session_time_left: '30m',
    bytes_in: 1000,
    bytes_out: 2000,
    rx_rate: '1 Mbps',
    tx_rate: '512 kbps',
    mikrotik_active_id: '*1',
    first_seen: stamp(Date.now() - 7200000),
    last_seen: stamp(Date.now()),
    ended_at: null,
    ...overrides,
  };
  const keys = Object.keys(data);
  const info = db.prepare(
    `INSERT INTO active_devices (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`
  ).run(...keys.map((key) => data[key]));
  return Number(info.lastInsertRowid);
}

function session(overrides = {}) {
  const data = {
    session_token: 'a'.repeat(48),
    mac_address: NEW_MAC,
    previous_mac: OLD_MAC,
    username: '4C3488A431ED',
    profile: 'Aircoins',
    router_id: 1,
    hotspot_server: 'hotspot1',
    total_seconds: 3600,
    remaining_seconds: 1800,
    status: 'active',
    is_online: 1,
    first_seen: stamp(Date.now() - 7200000),
    last_seen: stamp(Date.now()),
    last_rebind_at: stamp(Date.now() - 60000),
    ...overrides,
  };
  const keys = Object.keys(data);
  const info = db.prepare(
    `INSERT INTO device_sessions (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`
  ).run(...keys.map((key) => data[key]));
  return Number(info.lastInsertRowid);
}

function bind(sessionId, oldMac, newMac, minutesAgo = 5) {
  db.prepare(
    `INSERT INTO session_bindings (session_id, old_mac, new_mac, hotspot_server, reason, created_at)
     VALUES (?, ?, ?, 'hotspot1', 'roam', ?)`
  ).run(sessionId, oldMac, newMac, stamp(Date.now() - minutesAgo * 60000));
}

test('a MAC change folds into one device row instead of a ghost offline entry', () => {
  const oldId = deviceRow({
    mac_address: OLD_MAC,
    status: 'offline',
    mikrotik_active_id: '',
    ended_at: stamp(Date.now() - 60000),
    last_seen: stamp(Date.now() - 60000),
  });
  const newId = deviceRow();
  const sessionId = session();
  bind(sessionId, OLD_MAC, NEW_MAC);

  const list = listRadiusDevices(1);
  assert.equal(list.devices.length, 1, 'one row per physical device');

  const device = list.devices[0];
  assert.equal(device.key, `s${sessionId}`);
  assert.equal(device.state, 'online');
  assert.equal(device['session-id'], sessionId);
  assert.equal(device['mac-address'], NEW_MAC.toLowerCase());
  assert.deepEqual(device['left-behind-macs'], [OLD_MAC.toLowerCase()]);
  assert.deepEqual(device['device-ids'].slice().sort((a, b) => a - b), [oldId, newId].sort((a, b) => a - b));
  assert.equal(list.counts.all, 1);
  assert.equal(list.counts.online, 1);
  assert.equal(list.counts.offline, 0);

  const detail = getRadiusDeviceDetail(1, `s${sessionId}`);
  assert.ok(detail, 'the device screen must resolve from its key');
  assert.equal(detail.device.key, `s${sessionId}`);
  assert.equal(detail.activeRow.mikrotikActiveId, '*1');
  assert.ok(detail.sessions.some((s) => s.id === sessionId), 'the live token stays listed');

  const left = detail.sessions.find((s) => s.mac === OLD_MAC.toLowerCase());
  assert.ok(left, 'the MAC the device walked away from stays listed');
  assert.equal(left.id, null);
  assert.equal(left.leftBehind, true);
  assert.equal(left.status, 'replaced');

  assert.equal(detail.macHistory.length, 1);
  assert.equal(detail.macHistory[0].oldMac, OLD_MAC.toLowerCase());
  assert.equal(detail.macHistory[0].newMac, NEW_MAC.toLowerCase());
});

test('roaming inside the grace window, surely offline only after it', () => {
  deviceRow({
    mac_address: OLD_MAC,
    status: 'offline',
    mikrotik_active_id: '',
    ended_at: stamp(Date.now() - 5000),
    last_seen: stamp(Date.now() - 5000),
  });

  let list = listRadiusDevices(1);
  assert.equal(list.devices.length, 1);
  assert.equal(list.devices[0].key.startsWith('d'), true, 'no token means a plain device key');
  assert.equal(list.devices[0].state, 'roaming');
  assert.equal(list.counts.roaming, 1);
  assert.equal(list.counts.offline, 0);

  const gone = stamp(Date.now() - 7200000);
  db.prepare('UPDATE active_devices SET ended_at = ?, last_seen = ?').run(gone, gone);

  list = listRadiusDevices(1);
  assert.equal(list.devices[0].state, 'offline');
  assert.equal(list.counts.offline, 1);
  assert.equal(list.counts.roaming, 0);
});

test('access mode is the worst of the whole MAC chain', () => {
  deviceRow({
    mac_address: OLD_MAC,
    status: 'offline',
    access_mode: 'bypassed',
    mikrotik_active_id: '',
    ended_at: stamp(Date.now() - 3600000),
    last_seen: stamp(Date.now() - 3600000),
  });
  deviceRow({ access_mode: 'blocked' });
  const sessionId = session({ is_online: 0, status: 'paused', last_seen: stamp(Date.now() - 3600000) });
  bind(sessionId, OLD_MAC, NEW_MAC);

  const list = listRadiusDevices(1);
  assert.equal(list.devices.length, 1);
  assert.equal(list.devices[0]['access-mode'], 'blocked', 'a block on any MAC covers the device');
  assert.equal(list.counts.blocked, 1);
  assert.equal(list.counts.bypassed, 0);
});

test('an unknown or malformed key resolves to nothing', () => {
  deviceRow();
  assert.equal(getRadiusDeviceDetail(1, 'x1'), null);
  assert.equal(getRadiusDeviceDetail(1, 's999'), null);
  assert.equal(getRadiusDeviceDetail(1, ''), null);
});
