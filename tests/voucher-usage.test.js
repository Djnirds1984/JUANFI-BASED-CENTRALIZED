'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

// Never open the controller's real database or use its authentication secret.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

// Keep SQL coverage available on Node 22+ workstations without the native addon.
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
  console.log('voucher usage tests: using in-memory node:sqlite fallback');
}

const { initializeDatabase, getDb } = require('../src/database');
const voucherUsage = require('../src/services/voucherUsage');
initializeDatabase();
const db = getDb();

const ROOT = path.join(__dirname, '..');
const source = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

db.prepare(
  "INSERT INTO routers (id, name, host, port, username, password) VALUES (1, 'Shop Router', '10.0.0.1', 8728, 'admin', 'x')"
).run();

let seq = 0;

function addVoucher(fields = {}) {
  const row = {
    router_id: 1,
    code: `TEST-${++seq}`,
    username: `voucher-${seq}`,
    profile: 'default',
    duration_minutes: 60,
    price: 10,
    is_used: 0,
    used_at: null,
    used_mac: '',
    used_hostname: '',
    ...fields,
  };
  const info = db.prepare(
    `INSERT INTO vouchers (router_id, code, username, profile, duration_minutes, price,
                           is_used, used_at, used_mac, used_hostname)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(row.router_id, row.code, row.username, row.profile, row.duration_minutes,
    row.price, row.is_used, row.used_at, row.used_mac, row.used_hostname);
  return Number(info.lastInsertRowid);
}

function readVoucher(id) {
  return db.prepare('SELECT * FROM vouchers WHERE id = ?').get(id);
}

function addDevice(fields = {}) {
  const row = {
    router_id: 1,
    mac_address: 'AA:BB:CC:DD:EE:01',
    ip_address: '10.0.0.31',
    hostname: 'android-phone',
    custom_hostname: '',
    user: 'voucher-0',
    status: 'active',
    last_seen: '2026-12-01 10:00:00',
    ended_at: null,
    ...fields,
  };
  db.prepare(
    `INSERT INTO active_devices (router_id, mac_address, ip_address, hostname, custom_hostname,
                                 user, status, last_seen, ended_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(row.router_id, row.mac_address, row.ip_address, row.hostname,
    row.custom_hostname, row.user, row.status, row.last_seen, row.ended_at);
}

function addDeviceSession(fields = {}) {
  const row = {
    session_token: `token-${++seq}`,
    mac_address: 'AA:BB:CC:DD:EE:02',
    username: 'voucher-0',
    router_id: 1,
    last_seen: '2026-11-30 21:15:00',
    ...fields,
  };
  db.prepare(
    `INSERT INTO device_sessions (session_token, mac_address, username, router_id, last_seen)
     VALUES (?, ?, ?, ?, ?)`
  ).run(row.session_token, row.mac_address, row.username, row.router_id, row.last_seen);
}

// ---- normalising what the networks hand us ------------------------------------

test('every spelling of a MAC becomes AA:BB:CC:DD:EE:FF', () => {
  assert.equal(voucherUsage.normalizeMac('aabbccddee01'), 'AA:BB:CC:DD:EE:01');
  assert.equal(voucherUsage.normalizeMac('aa-bb-cc-dd-ee-01'), 'AA:BB:CC:DD:EE:01');
  assert.equal(voucherUsage.normalizeMac('AA:BB:CC:DD:EE:01'), 'AA:BB:CC:DD:EE:01');
  assert.equal(voucherUsage.normalizeMac(' aabb.ccdd.ee01 '), 'AA:BB:CC:DD:EE:01');
});

test('an address that is not twelve hex digits is refused, not guessed', () => {
  assert.equal(voucherUsage.normalizeMac(''), '');
  assert.equal(voucherUsage.normalizeMac(null), '');
  assert.equal(voucherUsage.normalizeMac('AABBCCDDEE'), '');
  assert.equal(voucherUsage.normalizeMac('not-a-mac'), '');
});

// ---- stamping a code at the moment it is redeemed -----------------------------

test('redeeming stamps the MAC and the name the shop knows the device by', () => {
  addDevice({ mac_address: 'aa:bb:cc:dd:ee:11', user: 'counter-3', custom_hostname: 'Counter 3' });
  const id = addVoucher({ username: 'counter-3' });

  voucherUsage.recordVoucherUse(db, id, 'aabbccddee11');

  const row = readVoucher(id);
  assert.equal(row.used_mac, 'AA:BB:CC:DD:EE:11');
  assert.equal(row.used_hostname, 'Counter 3');
});

test('the DHCP name is used when the shop has given the device no nickname', () => {
  addDevice({ mac_address: 'AA:BB:CC:DD:EE:12', user: 'plain-phone', hostname: 'redmi-note' });
  const id = addVoucher();

  voucherUsage.recordVoucherUse(db, id, 'aabbccddee12');

  assert.equal(readVoucher(id).used_hostname, 'redmi-note');
});

test('an explicit hostname wins over a lookup', () => {
  const id = addVoucher();
  voucherUsage.recordVoucherUse(db, id, 'aa:bb:cc:dd:ee:13', 'Counter 7');
  assert.equal(readVoucher(id).used_hostname, 'Counter 7');
});

test('a second redemption never overwrites who used the code first', () => {
  const id = addVoucher();
  voucherUsage.recordVoucherUse(db, id, 'aa:bb:cc:dd:ee:14', 'Counter 1');
  voucherUsage.recordVoucherUse(db, id, 'aa:bb:cc:dd:ee:99', 'Counter 9');

  const row = readVoucher(id);
  assert.equal(row.used_mac, 'AA:BB:CC:DD:EE:14');
  assert.equal(row.used_hostname, 'Counter 1');
});

test('an unreadable MAC leaves the row clean instead of storing junk', () => {
  const id = addVoucher();
  voucherUsage.recordVoucherUse(db, id, 'garbage');
  assert.equal(readVoucher(id).used_mac, '');
  assert.equal(readVoucher(id).used_hostname, '');
});

// ---- reading it back into the panel -------------------------------------------

test('a recorded MAC is reported as recorded, and the device is still tracked', () => {
  addDevice({ mac_address: 'AA:BB:CC:DD:EE:21', ip_address: '10.0.0.41', user: 'reader-1', custom_hostname: 'Counter 2' });
  const id = addVoucher({ username: 'reader-1', is_used: 1, used_at: '2026-12-01 09:00:00', used_mac: 'AA:BB:CC:DD:EE:21', used_hostname: 'Counter 2' });
  const rows = [readVoucher(id)];

  voucherUsage.attachVoucherUsedBy(db, rows);

  assert.equal(rows[0].used_by.mac, 'AA:BB:CC:DD:EE:21');
  assert.equal(rows[0].used_by.hostname, 'Counter 2');
  assert.equal(rows[0].used_by.ip, '10.0.0.41');
  assert.equal(rows[0].used_by.online, true);
  assert.equal(rows[0].used_by.source, 'recorded');
});

test('a code burned before this existed is matched to the device by login', () => {
  addDevice({ mac_address: 'AA:BB:CC:DD:EE:22', ip_address: '10.0.0.42', user: 'reader-2', custom_hostname: 'Counter 5' });
  const id = addVoucher({ username: 'reader-2', is_used: 1, used_at: '2026-11-01 09:00:00' });
  const rows = [readVoucher(id)];

  voucherUsage.attachVoucherUsedBy(db, rows);

  assert.equal(rows[0].used_by.mac, 'AA:BB:CC:DD:EE:22');
  assert.equal(rows[0].used_by.hostname, 'Counter 5');
  assert.equal(rows[0].used_by.source, 'device');
});

test('an ended device still answers who used it, but shows offline', () => {
  addDevice({
    mac_address: 'AA:BB:CC:DD:EE:23', user: 'reader-3', custom_hostname: 'Counter 8',
    status: 'inactive', ended_at: '2026-12-01 11:30:00', last_seen: '2026-12-01 11:30:00',
  });
  const id = addVoucher({ username: 'reader-3', is_used: 1, used_at: '2026-12-01 11:00:00' });
  const rows = [readVoucher(id)];

  voucherUsage.attachVoucherUsedBy(db, rows);

  assert.equal(rows[0].used_by.mac, 'AA:BB:CC:DD:EE:23');
  assert.equal(rows[0].used_by.online, false);
  assert.equal(rows[0].used_by.lastSeen, '2026-12-01 11:30:00');
});

test('with no mirror row, the recorded session supplies the MAC', () => {
  addDeviceSession({ mac_address: 'AA:BB:CC:DD:EE:24', username: 'reader-4' });
  const id = addVoucher({ username: 'reader-4', is_used: 1, used_at: '2026-11-20 09:00:00' });
  const rows = [readVoucher(id)];

  voucherUsage.attachVoucherUsedBy(db, rows);

  assert.equal(rows[0].used_by.mac, 'AA:BB:CC:DD:EE:24');
  assert.equal(rows[0].used_by.source, 'session');
  assert.equal(rows[0].used_by.online, false);
});

test('a used voucher nobody can be matched to says so instead of inventing one', () => {
  const id = addVoucher({ username: 'nobody-matches-this', is_used: 1, used_at: '2026-11-20 09:00:00' });
  const rows = [readVoucher(id)];

  voucherUsage.attachVoucherUsedBy(db, rows);

  assert.equal(rows[0].used_by.mac, '');
  assert.equal(rows[0].used_by.hostname, '');
  assert.equal(rows[0].used_by.source, '');
});

test('rows without a username or an empty list do not break the resolver', () => {
  const rows = [{ username: '', router_id: 1 }, {}];
  voucherUsage.attachVoucherUsedBy(db, rows);
  assert.equal(rows[0].used_by.source, '');
  assert.equal(rows[1].used_by.mac, '');
  assert.doesNotThrow(() => voucherUsage.attachVoucherUsedBy(db, []));
});

test('macForVoucherUser answers from the mirror, then from the session log', () => {
  addDevice({ mac_address: 'AA:BB:CC:DD:EE:25', user: 'lookup-1', last_seen: '2026-12-01 12:00:00' });
  addDeviceSession({ mac_address: 'AA:BB:CC:DD:EE:26', username: 'lookup-2' });

  assert.equal(voucherUsage.macForVoucherUser(db, 1, 'lookup-1'), 'AA:BB:CC:DD:EE:25');
  assert.equal(voucherUsage.macForVoucherUser(db, 1, 'LOOKUP-2'), 'AA:BB:CC:DD:EE:26');
  assert.equal(voucherUsage.macForVoucherUser(db, 1, 'nobody'), '');
  assert.equal(voucherUsage.macForVoucherUser(db, 1, ''), '');
});

// ---- the four redemption paths must actually stamp the device ------------------

test('the portal redeem records the MAC it already knows', () => {
  const api = source('src/api/vouchers.ts');
  assert.match(api, /recordVoucherUse\(db, voucher\.id, macNoColon\)/);
  assert.match(api, /attachVoucherUsedBy\(db, vouchers as any\[\]\)/);
});

test('both RADIUS voucher branches record the Calling-Station-Id', () => {
  const radius = source('src/services/radiusServer.ts');
  const calls = radius.match(/recordVoucherUse\(db, voucher\.id, callingMac\)/g) || [];
  assert.equal(calls.length, 2);
  // the accept log must survive beside the new call
  assert.match(radius, /\[RADIUS-auth\] ACCEPT/);
});

test('applying a voucher to a live session resolves the MAC by login', () => {
  const sessions = source('src/api/radiusSessions.ts');
  assert.match(sessions, /recordVoucherUse\(db, voucher\.id, macForVoucherUser\(db, routerId, String\(session\.username\)\)\)/);
});

test('the sales report carries the identity through to the panel', () => {
  const report = source('src/services/salesReport.ts');
  assert.match(report, /v\.used_mac, v\.used_hostname/);
  assert.match(report, /attachVoucherUsedBy\(db, vRows\)/);
});

test('an older database gains the two columns on boot', () => {
  const database = source('src/database.ts');
  assert.match(database, /used_mac TEXT NOT NULL DEFAULT ''/);
  assert.match(database, /ALTER TABLE vouchers ADD COLUMN used_mac/);
  assert.match(database, /ALTER TABLE vouchers ADD COLUMN used_hostname/);
  const healed = db.prepare("PRAGMA table_info('vouchers')").all().map((c) => c.name);
  assert.ok(healed.includes('used_mac'));
  assert.ok(healed.includes('used_hostname'));
});

// ---- the panel must show it ---------------------------------------------------

test('both voucher tables and the sales report have a Used by column', () => {
  const app = source('public/js/app.js');
  const headers = app.match(/<th>Used by<\/th>/g) || [];
  assert.equal(headers.length, 3, 'radius vouchers, local vouchers and sales report');
  assert.equal((app.match(/this\.voucherUsedByCell\(v\)/g) || []).length, 2);
  assert.match(app, /this\.voucherUsedByCell\(v, false\)/);
});

test('the cell shows the MAC, the name, the state and never a raw apostrophe', () => {
  const cell = source('public/js/app.js');
  assert.match(cell, /voucherUsedByCell\(voucher, showWhen\)/);
  assert.match(cell, /const used = voucher\.used_by \|\| \{\}/);
  assert.match(cell, /voucher-usedby-none">not recorded</);
  // a hostname is customer-supplied text: it goes through the escaper
  assert.match(cell, /this\.escapeHtml\(host\)/);
  assert.match(cell, /this\.escapeAttr\(title\)/);
});

test('the redeemed-vouchers CSV exports who used each code', () => {
  const app = source('public/js/app.js');
  assert.match(app, /'Used By MAC', 'Used By Host'/);
});

test('the Used by block has styles', () => {
  const css = source('public/css/style.css');
  assert.match(css, /\.voucher-usedby \{/);
  assert.match(css, /\.voucher-usedby-host/);
  assert.match(css, /\.voucher-usedby-none/);
});
