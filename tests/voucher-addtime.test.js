'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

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
initializeDatabase();
const db = getDb();

const ROOT = path.join(__dirname, '..');
const source = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const MAC = 'AA:BB:CC:DD:EE:77';
const MAC_NO_COLON = 'AABBCCDDEE77';

db.prepare(
  "INSERT INTO routers (id, name, host, port, username, password, is_active) VALUES (1, 'Shop Router', '10.0.0.1', 8728, 'admin', 'x', 1)"
).run();

function reset() {
  db.exec('DELETE FROM hotspot_users; DELETE FROM vouchers; DELETE FROM device_sessions;');
}

function addVoucher(minutes) {
  const info = db.prepare(
    `INSERT INTO vouchers (router_id, code, username, profile, duration_minutes, price,
                           is_used, used_at, used_mac, used_hostname)
     VALUES (1, 'ADD-TIME-60', 'voucher-addtime', 'default', ?, 10, 0, NULL, '', '')`
  ).run(minutes);
  return Number(info.lastInsertRowid);
}

function addAccount(minutesLeft) {
  const expiry = new Date(Date.now() + minutesLeft * 60000).toISOString().replace('T', ' ').slice(0, 19);
  db.prepare(
    `INSERT INTO hotspot_users (router_id, username, password, profile, comment, disabled, expiry_at, source)
     VALUES (1, ?, '', 'default', 'Coin-insert MAC user', 0, ?, 'api')`
  ).run(MAC_NO_COLON, expiry);
  return expiry;
}

async function withServer(run) {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/vouchers', require('../src/api/vouchers').default);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

test('redeeming while time is left ADDS to it instead of replacing it', async () => {
  reset();
  const voucherId = addVoucher(60);
  addAccount(10); // 10 minutes still running

  await withServer(async (base) => {
    const res = await fetch(base + '/api/vouchers/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mac: MAC, code: 'ADD-TIME-60', routerId: 1 }),
    }).then(async r => ({ status: r.status, body: await r.json() }));

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.minutes, 60, 'the portal is told how much was added');
    assert.equal(res.body.extended, true, 'this was a top-up, not a fresh grant');
    assert.ok(
      res.body.remainingSeconds >= 69 * 60 && res.body.remainingSeconds <= 70 * 60 + 5,
      `expected ~70 minutes left, got ${res.body.remainingSeconds}s`
    );
  });

  const rows = db.prepare('SELECT username, expiry_at FROM hotspot_users WHERE router_id = 1').all();
  assert.equal(rows.length, 1, 'one account per device - no duplicate row');
  assert.equal(rows[0].username, MAC_NO_COLON);
  const msLeft = new Date(rows[0].expiry_at.replace(' ', 'T') + 'Z').getTime() - Date.now();
  assert.ok(msLeft > 69 * 60000, `stored expiry must stack the voucher onto the 10 minutes left (${Math.round(msLeft / 1000)}s)`);

  assert.equal(db.prepare('SELECT is_used FROM vouchers WHERE id = ?').get(voucherId).is_used, 1);
});

test('a second redemption of the same code is refused and credits nothing', async () => {
  reset();
  addVoucher(30);

  await withServer(async (base) => {
    const first = await fetch(base + '/api/vouchers/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mac: MAC, code: 'ADD-TIME-60', routerId: 1 }),
    }).then(async r => ({ status: r.status, body: await r.json() }));
    assert.equal(first.status, 200);

    const second = await fetch(base + '/api/vouchers/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mac: MAC, code: 'ADD-TIME-60', routerId: 1 }),
    }).then(async r => ({ status: r.status, body: await r.json() }));
    assert.equal(second.status, 409);
    assert.match(second.body.error, /already used/i);
  });
});

test('the redeem endpoint extends the live session the same way a coin does', () => {
  const api = source('src/api/vouchers.ts');
  assert.match(api, /await propagateTimeToRouter\(\{/);
  assert.match(api, /isExtend: hadRemaining/);
  assert.match(api, /logTag: 'voucher-redeem'/);
  // The hand-rolled router push that left connected devices on the old deadline
  // must not come back.
  assert.doesNotMatch(api, /comment: 'Voucher-redeem MAC user'/);
});

test('the connected panel shows one orange voucher button that opens a modal', () => {
  const html = source('public/portal.html');
  const connected = html.slice(html.indexOf('id="connectedPanel"'), html.indexOf('id="coinModal"'));
  assert.match(connected, /id="voucherOpenBtn"/, 'the panel keeps a single REDEEM VOUCHER button');
  assert.match(connected, />REDEEM VOUCHER</);
  assert.doesNotMatch(connected, /voucherInputConnected/, 'the inline field moved into the modal');
  assert.match(html, /#voucherOpenBtn \{[^}]*#f59e0b/, 'the button is orange');

  const modal = html.slice(html.indexOf('id="voucherModal"'), html.indexOf('id="promoModal"'));
  assert.match(modal, /id="voucherInputModal"/, 'the code field lives in the modal');
  assert.match(modal, /id="voucherCancelBtn"/);
  assert.match(modal, /id="voucherRedeemBtn"/);
  assert.match(modal, /border:2px solid #ef4444/, 'cancel is the small red button');
  assert.match(modal, /#10b981/, 'redeem is the small green button');

  // The disconnected panel keeps its CONNECT flow untouched.
  const disconnected = html.slice(html.indexOf('id="disconnectedPanel"'), html.indexOf('id="connectedPanel"'));
  assert.match(disconnected, /id="voucherInput"/);
});

test('the voucher modal redeems onto the device without re-login', () => {
  const js = source('public/assets/js/portal.js');
  const start = js.indexOf('function applyVoucherConnected()');
  assert.ok(start > 0, 'applyVoucherConnected must exist');
  const end = js.indexOf('\nfunction ', start + 10);
  const fn = js.slice(start, end > 0 ? end : undefined);
  assert.match(fn, /fetch\('\/api\/vouchers\/redeem'/);
  assert.match(fn, /showConnectedState\(res\.d\.remainingSeconds\)/);
  assert.doesNotMatch(fn, /doLogin\(/, 'the device is already online - do not submit a fresh login');
  assert.match(fn, /hideModal\('voucherModal'\)/, 'the dialog closes once the code is accepted');
  assert.match(js, /voucherRedeemBtnEl\.addEventListener\('click', function\(\) \{ applyVoucherConnected\(\); \}\)/);
  assert.match(js, /voucherOpenBtn\.addEventListener\('click', function\(\) \{ openVoucherModal\(\); \}\)/);
});
