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
  }
  require.cache[require.resolve('better-sqlite3')].exports = TestDatabase;
}

const { initializeDatabase, getDb } = require('../src/database');
initializeDatabase();
const db = getDb();
// Voucher rows carry a router reference; the fixture router id is arbitrary.
db.pragma('foreign_keys = OFF');

const { buildOverviewStats } = require('../src/api/monitoring');

const ROOT = path.join(__dirname, '..');
const source = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('every figure under the Total Sales tile is today only', () => {
  // Today on the shop clock. A row stamped "now" is today; two days back can
  // never share the shop's date, whatever the hour the suite happens to run.
  const today = "datetime('now')";
  const twoDaysAgo = "datetime('now', '-2 days')";

  const voucher = db.prepare(
    `INSERT INTO vouchers (router_id, code, username, profile, price, is_used, used_at)
     VALUES (1, ?, 'u', 'default', ?, 1, ${today})`
  );
  voucher.run('TODAY-V', 100);
  db.prepare(
    `INSERT INTO vouchers (router_id, code, username, profile, price, is_used, used_at)
     VALUES (1, 'OLD-V', 'u', 'default', 250, 1, ${twoDaysAgo})`
  ).run();
  // Unused codes are not money.
  db.prepare(
    `INSERT INTO vouchers (router_id, code, username, profile, price, is_used)
     VALUES (1, 'NEW-V', 'u', 'default', 999, 0)`
  ).run();

  const payment = db.prepare(
    `INSERT INTO payments (reference, amount, status, paid_at)
     VALUES (?, ?, ?, ${today})`
  );
  payment.run('G-TODAY', 50, 'paid');
  db.prepare(
    `INSERT INTO payments (reference, amount, status, paid_at)
     VALUES ('G-OLD', 500, 'paid', ${twoDaysAgo})`
  ).run();
  // A pending GCash row is not money yet.
  db.prepare(
    `INSERT INTO payments (reference, amount, status)
     VALUES ('G-PEND', 700, 'pending')`
  ).run();

  const coin = db.prepare(
    `INSERT INTO aircoins_sales (device_id, coins, status, created_at)
     VALUES (1, ?, ?, ${today})`
  );
  coin.run(30, 'ok');
  coin.run(20, 'unassigned');
  // Unknown/errored coin rows never count, today or later.
  coin.run(5000, 'error');
  db.prepare(
    `INSERT INTO aircoins_sales (device_id, coins, status, created_at)
     VALUES (1, 900, 'ok', ${twoDaysAgo})`
  ).run();

  const { sales } = buildOverviewStats(db);

  // Lifetime takings stay the headline.
  assert.equal(sales.total, 350 + 550 + 950);
  // The line under it is one day's takings, per channel.
  assert.equal(sales.todayVouchers, 100);
  assert.equal(sales.todayGcash, 50);
  assert.equal(sales.todayCoins, 50);
  assert.equal(sales.today, 200);
  // ... and its parts add up to it, which is what the tile claims to show.
  assert.equal(sales.today, sales.todayVouchers + sales.todayGcash + sales.todayCoins);
});

test('the dashboard has no all-time figure left under the sales tile', () => {
  const app = source('public/js/app.js');

  // Both the first paint and the 2s repaint format the line the same way.
  assert.match(app, /<div class="stat-sub" data-stat="sales-sub">\$\{this\.salesBreakdown\(stats\.sales\)\}<\/div>/);
  assert.match(app, /setStat\('sales-sub', this\.salesBreakdown\(stats\.sales\)\)/);

  // The old shape mixed a today total with lifetime channel figures.
  assert.doesNotMatch(app, /stats\.sales\.(vouchers|gcash|coins)\b/);
  assert.match(app, /sales: \{ total: 0, today: 0, todayVouchers: 0, todayGcash: 0, todayCoins: 0 \}/);

  const body = app.slice(app.indexOf('salesBreakdown(sales) {'), app.indexOf('salesBreakdown(sales) {') + 400);
  assert.match(body, /s\.todayVouchers/);
  assert.match(body, /s\.todayGcash/);
  assert.match(body, /s\.todayCoins/);
});
