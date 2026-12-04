const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// The controller's real database and coin settings are never touched: this file
// lives in memory with its settings in a throwaway directory, and the router is
// reported as offline so a credit stays panel-side.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.AIRCOINS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'aircoins-claim-'));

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
  console.log('coin claim tests: using in-memory node:sqlite fallback');
}

// One registered AirCoins box, stubbed before any service reads the registry
// file: the machine is what makes an unassigned credit claimable at all.
const DEVICE = { id: 1, name: 'Vendo 1', ip: '10.0.0.9', firmwareType: 'aircoins', routerId: 1 };
const registryPath = require.resolve('../src/services/deviceRegistry');
require.cache[registryPath] = {
  id: registryPath,
  filename: registryPath,
  loaded: true,
  exports: {
    loadDevices: () => [DEVICE],
    findDevice: (id) => (Number(id) === 1 ? DEVICE : undefined),
    findDeviceByIp: () => undefined,
    saveDevices: () => {},
    firmwareTypeOf: (device) => (device && device.firmwareType === 'aircoins' ? 'aircoins' : 'juanfi'),
  },
};

const { initializeDatabase, getDb } = require('../src/database');
const { mikroTikService } = require('../src/services/mikrotik');
const { claimUnassignedCredit } = require('../src/services/coinClaim');
const { buildSupportFacts, runTool } = require('../src/services/aiTools');

initializeDatabase();
const db = getDb();
mikroTikService.isConnected = () => false;

db.prepare(
  "INSERT INTO routers (id, name, host, port, username, password, is_active) VALUES (1, 'Shop Router', '10.0.0.1', 8728, 'admin', 'x', 1)",
).run();
db.prepare('INSERT INTO system_settings (id) VALUES (1) ON CONFLICT(id) DO NOTHING').run();

function threadFor(mac, clientIp = '192.168.50.10') {
  db.prepare('INSERT INTO chat_threads (mac, router_id, client_ip) VALUES (?, 1, ?)').run(mac, clientIp);
  return db.prepare('SELECT * FROM chat_threads WHERE mac = ?').get(mac);
}

/** A coin sale the machine wrote with `mac = ''`: money taken, nobody credited. */
function unassignedSale(coins, minutesAgo, deviceId = 1) {
  return Number(db.prepare(
    `INSERT INTO aircoins_sales (device_id, router_id, mac, coins, minutes, status, error, created_at)
     VALUES (?, 1, '', ?, 0, 'unassigned', 'No fixed sale target and no open session', datetime('now', ?))`,
  ).run(deviceId, coins, `-${minutesAgo} minutes`).lastInsertRowid);
}

const saleRow = (id) => db.prepare('SELECT * FROM aircoins_sales WHERE id = ?').get(id);
const ledgerTotal = (deviceId) =>
  Number(db.prepare('SELECT COALESCE(SUM(coins), 0) AS coins FROM aircoins_sales WHERE device_id = ?').get(deviceId).coins);

test('the coin ledger can remember who claimed an unassigned sale', () => {
  const columns = db.prepare("PRAGMA table_info('aircoins_sales')").all().map((c) => c.name);
  for (const column of ['claimed_at', 'claimed_mac', 'claim_thread_id']) {
    assert.ok(columns.includes(column), `aircoins_sales.${column}`);
  }
});

test('a complaint moves the machine\'s unassigned coins onto that device', async () => {
  const mac = 'AABBCC000101';
  const saleId = unassignedSale(3, 2);
  const thread = threadFor('aa:bb:cc:00:01:01');

  const claim = await claimUnassignedCredit({ deviceId: 1, macNoColon: mac, threadId: thread.id });

  assert.equal(claim.status, 'claimed');
  assert.equal(claim.coins, 3, 'the coins come from the ledger, not from the chat');
  assert.equal(claim.minutes, 30, 'three one-peso coins buy thirty minutes on the machine\'s own rates');
  assert.equal(claim.saleId, saleId);
  assert.ok(claim.remainingSeconds > 0);
  assert.equal(claim.minutesAgo, 2);

  const row = saleRow(saleId);
  assert.equal(row.status, 'ok', 'the unassigned row became a normal sale');
  assert.equal(row.mac, mac, 'and it now belongs to the customer who complained');
  assert.equal(Number(row.minutes), 30);
  assert.equal(row.claimed_mac, mac);
  assert.equal(Number(row.claim_thread_id), Number(thread.id));
  assert.ok(row.claimed_at, 'the claim is stamped');
  assert.equal(ledgerTotal(1), 3, 'the same pesos are still one row - revenue was not written twice');

  // The time really landed on the device account the router authenticates.
  const account = db.prepare(
    "SELECT username, expiry_at, disabled FROM hotspot_users WHERE router_id = 1 AND username = ?",
  ).get(mac);
  assert.ok(account, 'a hotspot account exists for the device');
  assert.equal(Number(account.disabled), 0);
  const minutesLeft = (new Date(account.expiry_at.replace(' ', 'T') + 'Z').getTime() - Date.now()) / 60000;
  assert.ok(minutesLeft > 25 && minutesLeft <= 31, `expected about 30 minutes left, got ${minutesLeft}`);
});

test('the same credit cannot be claimed a second time, by anyone', async () => {
  const ownAgain = await claimUnassignedCredit({
    deviceId: 1,
    macNoColon: 'AABBCC000101',
    threadId: db.prepare("SELECT id FROM chat_threads WHERE mac = 'aa:bb:cc:00:01:01'").get().id,
  });
  assert.equal(ownAgain.status, 'already-claimed', 'this conversation already had its claim');
  assert.equal(ownAgain.minutes, 30);

  // Another customer at the same machine, complaining minutes later: the coins
  // are already somebody's, and the answer says so instead of paying again.
  const other = threadFor('aa:bb:cc:00:01:02');
  const stranger = await claimUnassignedCredit({ deviceId: 1, macNoColon: 'AABBCC000102', threadId: other.id });

  assert.equal(stranger.status, 'already-claimed');
  assert.match(String(stranger.minutesAgo), /^\d+$/);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM hotspot_users WHERE username = 'AABBCC000102'").get().n,
    0,
    'nothing was credited to the second customer',
  );
  assert.equal(ledgerTotal(1), 3);
});

test('a credit from another machine, or from an hour ago, is never claimable', async () => {
  unassignedSale(2, 60, 2);       // the customer's machine, but too old to be this complaint
  const elsewhere = unassignedSale(5, 2, 3); // fresh, but at a different machine

  const thread = threadFor('aa:bb:cc:00:02:02');
  const claim = await claimUnassignedCredit({ deviceId: 2, macNoColon: 'AABBCC000202', threadId: thread.id });

  assert.equal(claim.status, 'none');
  const untouched = saleRow(elsewhere);
  assert.equal(untouched.status, 'unassigned');
  assert.equal(untouched.claimed_at, '');
  assert.equal(untouched.mac, '');
});

test('coins this device already got are not paid again from somebody else\'s row', async () => {
  unassignedSale(4, 6, 2); // taken six minutes ago...
  const own = Number(db.prepare(
    `INSERT INTO aircoins_sales (device_id, router_id, mac, coins, minutes, status, created_at)
     VALUES (2, 1, 'AABBCC000203', 1, 10, 'ok', datetime('now', '-1 minutes'))`,
  ).run().lastInsertRowid);

  const thread = threadFor('aa:bb:cc:00:02:03');
  const claim = await claimUnassignedCredit({ deviceId: 2, macNoColon: 'AABBCC000203', threadId: thread.id });

  assert.equal(claim.status, 'already-credited');
  assert.equal(claim.saleId, own);
  assert.equal(claim.minutes, 10);
  const leftover = db.prepare(
    "SELECT * FROM aircoins_sales WHERE device_id = 2 AND status = 'unassigned'",
  ).get();
  assert.equal(leftover.claimed_at, '', 'the older unclaimed money stays for staff');
});

test('the tool refuses without a managed machine and respects the fix switch', async () => {
  const mac = 'aa:bb:cc:00:03:03';
  const thread = threadFor(mac, '10.0.0.50');
  const saleId = unassignedSale(3, 2);

  const noMachine = await runTool('claim_coin_credit', {}, {
    db, thread, maxFixesPerHour: 3, autofix: true,
    facts: {
      ...(await buildSupportFacts(thread)),
      vendo: null,
      coins: null,
    },
  });
  assert.equal(noMachine.ok, false);
  assert.equal(noMachine.error, 'no-managed-vendo');
  assert.equal(saleRow(saleId).claimed_at, '');

  const facts = await buildSupportFacts(thread);
  assert.equal(facts.coins && facts.coins.deviceId, 1, 'the customer\'s own machine was resolved from the network');

  const switchedOff = await runTool('claim_coin_credit', {}, {
    db, thread, facts, maxFixesPerHour: 3, autofix: false,
  });
  assert.equal(switchedOff.ok, false);
  assert.equal(switchedOff.error, 'autofix-disabled');
  assert.equal(saleRow(saleId).status, 'unassigned', 'with fixes off nothing is credited');

  const claim = await runTool('claim_coin_credit', {}, {
    db, thread, facts, maxFixesPerHour: 3, autofix: true,
  });
  assert.equal(claim.ok, true, claim.spoken);
  assert.equal(claim.data.minutes_added, 30);
  assert.match(claim.spoken, /3 coin\(s\), 30 minutes added/);
  assert.equal(saleRow(saleId).mac, 'AABBCC000303');

  const again = await runTool('claim_coin_credit', {}, {
    db, thread, facts, maxFixesPerHour: 3, autofix: true,
  });
  assert.equal(again.ok, false);
  assert.equal(again.error, 'already-claimed');
  assert.match(again.spoken, /already claimed/);
});
