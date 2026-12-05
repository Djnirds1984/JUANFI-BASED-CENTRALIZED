'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test, beforeEach } = require('node:test');

// Never open the controller's real database or use its authentication secret.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

// SQL coverage on Node 22+ workstations without the native addon.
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
}

const { initializeDatabase, getDb } = require('../src/database');
const { mikroTikService } = require('../src/services/mikrotik');
const {
  rebuildAccountTime, advanceQueuedLots, activeSeconds, queuedSeconds,
} = require('../src/services/timeLots');
const { advancePurchaseQueues } = require('../src/services/purchaseQueue');

initializeDatabase();
const db = getDb();

// No hardware in the test: nothing is connected, so the router push is a no-op
// and the assertions are about the ledger and the published wall clock.
mikroTikService.isConnected = () => false;
mikroTikService.getActiveConnections = async () => [];

const ROOT = path.join(__dirname, '..');
const source = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const MAC = 'AABBCCDDEE01';
const ms = (text) => Date.parse(String(text).replace(' ', 'T') + 'Z');

db.prepare(
  "INSERT INTO routers (id, name, host, port, username, password, is_active) VALUES (1, 'Shop', '10.0.0.1', 8728, 'admin', 'x', 1)"
).run();

function addLot({
  username = MAC, seconds = 600, minutes = Math.ceil(seconds / 60), state = 'active',
  rule = 'pausable', validity = 0, txn = 'TX-1', expiresAt = null,
} = {}) {
  db.prepare(
    `INSERT INTO time_lots (router_id, username, txn_id, source, rule, minutes, seconds_left,
                            validity_seconds, state, starts_at, expires_at, created_at, updated_at)
     VALUES (1, ?, ?, 'coin', ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
  ).run(username, txn, rule, minutes, seconds, validity, state,
    state === 'active' ? '2026-01-01 00:00:00' : null, expiresAt);
}

beforeEach(() => {
  db.exec('DELETE FROM time_lots; DELETE FROM hotspot_users;');
  db.prepare(
    "INSERT INTO hotspot_users (router_id, username, password, profile, disabled) VALUES (1, ?, '', 'default', 0)"
  ).run(MAC);
});

test('the router is granted the running purchase only, never the queue', () => {
  addLot({ seconds: 600, txn: 'VOUCHER-9', rule: 'pausable' });
  addLot({ seconds: 900, minutes: 15, state: 'queued', txn: 'TX-2' });

  const rebuilt = rebuildAccountTime(db, 1, MAC);

  assert.equal(rebuilt.activeSeconds, 600, 'only the running purchase is granted');
  assert.equal(rebuilt.remaining, 1500, 'the account still owns everything');
  assert.ok(Math.abs(ms(rebuilt.expiryAt) - (Date.now() + 600 * 1000)) < 5000);

  const row = db.prepare('SELECT expiry_at FROM hotspot_users WHERE username = ?').get(MAC);
  assert.equal(row.expiry_at, rebuilt.expiryAt, 'RADIUS reads this number');
});

test('a top-up waits in the queue while the running purchase has time', () => {
  addLot({ seconds: 600, txn: 'VOUCHER-9' });
  addLot({ seconds: 900, minutes: 15, state: 'queued', txn: 'TX-2' });

  const result = advanceQueuedLots(db, 1, MAC, 600);

  assert.equal(result.promoted, false);
  const states = db.prepare('SELECT state FROM time_lots ORDER BY id').all().map(r => r.state);
  assert.deepEqual(states, ['active', 'queued'], 'nothing turns over early');
});

test('the unspent tail is carried and the queued purchase takes over', () => {
  addLot({ seconds: 600, txn: 'VOUCHER-9' });
  addLot({ seconds: 900, minutes: 15, state: 'queued', txn: 'TX-2', validity: 3600 });

  const result = advanceQueuedLots(db, 1, MAC, 8);

  assert.equal(result.promoted, true);
  assert.equal(activeSeconds(db, 1, MAC), 908, 'the 8 seconds left are carried, not lost');
  assert.equal(queuedSeconds(db, 1, MAC), 0);
  assert.ok(Math.abs(ms(result.expiryAt) - (Date.now() + 908 * 1000)) < 5000);

  const rows = db.prepare('SELECT state, seconds_left, expires_at, validity_seconds FROM time_lots ORDER BY id').all();
  assert.equal(rows[0].state, 'consumed', 'the finished purchase is closed');
  assert.equal(rows[1].state, 'active');
  assert.ok(rows[1].expires_at, 'the promoted purchase starts its own window now');
  assert.equal(Number(rows[1].validity_seconds), 3600);
});

test('only a live device with both purchases turns the queue over', async () => {
  addLot({ seconds: 600, txn: 'VOUCHER-9' });
  addLot({ seconds: 900, minutes: 15, state: 'queued', txn: 'TX-2' });

  // Device not on the router: no turn-over, the clock keeps waiting.
  assert.equal(await advancePurchaseQueues(1, [{ user: 'FFFFFFFFFFFF', 'session-time-left': '00:00:05' }]), 0);
  assert.equal(activeSeconds(db, 1, MAC), 600);

  // Same device, 5 seconds left: the next purchase takes over.
  assert.equal(await advancePurchaseQueues(1, [{ user: MAC, 'session-time-left': '00:00:05' }]), 1);
  assert.equal(activeSeconds(db, 1, MAC), 905);

  // Nothing left to turn over on the next tick.
  assert.equal(await advancePurchaseQueues(1, [{ user: MAC, 'session-time-left': '00:14:00' }]), 0);
});

test('a login rebuilds the account from its ledger before judging expiry', () => {
  // The running purchase was reconciled to zero by the sync, so the customer's
  // next login must be granted the queued purchase, not the expired grace.
  addLot({ seconds: 0, state: 'active', txn: 'VOUCHER-9' });
  addLot({ seconds: 1200, minutes: 20, state: 'queued', txn: 'TX-2' });

  const rebuilt = rebuildAccountTime(db, 1, MAC);
  assert.equal(rebuilt.activeSeconds, 1200);
  assert.ok(ms(rebuilt.expiryAt) > Date.now() + 1100 * 1000);

  const radius = source('src/services/radiusServer.ts');
  assert.match(radius, /hasLots\(db, routerId, user\.username\)/, 'RADIUS promotes the queue on login');
  assert.match(radius, /rebuildAccountTime\(db, routerId, user\.username\)/);

  const client = source('src/services/activeDevices.ts');
  assert.match(client, /advancePurchaseQueues\(router\.id, live\)/, 'the 5s sync turns the queue over');
});
