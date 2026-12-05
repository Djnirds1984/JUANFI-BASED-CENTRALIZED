'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const jwt = require('jsonwebtoken');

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

// Editing is an admin action, so the request carries a real token.
const TOKEN = jwt.sign({ userId: 1, username: 'admin', role: 'admin' }, process.env.JWT_SECRET);

db.prepare(
  "INSERT INTO routers (id, name, host, port, username, password, is_active) VALUES (1, 'Shop Router', '10.0.0.1', 8728, 'admin', 'x', 1)"
).run();

function reset() {
  db.exec('DELETE FROM hotspot_users; DELETE FROM vouchers; DELETE FROM radius_profiles; DELETE FROM time_lots;');
  db.prepare("UPDATE routers SET auth_mode = 'api' WHERE id = 1").run();
}

const utcNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

// A redeemed code owns exactly one ledger row keyed `VOUCHER-<id>`; that row is
// the time the customer actually holds.
function addLot(voucherId, {
  mac = 'AABBCCDDEEFF', seconds = 1800, minutes = 60, state = 'active',
  rule = 'pausable', validity = 0, expiresAt = null,
} = {}) {
  db.prepare(
    `INSERT INTO time_lots (router_id, username, txn_id, source, rule, minutes, seconds_left,
                            validity_seconds, state, starts_at, expires_at, created_at, updated_at)
     VALUES (1, ?, ?, 'voucher', ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
  ).run(mac, `VOUCHER-${voucherId}`, rule, minutes, seconds, validity, state, '2026-01-01 00:00:00', expiresAt);
}

function addVoucher({ minutes = 60, price = 0, radiusProfileId = null, profile = 'default', rule = 'pausable', validity = 0, used = 0 } = {}) {
  const code = 'EDIT-' + crypto.randomBytes(2).toString('hex').toUpperCase();
  const info = db.prepare(
    `INSERT INTO vouchers (router_id, code, username, profile, duration_minutes, price,
                           is_used, used_mac, used_hostname, voucher_rule, validity_minutes, radius_profile_id)
     VALUES (1, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?)`
  ).run(code, code, profile, minutes, price, used, rule, validity, radiusProfileId);
  return { id: Number(info.lastInsertRowid), code };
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

const putVoucher = (base, id, body, auth = true) => fetch(base + `/api/vouchers/router/1/${id}`, {
  method: 'PUT',
  headers: {
    'Content-Type': 'application/json',
    ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}),
  },
  body: JSON.stringify(body),
}).then(async r => ({ status: r.status, body: await r.json() }));

test('an unused voucher can be corrected (time, price, rule, expiry)', async () => {
  reset();
  const v = addVoucher({ minutes: 60 });

  await withServer(async (base) => {
    const res = await putVoucher(base, v.id, {
      durationMinutes: 90,
      price: 12.5,
      voucherRule: 'pausable',
      validityMinutes: 180,
    });
    assert.equal(res.status, 200);
    assert.equal(Number(res.body.voucher.duration_minutes), 90);
    assert.equal(Number(res.body.voucher.price), 12.5);
    assert.equal(Number(res.body.voucher.validity_minutes), 180);

    const row = db.prepare(
      'SELECT duration_minutes, price, voucher_rule, validity_minutes FROM vouchers WHERE id = ?'
    ).get(v.id);
    assert.equal(Number(row.duration_minutes), 90);
    assert.equal(Number(row.price), 12.5);
    assert.equal(row.voucher_rule, 'pausable');
    assert.equal(Number(row.validity_minutes), 180);

    // No router is configured in this harness, so the panel says so instead of
    // pretending the router-side limit changed.
    assert.equal(res.body.routerSynced, false);
    assert.match(String(res.body.warning), /router is offline/);
  });
});

// The reason this edit exists: a pausable voucher that was already redeemed
// must still be correctable while its time is alive. The edit lands on the
// ledger lot and is published from it, never on the calendar record alone.
test('a used voucher that still holds time can be re-ruled and topped up', async () => {
  reset();
  db.prepare("UPDATE routers SET auth_mode = 'radius' WHERE id = 1").run();
  db.prepare("INSERT INTO radius_profiles (id, router_id, name) VALUES (5, 1, 'promo')").run();
  const v = addVoucher({ minutes: 60, used: 1, radiusProfileId: 5, profile: 'promo' });
  db.prepare('UPDATE vouchers SET used_at = ? WHERE id = ?').run(utcNow(), v.id);
  addLot(v.id, { seconds: 1800, minutes: 60, state: 'active' });

  await withServer(async (base) => {
    const res = await putVoucher(base, v.id, {
      durationMinutes: 90,
      voucherRule: 'pausable',
      validityMinutes: 120,
    });
    assert.equal(res.status, 200);
    assert.equal(Number(res.body.voucher.duration_minutes), 90);
    assert.equal(res.body.voucher.editable, true, 'the response keeps the row editable for the UI');
    assert.equal(Number(res.body.voucher.time_left_seconds), 3600);

    const lot = db.prepare('SELECT * FROM time_lots WHERE txn_id = ?').get(`VOUCHER-${v.id}`);
    assert.equal(Number(lot.seconds_left), 3600, 'the +30 minutes moved the live balance, not a new lot');
    assert.equal(lot.rule, 'pausable');
    assert.equal(Number(lot.validity_seconds), 7200);
    assert.ok(lot.expires_at, 'a pausable live lot carries its window');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM time_lots').get().n), 1, 'no duplicate lot');

    // The list the panel renders must offer Edit for this row.
    const list = await fetch(base + '/api/vouchers/router/1?type=radius', {
      headers: { Authorization: `Bearer ${TOKEN}` },
    }).then(r => r.json());
    const row = list.vouchers.find(x => Number(x.id) === v.id);
    assert.equal(row.editable, true);
    assert.equal(Number(row.time_left_seconds), 3600);

    // Shrinking below what is left closes the lot like a spent purchase.
    const shrink = await putVoucher(base, v.id, { durationMinutes: 30 });
    assert.equal(shrink.status, 200);
    assert.equal(shrink.body.voucher.editable, false);
    const closed = db.prepare('SELECT seconds_left, state FROM time_lots WHERE txn_id = ?').get(`VOUCHER-${v.id}`);
    assert.equal(Number(closed.seconds_left), 0);
    assert.equal(closed.state, 'consumed');
  });
});

test('a used voucher whose time is spent stays locked', async () => {
  reset();
  const spent = addVoucher({ minutes: 60, used: 1 });
  addLot(spent.id, { seconds: 0, state: 'consumed' });
  const burned = addVoucher({ minutes: 60, used: 1 });
  db.prepare('UPDATE vouchers SET used_at = ? WHERE id = ?').run('2020-01-01 00:00:00', burned.id);

  await withServer(async (base) => {
    const a = await putVoucher(base, spent.id, { durationMinutes: 600, price: 99 });
    assert.equal(a.status, 400);
    assert.match(a.body.error, /already run out/);

    // No ledger row at all and its operator window long gone.
    const b = await putVoucher(base, burned.id, { durationMinutes: 600 });
    assert.equal(b.status, 400);

    const row = db.prepare('SELECT duration_minutes, price FROM vouchers WHERE id = ?').get(spent.id);
    assert.equal(Number(row.duration_minutes), 60);
    assert.equal(Number(row.price), 0);
  });
});

test('a code burned straight at the router login is updated with a warning', async () => {
  reset();
  const v = addVoucher({ minutes: 60, used: 1, validity: 1440 });
  db.prepare('UPDATE vouchers SET used_at = ? WHERE id = ?').run(utcNow(), v.id);

  await withServer(async (base) => {
    const res = await putVoucher(base, v.id, { durationMinutes: 90 });
    assert.equal(res.status, 200);
    assert.equal(Number(res.body.voucher.duration_minutes), 90);
    assert.equal(res.body.routerSynced, false);
    assert.match(String(res.body.warning), /directly at the router login/);
  });
});

test('a RADIUS voucher switches profile and rule; consumable drops the expiry', async () => {
  reset();
  db.prepare("UPDATE routers SET auth_mode = 'radius' WHERE id = 1").run();
  db.prepare("INSERT INTO radius_profiles (id, router_id, name) VALUES (5, 1, 'promo')").run();
  db.prepare("INSERT INTO radius_profiles (id, router_id, name) VALUES (6, 1, 'promo2')").run();
  const v = addVoucher({ minutes: 30, radiusProfileId: 5, profile: 'promo' });
  db.prepare(
    "INSERT INTO hotspot_users (router_id, username, password, profile, radius_profile_id) VALUES (1, ?, '', 'promo', 5)"
  ).run(v.code);

  await withServer(async (base) => {
    const res = await putVoucher(base, v.id, {
      radiusProfileId: 6,
      voucherRule: 'consumable',
      validityMinutes: 600, // ignored: consumable time never expires
      durationMinutes: 45,
      price: 5,
    });
    assert.equal(res.status, 200);
    assert.equal(Number(res.body.voucher.radius_profile_id), 6);
    assert.equal(res.body.voucher.profile, 'promo2');
    assert.equal(res.body.voucher.voucher_rule, 'consumable');
    assert.equal(Number(res.body.voucher.validity_minutes), 0);
    assert.equal(Number(res.body.voucher.duration_minutes), 45);

    const user = db.prepare('SELECT radius_profile_id FROM hotspot_users WHERE username = ?').get(v.code);
    assert.equal(Number(user.radius_profile_id), 6, 'the code login follows the new profile');
  });
});

test('bad input is rejected without touching the row', async () => {
  reset();
  db.prepare("UPDATE routers SET auth_mode = 'radius' WHERE id = 1").run();
  db.prepare("INSERT INTO radius_profiles (id, router_id, name) VALUES (5, 1, 'promo')").run();
  const v = addVoucher({ minutes: 60, radiusProfileId: 5, profile: 'promo' });

  await withServer(async (base) => {
    const badProfile = await putVoucher(base, v.id, { radiusProfileId: 999 });
    assert.equal(badProfile.status, 400);
    assert.match(badProfile.body.error, /not found for this router/);

    const badPrice = await putVoucher(base, v.id, { price: -1 });
    assert.equal(badPrice.status, 400);

    const badDuration = await putVoucher(base, v.id, { durationMinutes: 999999 });
    assert.equal(badDuration.status, 400);

    const row = db.prepare('SELECT duration_minutes, price, radius_profile_id FROM vouchers WHERE id = ?').get(v.id);
    assert.equal(Number(row.duration_minutes), 60);
    assert.equal(Number(row.price), 0);
    assert.equal(Number(row.radius_profile_id), 5);
  });
});

test('editing requires an admin token', async () => {
  reset();
  const v = addVoucher({ minutes: 60 });

  await withServer(async (base) => {
    const res = await putVoucher(base, v.id, { durationMinutes: 600 }, false);
    assert.equal(res.status, 401);
    const row = db.prepare('SELECT duration_minutes FROM vouchers WHERE id = ?').get(v.id);
    assert.equal(Number(row.duration_minutes), 60);
  });
});

test('the panel offers Edit on every row that still has time', () => {
  const app = source('public/js/app.js');
  assert.match(app, /showEditRadiusVoucherModal/);
  assert.match(app, /showEditApiVoucherModal/);
  assert.match(app, /async submitEditRadiusVoucher/);
  assert.match(app, /async submitEditApiVoucher/);
  assert.match(app, /has already run out/, 'the refusal explains itself');
  assert.match(app, /v\.is_used && v\.editable === false/, 'only finished codes are locked');
  assert.match(app, /of its time is still running/, 'a used code shows what is left before it is changed');
  assert.match(app, /api\.updateVoucher\(this\.selectedRouterId, voucherId, \{/, 'the modal saves through the API');
  assert.match(app, /this\.radiusVoucherList = vouchers;/, 'the RADIUS list feeds the modal');
  assert.match(app, /this\.apiVoucherCache = vouchers;/, 'the local list feeds the modal');

  const client = source('public/js/api.js');
  assert.match(client, /async updateVoucher\(routerId, voucherId, data\) \{/);
  assert.match(client, /this\.put\(`\/vouchers\/router\/\$\{routerId\}\/\$\{voucherId\}`, data\)/);

  const api = source('src/api/vouchers.ts');
  assert.match(api, /router\.put\('\/router\/:routerId\/:voucherId'/);
  assert.match(api, /can no longer be edited/);
  assert.match(api, /res\.status\(409\)\.json\(\{ error: 'This code is online right now/, 'a logged-in code is never recreated under the customer');
  assert.match(api, /SET duration_minutes = \?, price = \?, voucher_rule = \?, validity_minutes = \?/);
  assert.match(api, /function applyVoucherEditToLots\(/, 'the edit lands on the ledger lot');
  assert.match(api, /rebuildAccountTime\(db, routerId, applied\.username\)/, 'the account is republished from the lot');
});
