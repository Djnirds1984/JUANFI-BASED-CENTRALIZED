const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

// Never open the controller's real database or use its authentication secret.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

// Same in-memory fallback the other SQL suites use (Node 22 workstations with
// no compiled better-sqlite3).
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
  console.log('time lot tests: using in-memory node:sqlite fallback');
}

const { initializeDatabase, getDb } = require('../src/database');
const { creditMacAccount } = require('../src/services/timeCredit');
const { stampUtc } = require('../src/services/validityWindow');
const { accountWindowEnded, listTimeLots, liveSeconds } = require('../src/services/timeLots');
const { runHotspotExpirySweep } = require('../src/services/hotspotExpiry');

initializeDatabase();
const db = getDb();

function addRouter() {
  const info = db.prepare(
    `INSERT INTO routers (name, host, port, username, password) VALUES (?, ?, 8728, 'admin', 'x')`
  ).run(`r${crypto.randomBytes(4).toString('hex')}`, '127.0.0.1');
  return Number(info.lastInsertRowid);
}

/** A default profile whose Validity Period is `validitySec` seconds. */
function addProfile(routerId, validitySec) {
  const info = db.prepare(
    `INSERT INTO radius_profiles (router_id, name, validity_period, is_default) VALUES (?, ?, ?, 1)`
  ).run(routerId, `p${crypto.randomBytes(3).toString('hex')}`, validitySec);
  return Number(info.lastInsertRowid);
}

const secondsLeft = (expiryAt) =>
  Math.floor((new Date(String(expiryAt).replace(' ', 'T') + 'Z').getTime() - Date.now()) / 1000);

const lotRows = (routerId, mac) => db.prepare(
  `SELECT * FROM time_lots WHERE router_id = ? AND UPPER(username) = ? ORDER BY id`
).all(routerId, mac).map((row) => ({
  ...row,
  seconds_left: Number(row.seconds_left),
  minutes: Number(row.minutes),
}));

let macSeq = 0;
const nextMac = () => `AABBCCDD01${String(++macSeq).padStart(2, '0')}`;

test('each coin insert is its own lot; the portal total is their sum', () => {
  const routerId = addRouter();
  addProfile(routerId, 3 * 24 * 3600);
  const mac = nextMac();

  creditMacAccount(db, routerId, mac, 10, 'radius', { txnId: 'TX-A', source: 'coin' });
  creditMacAccount(db, routerId, mac, 5, 'radius', { txnId: 'TX-B', source: 'coin' });

  const lots = lotRows(routerId, mac);
  assert.equal(lots.length, 2, 'two purchases, two lots');
  assert.equal(lots[0].txn_id, 'TX-A');
  assert.equal(lots[0].state, 'active', 'the first purchase owns the clock');
  assert.ok(lots[0].seconds_left >= 598 && lots[0].seconds_left <= 600, 'about 10 minutes left');
  assert.ok(lots[0].starts_at, 'an active lot has started');
  assert.ok(lots[1].txn_id === 'TX-B' && lots[1].state === 'queued', 'the second waits its turn');
  assert.equal(lots[1].seconds_left, 300);

  const acct = db.prepare('SELECT expiry_at FROM hotspot_users WHERE username = ?').get(mac);
  assert.ok(Math.abs(secondsLeft(acct.expiry_at) - 900) <= 2, 'the published total is 15 minutes');

  const portal = listTimeLots(db, routerId, mac);
  assert.equal(portal.length, 2);
  assert.equal(portal[0].state, 'active');
  assert.equal(portal[1].state, 'queued');
});

test('batches of one coin feed land in one lot, not one lot per batch', () => {
  const routerId = addRouter();
  addProfile(routerId, 3 * 24 * 3600);
  const mac = nextMac();

  creditMacAccount(db, routerId, mac, 3, 'radius', { txnId: 'TX-FEED', source: 'coin' });
  creditMacAccount(db, routerId, mac, 2, 'radius', { txnId: 'TX-FEED', source: 'coin' });

  const lots = lotRows(routerId, mac);
  assert.equal(lots.length, 1, 'the feed is one transaction');
  assert.ok(lots[0].seconds_left >= 298 && lots[0].seconds_left <= 300, '3 + 2 minutes on the same lot');
  assert.equal(lots[0].minutes, 5);
});

test('a purchase longer than the window keeps its minutes but must be used before the lot deadline', () => {
  const routerId = addRouter();
  addProfile(routerId, 600);
  const mac = nextMac();

  // 60 minutes bought on a 10-minute window: nothing is silently deleted, but
  // the lot itself closes 10 minutes after it starts.
  creditMacAccount(db, routerId, mac, 60, 'radius');

  const lots = lotRows(routerId, mac);
  assert.equal(lots[0].seconds_left, 3600, 'all paid minutes are on the lot');
  const lotDeadline = Math.floor(
    (new Date(String(lots[0].expires_at).replace(' ', 'T') + 'Z').getTime() - Date.now()) / 1000
  );
  assert.ok(lotDeadline > 590 && lotDeadline <= 601, `lot deadline is the 600s window, got ${lotDeadline}s`);

  const acct = db.prepare('SELECT expiry_at FROM hotspot_users WHERE username = ?').get(mac);
  assert.ok(secondsLeft(acct.expiry_at) > 3590, 'the router is told about the whole balance');
});

test('used time is burned oldest-first and the next lot then starts its own clock', async () => {
  const routerId = addRouter();
  addProfile(routerId, 3 * 24 * 3600);
  const mac = nextMac();

  creditMacAccount(db, routerId, mac, 10, 'radius', { txnId: 'TX-1' });
  creditMacAccount(db, routerId, mac, 5, 'radius', { txnId: 'TX-2' });

  // The router now says only 5 minutes are left: 10 minutes were used, so the
  // first lot is finished and the second one takes over.
  db.prepare('UPDATE hotspot_users SET expiry_at = ? WHERE username = ?')
    .run(stampUtc(Date.now() + 300 * 1000), mac);
  await runHotspotExpirySweep(new Date(), routerId);

  const lots = lotRows(routerId, mac);
  assert.equal(lots[0].state, 'consumed');
  assert.equal(lots[0].seconds_left, 0);
  assert.equal(lots[1].state, 'active', 'the queued purchase is now running');
  assert.ok(lots[1].starts_at, 'its window starts when it is promoted');
  assert.ok(liveSeconds(db, routerId, mac) >= 298 && liveSeconds(db, routerId, mac) <= 300);

  const promotedStart = new Date(String(lots[1].starts_at).replace(' ', 'T') + 'Z').getTime();
  assert.ok(Date.now() - promotedStart < 60 * 1000, 'promotion happened just now');
});

test('a lot never used closes on its own deadline; the queued purchase takes over', async () => {
  const routerId = addRouter();
  addProfile(routerId, 3600);
  const mac = nextMac();

  creditMacAccount(db, routerId, mac, 30, 'radius', { txnId: 'TX-OLD' });
  creditMacAccount(db, routerId, mac, 10, 'radius', { txnId: 'TX-NEW' });

  // The first lot's window was 1h; pretend it closed 5 seconds ago.
  db.prepare(
    `UPDATE time_lots SET expires_at = ? WHERE router_id = ? AND UPPER(username) = ? AND state = 'active'`
  ).run(stampUtc(Date.now() - 5000), routerId, mac);

  await runHotspotExpirySweep(new Date(), routerId);

  const lots = lotRows(routerId, mac);
  assert.equal(lots[0].state, 'expired', 'unused time is dropped at its deadline');
  assert.equal(lots[0].seconds_left, 0);
  assert.equal(lots[1].state, 'active', 'the next purchase survives');
  assert.ok(liveSeconds(db, routerId, mac) >= 598 && liveSeconds(db, routerId, mac) <= 600);

  const acct = db.prepare('SELECT expiry_at FROM hotspot_users WHERE username = ?').get(mac);
  assert.ok(Math.abs(secondsLeft(acct.expiry_at) - 600) <= 2, 'only the surviving lot is published');
  assert.equal(accountWindowEnded(db, routerId, { username: mac }), false);
});

test('a paused balance is burned down to what was frozen, never duplicated', async () => {
  const routerId = addRouter();
  addProfile(routerId, 3 * 24 * 3600);
  const mac = nextMac();
  const colon = 'aa:bb:cc:dd:01:99';

  creditMacAccount(db, routerId, mac, 10, 'radius', { txnId: 'TX-P1' });
  creditMacAccount(db, routerId, mac, 5, 'radius', { txnId: 'TX-P2' });

  // Pause froze 7 minutes in device_sessions (3 of the 15 were used).
  db.prepare('UPDATE hotspot_users SET paused = 1, paused_auto = 1, expiry_at = NULL WHERE username = ?').run(mac);
  db.prepare(
    `INSERT INTO device_sessions (session_token, mac_address, router_id, username, status,
       total_seconds, remaining_seconds, is_online, first_seen, last_seen)
     VALUES (?, ?, ?, ?, 'paused', 900, 420, 0, datetime('now'), datetime('now'))`
  ).run(crypto.randomBytes(16).toString('hex'), colon, routerId, mac);

  await runHotspotExpirySweep(new Date(), routerId);

  assert.equal(liveSeconds(db, routerId, mac), 420, 'the ledger matches the frozen balance');
  const acct = db.prepare('SELECT paused, expiry_at FROM hotspot_users WHERE username = ?').get(mac);
  assert.equal(Number(acct.paused), 1, 'a pause inside the window survives the sweep');
  assert.equal(acct.expiry_at, null, 'a paused account keeps no wall clock');
});

test('once every lot is spent the account owns nothing', () => {
  const routerId = addRouter();
  addProfile(routerId, 3 * 24 * 3600);
  const mac = nextMac();

  creditMacAccount(db, routerId, mac, 5, 'radius');
  assert.equal(accountWindowEnded(db, routerId, { username: mac }), false);

  db.prepare(
    `UPDATE time_lots SET expires_at = ? WHERE router_id = ? AND UPPER(username) = ?`
  ).run(stampUtc(Date.now() - 1000), routerId, mac);

  assert.equal(accountWindowEnded(db, routerId, { username: mac }), true);
  assert.equal(liveSeconds(db, routerId, mac), 0);
});

test('the portal spelling of a MAC finds the same lots as the account row', () => {
  const routerId = addRouter();
  addProfile(routerId, 3 * 24 * 3600);
  const mac = nextMac();
  const colon = (mac.toLowerCase().match(/.{2}/g) || []).join(':');

  // The account row is spelled with colons, so the lot inherits that spelling
  // while the portal asks for the colon-less form.
  db.prepare(
    `INSERT INTO hotspot_users (router_id, username, password) VALUES (?, ?, '')`
  ).run(routerId, colon);

  creditMacAccount(db, routerId, mac, 10, 'radius', { txnId: 'TX-COLON' });

  const stored = db.prepare('SELECT username FROM time_lots WHERE txn_id = ?').get('TX-COLON');
  assert.ok(stored.username.includes(':'), 'the lot keeps the account spelling');

  const lots = listTimeLots(db, routerId, mac);
  assert.equal(lots.length, 1, 'the portal form finds the purchase');
  assert.ok(lots[0].leftSeconds >= 598 && lots[0].leftSeconds <= 600);
  assert.equal(listTimeLots(db, routerId, colon).length, 1, 'the account form finds it too');
  assert.equal(liveSeconds(db, routerId, colon), liveSeconds(db, routerId, mac));
  assert.equal(accountWindowEnded(db, routerId, { username: mac }), false);
});
