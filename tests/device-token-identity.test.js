const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// Never open the controller's real database or use its authentication secret.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.AUTO_PAUSE_OFFLINE_GRACE_SEC = '0';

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
  console.log('device-token tests: using in-memory node:sqlite fallback');
}

const { initializeDatabase, getDb } = require('../src/database');
const { mikroTikService } = require('../src/services/mikrotik');
const {
  initSession, tokenForAccount, restoreSession, syncSessionsWithDevices, generateSessionToken,
} = require('../src/services/deviceSessions');

initializeDatabase();
const db = getDb();

const stamp = (at = Date.now()) => new Date(at).toISOString().replace('T', ' ').slice(0, 19);

function addRouter() {
  const info = db.prepare(
    `INSERT INTO routers (name, host, port, username, password) VALUES (?, '127.0.0.1', 8728, 'admin', 'x')`
  ).run(`r${crypto.randomBytes(4).toString('hex')}`);
  return Number(info.lastInsertRowid);
}

function addAccount(routerId, username, minutes = 30) {
  db.prepare(
    `INSERT INTO hotspot_users (router_id, username, password, profile, disabled, expiry_at)
     VALUES (?, ?, 'x', 'default', 0, ?)`
  ).run(routerId, username, stamp(Date.now() + minutes * 60_000));
}

function addSession(routerId, fields) {
  const row = {
    token: generateSessionToken(),
    mac: '',
    previousMac: null,
    username: '',
    status: 'active',
    online: 1,
    remaining: 1800,
    ...fields,
  };
  db.prepare(
    `INSERT INTO device_sessions (session_token, mac_address, previous_mac, router_id, username, status,
        total_seconds, remaining_seconds, is_online, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
  ).run(row.token, row.mac, row.previousMac, routerId, row.username, row.status,
    row.remaining, row.remaining, row.online);
  return row.token;
}

const sessionByToken = (token) => db.prepare('SELECT * FROM device_sessions WHERE session_token = ?').get(token);
const rowsFor = (routerId, username) =>
  db.prepare('SELECT * FROM device_sessions WHERE router_id = ? AND UPPER(username) = UPPER(?)').all(routerId, username);

// The router is never contacted: every identity decision is made from the DB.
const originalIsConnected = mikroTikService.isConnected;
mikroTikService.isConnected = () => false;
test.after(() => { mikroTikService.isConnected = originalIsConnected; });

test('a device that presents its token keeps it when the MAC changes', () => {
  const routerId = addRouter();
  const token = addSession(routerId, { mac: 'aa:bb:cc:dd:ee:01', username: 'AABBCCDDEE01' });

  const result = initSession({ token, mac: 'aa:bb:cc:dd:ee:02', routerId });

  assert.equal(result.token, token, 'the browser token must never be replaced by a new one');
  assert.equal(result.created, false);
  const row = sessionByToken(token);
  assert.equal(row.mac_address, 'aa:bb:cc:dd:ee:02');
  assert.equal(row.previous_mac, 'aa:bb:cc:dd:ee:01');
  assert.equal(rowsFor(routerId, 'AABBCCDDEE01').length, 1, 'a rebind must not mint a second token');
  const binding = db.prepare('SELECT * FROM session_bindings WHERE session_id = ?').get(row.id);
  assert.equal(binding.new_mac, 'aa:bb:cc:dd:ee:02');
  assert.equal(binding.old_mac, 'aa:bb:cc:dd:ee:01');
});

test('an unknown token still gets exactly one row for its MAC', () => {
  const routerId = addRouter();
  const first = initSession({ mac: 'aa:bb:cc:dd:ee:03', routerId });
  const again = initSession({ mac: 'aa:bb:cc:dd:ee:03', routerId });
  assert.equal(again.token, first.token);
  assert.equal(again.created, false);
});

test('a credit lands on the account token, not on a fresh token for the MAC', () => {
  const routerId = addRouter();
  const account = 'AABBCCDDEE04';
  addAccount(routerId, account);
  const token = addSession(routerId, { mac: 'aa:bb:cc:dd:ee:04', username: account, online: 0, status: 'paused' });

  const picked = tokenForAccount({ routerId, mac: 'aa:bb:cc:dd:ee:44', username: account });

  assert.equal(picked, token, 'the account already owns a token: reuse it');
  assert.equal(rowsFor(routerId, account).length, 1);
  const row = sessionByToken(token);
  assert.equal(row.mac_address, 'aa:bb:cc:dd:ee:44');
  assert.equal(row.previous_mac, 'aa:bb:cc:dd:ee:04');
});

test('a live connection adopts the account token instead of seeding a duplicate', () => {
  const routerId = addRouter();
  const account = 'AABBCCDDEE05';
  addAccount(routerId, account);
  const token = addSession(routerId, { mac: 'aa:bb:cc:dd:ee:05', username: account, online: 0, status: 'paused' });

  syncSessionsWithDevices(routerId, [
    { mac: 'aa:bb:cc:dd:ee:55', user: account, 'session-time-left': '20m', server: 'hotspot1' },
  ]);

  const rows = rowsFor(routerId, account);
  assert.equal(rows.length, 1, 'one phone must not collect a token per MAC');
  assert.equal(rows[0].session_token, token);
  assert.equal(rows[0].mac_address, 'aa:bb:cc:dd:ee:55');
  assert.equal(Number(rows[0].is_online), 1);
});

test('a browser holding a merged token is handed the row that owns the account', async () => {
  const routerId = addRouter();
  const account = 'AABBCCDDEE06';
  addAccount(routerId, account);
  const keeper = addSession(routerId, { mac: 'aa:bb:cc:dd:ee:06', username: account, remaining: 1800 });
  const merged = addSession(routerId, { mac: '', username: account, status: 'merged', online: 0, remaining: 0 });

  const result = await restoreSession({ token: merged, mac: 'aa:bb:cc:dd:ee:66', routerId });

  assert.equal(result.restore, true);
  assert.equal(result.token, keeper, 'the portal must adopt the token that carries the account');
  assert.equal(sessionByToken(keeper).mac_address, 'aa:bb:cc:dd:ee:66');
});

test('the portal hands its stored token to /session/init', () => {
  const api = fs.readFileSync(path.join(__dirname, '..', 'src', 'api', 'session.ts'), 'utf8');
  assert.match(api, /token: req\.body\?\.token/);
  const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', 'js', 'session.js'), 'utf8');
  assert.match(client, /function adoptToken\(/);
});
