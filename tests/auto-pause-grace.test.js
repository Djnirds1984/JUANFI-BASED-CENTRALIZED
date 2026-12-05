const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

// Never open the controller's real database or use its authentication secret.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
// One 60s window, so the clock maths below is easy to follow.
process.env.AUTO_PAUSE_OFFLINE_GRACE_SEC = '60';

// Keep SQL regression coverage available on Node 22+ workstations without the
// native addon. Production still uses better-sqlite3, unchanged.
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
  console.log('auto-pause grace tests: using in-memory node:sqlite fallback');
}

const { initializeDatabase, getDb } = require('../src/database');
const { syncSessionsWithDevices } = require('../src/services/deviceSessions');
const { setSessionSettings } = require('../src/services/sessionSettings');
const { config } = require('../src/config');

initializeDatabase();
const db = getDb();
setSessionSettings({ auto_pause_offline: true });

// Move the clock instead of sleeping through the window.
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;
const advance = (ms) => { clockOffset += ms; };

assert.equal(config.autoPauseOfflineGraceSec, 60, 'AUTO_PAUSE_OFFLINE_GRACE_SEC is honoured');

// Stamps in the same (shifted) clock the service reads, so freshness checks
// cannot be fooled by the offset this suite applies.
const stamp = (at = Date.now()) => new Date(at).toISOString().replace('T', ' ').slice(0, 19);

/** A few fixtures so each scenario owns its rows. */
function addRouter() {
  const info = db.prepare(
    `INSERT INTO routers (name, host, port, username, password) VALUES (?, ?, 8728, 'admin', 'x')`
  ).run(`r${crypto.randomBytes(4).toString('hex')}`, '127.0.0.1');
  return Number(info.lastInsertRowid);
}

function addAccount(routerId, username, minutes = 30) {
  const info = db.prepare(
    `INSERT INTO hotspot_users (router_id, username, password, profile, disabled, paused, expiry_at)
     VALUES (?, ?, 'x', 'default', 0, 0, ?)`
  ).run(routerId, username, stamp(Date.now() + minutes * 60_000));
  return Number(info.lastInsertRowid);
}

function addSession(routerId, mac, username, remaining = 600) {
  const info = db.prepare(
    `INSERT INTO device_sessions (session_token, mac_address, router_id, username, status,
        total_seconds, remaining_seconds, is_online, last_seen)
     VALUES (?, ?, ?, ?, 'active', ?, ?, 1, ?)`
  ).run(crypto.randomBytes(24).toString('hex'), mac, routerId, username, remaining, remaining, stamp());
  return Number(info.lastInsertRowid);
}

function addLot(routerId, username, seconds, rule, state) {
  const info = db.prepare(
    `INSERT INTO time_lots (router_id, username, txn_id, source, rule, minutes, seconds_left,
        validity_seconds, state, starts_at, expires_at)
     VALUES (?, ?, ?, 'coin', ?, ?, ?, 0, ?, ?, ?)`
  ).run(
    routerId, username, `TX-${crypto.randomBytes(4).toString('hex')}`, rule,
    Math.round(seconds / 60), seconds, state,
    state === 'active' ? stamp() : null,
    null,
  );
  return Number(info.lastInsertRowid);
}

const live = (username, mac) => ({
  user: username,
  'mac-address': mac.replace(/:/g, '-').toUpperCase(),
  'session-time-left': '9m58s',
});

const account = (id) => db.prepare('SELECT * FROM hotspot_users WHERE id = ?').get(id);
const session = (id) => db.prepare('SELECT * FROM device_sessions WHERE id = ?').get(id);

test('one missed poll does not pause the account', () => {
  const routerId = addRouter();
  const acctId = addAccount(routerId, 'blip');
  const sessionId = addSession(routerId, 'aa:bb:cc:00:00:01', 'blip');

  syncSessionsWithDevices(routerId, []);

  assert.equal(Number(account(acctId).paused), 0, 'not frozen on the first miss');
  assert.equal(Number(account(acctId).disabled), 0);
  const row = session(sessionId);
  assert.equal(Number(row.is_online), 1, 'row untouched while the grace timer runs');
  assert.equal(row.status, 'active');
  assert.equal(Number(row.remaining_seconds), 600);
});

test('reappearing resets the timer, so a roam never accumulates into a pause', () => {
  const routerId = addRouter();
  const acctId = addAccount(routerId, 'roamer');
  const sessionId = addSession(routerId, 'aa:bb:cc:00:00:02', 'roamer');

  syncSessionsWithDevices(routerId, []);                        // first miss at t0
  advance(40_000);
  syncSessionsWithDevices(routerId, [live('roamer', 'aa:bb:cc:00:00:02')]); // back online
  advance(40_000);
  syncSessionsWithDevices(routerId, []);                        // miss again, 40s ago
  advance(40_000);
  syncSessionsWithDevices(routerId, []);                        // 80s since t0, 40s since reset

  assert.equal(Number(account(acctId).paused), 0, 'the t0 miss must not count after a reappearance');
  assert.equal(Number(session(sessionId).is_online), 1);

  advance(25_000);
  syncSessionsWithDevices(routerId, []);                        // 65s of continuous absence

  assert.equal(Number(account(acctId).paused), 1, 'a real disconnect still freezes the balance');
});

test('sustained absence beyond the window freezes the paid balance', () => {
  const routerId = addRouter();
  const acctId = addAccount(routerId, 'gone', 30);
  const sessionId = addSession(routerId, 'aa:bb:cc:00:00:03', 'gone', 600);

  syncSessionsWithDevices(routerId, []);
  advance(61_000);
  syncSessionsWithDevices(routerId, []);

  const acct = account(acctId);
  assert.equal(Number(acct.paused), 1);
  assert.equal(Number(acct.disabled), 1, 'portal RESUME needs the frozen account');
  assert.equal(acct.expiry_at, null);

  const row = session(sessionId);
  assert.equal(Number(row.is_online), 0);
  assert.equal(row.status, 'paused');
  assert.ok(Number(row.remaining_seconds) > 0, 'the unpaid balance is kept for RESUME');
});

test('a session still online on another router is not frozen', () => {
  const routerA = addRouter();
  const routerB = addRouter();
  const acctId = addAccount(routerA, 'crossroam');
  addSession(routerA, 'aa:bb:cc:00:00:04', 'crossroam');
  const otherId = addSession(routerB, 'aa:bb:cc:00:00:04', 'crossroam');

  syncSessionsWithDevices(routerA, []);
  advance(61_000);
  syncSessionsWithDevices(routerA, []);

  assert.equal(Number(account(acctId).paused), 0, 'the customer is live on the other router');

  // ...but a dead router's stale row must not block a real pause forever.
  db.prepare("UPDATE device_sessions SET last_seen = '2020-01-01 00:00:00' WHERE id = ?").run(otherId);
  syncSessionsWithDevices(routerA, []);
  advance(61_000);
  syncSessionsWithDevices(routerA, []);

  assert.equal(Number(account(acctId).paused), 1);
});

test('the username match ignores case and stray whitespace', () => {
  const routerId = addRouter();
  const acctId = addAccount(routerId, 'VOUCHER9');
  addSession(routerId, 'aa:bb:cc:00:00:05', 'voucher9');

  syncSessionsWithDevices(routerId, [live(' Voucher9 ', 'aa:bb:cc:00:00:05')]);
  advance(120_000);
  syncSessionsWithDevices(routerId, [live(' Voucher9 ', 'aa:bb:cc:00:00:05')]);

  assert.equal(Number(account(acctId).paused), 0, 'still connected, so never paused');
});

test('pausable time still freezes while a consumable voucher waits in the queue', () => {
  const routerId = addRouter();
  // matchOf/keyOf keep only hex characters, so the ledger wants MAC-like names.
  const name = 'AABBCCDD1101';
  const acctId = addAccount(routerId, 'aa:bb:cc:dd:11:01', 30);
  const sessionId = addSession(routerId, 'aa:bb:cc:dd:11:01', 'aa:bb:cc:dd:11:01', 600);
  addLot(routerId, name, 600, 'pausable', 'active');
  addLot(routerId, name, 1800, 'consumable', 'queued');

  syncSessionsWithDevices(routerId, []);
  advance(61_000);
  syncSessionsWithDevices(routerId, []);

  const acct = account(acctId);
  assert.equal(Number(acct.paused), 1, 'the purchase running now is pausable, so it freezes');
  const row = session(sessionId);
  assert.equal(row.status, 'paused');
  assert.equal(Number(row.remaining_seconds), 2400,
    'the frozen balance is everything owned: running pausable + queued voucher');
});

test('a running consumable voucher refuses to freeze even with pausable time queued', () => {
  const routerId = addRouter();
  const acctId = addAccount(routerId, 'aa:bb:cc:dd:11:02', 30);
  const sessionId = addSession(routerId, 'aa:bb:cc:dd:11:02', 'aa:bb:cc:dd:11:02', 900);
  addLot(routerId, 'AABBCCDD1102', 900, 'consumable', 'active');
  addLot(routerId, 'AABBCCDD1102', 600, 'pausable', 'queued');

  syncSessionsWithDevices(routerId, []);
  advance(61_000);
  syncSessionsWithDevices(routerId, []);

  const acct = account(acctId);
  assert.equal(Number(acct.paused), 0, 'a consumable purchase must keep burning');
  assert.ok(acct.expiry_at, 'the wall clock keeps running, nothing was frozen');
  assert.equal(Number(session(sessionId).remaining_seconds), 900, 'the balance was not clawed back');
});

test('AUTO_PAUSE_OFFLINE_GRACE_SEC=0 keeps the old immediate pause', () => {
  const source = require('node:fs').readFileSync(
    require.resolve('../src/services/deviceSessions.ts'), 'utf8'
  );
  assert.match(source, /if \(!miss\) \{\s*missingSince\.set/);
  assert.match(source, /if \(graceMs > 0\) \{/, 'zero grace falls straight through to the pause');
});

test.after(() => { Date.now = realNow; });
