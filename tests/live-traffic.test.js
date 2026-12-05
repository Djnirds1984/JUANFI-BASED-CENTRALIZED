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
db.pragma('foreign_keys = OFF');

const { rateToBps, liveTrafficTotals } = require('../src/services/liveTraffic');

const ROOT = path.join(__dirname, '..');
const source = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('router rate text is read in bits per second', () => {
  assert.equal(rateToBps('0 bps'), 0);
  assert.equal(rateToBps(''), 0);
  assert.equal(rateToBps(null), 0);
  assert.equal(rateToBps('n/a'), 0);
  assert.equal(rateToBps('512 bps'), 512);
  assert.equal(rateToBps('1.5 kbps'), 1500);
  assert.equal(rateToBps('2 Mbps'), 2000000);
  assert.equal(rateToBps('1.2 Gbps'), 1200000000);
  // RouterOS sends a space-less form on some firmware.
  assert.equal(rateToBps('345.6kbps'), 345600);
});

test('the live total adds up only rows the 5s sync is still touching', () => {
  db.prepare('DELETE FROM active_devices').run();
  const insert = db.prepare(
    `INSERT INTO active_devices (router_id, mac_address, status, rx_rate, tx_rate, last_seen)
     VALUES (1, ?, ?, ?, ?, ?)`
  );
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);

  insert.run('AA:00:00:00:00:01', 'active', '1.5 Mbps', '200 kbps', now);
  insert.run('AA:00:00:00:00:02', 'active', '500 kbps', '0 bps', now);
  // Same shape but the sync stopped touching it (router went away).
  insert.run('AA:00:00:00:00:03', 'active', '9 Mbps', '9 Mbps', stale);
  // Ended sessions never count.
  insert.run('AA:00:00:00:00:04', 'offline', '0 bps', '0 bps', now);

  const totals = liveTrafficTotals();
  assert.equal(totals.devices, 2);
  // The router's bytes-out side (tx_rate) is the download figure: the shop's
  // out:in ratio is about 12:1, so labelling rx as download would invert it.
  assert.equal(totals.downBps, 200000);
  assert.equal(totals.upBps, 2000000);
});

test('the overview carries live speed instead of all-time octet totals', () => {
  const monitoring = source('src/api/monitoring.ts');
  assert.match(monitoring, /live: liveTrafficTotals\(\)/);
  assert.doesNotMatch(monitoring, /SUM\(input_octets\)/);
  assert.doesNotMatch(monitoring, /traffic:\s*\{/);
});

test('the dashboard renders one live speed tile for download and upload', () => {
  const app = source('public/js/app.js');
  assert.match(app, /<div class="stat-label">Live Total Speed<\/div>/);
  assert.match(app, /data-stat="live-down"/);
  assert.match(app, /data-stat="live-up"/);
  assert.match(app, /data-stat="live-sub"/);
  assert.match(app, /setStat\('live-down', this\.formatRate\(live\.downBps\)\)/);
  assert.match(app, /setStat\('live-up', this\.formatRate\(live\.upBps\)\)/);

  // The removed tiles must be gone for good, not just hidden.
  assert.doesNotMatch(app, /Total Download/);
  assert.doesNotMatch(app, /Total Upload/);
  assert.doesNotMatch(app, /data-stat="download"/);
  assert.doesNotMatch(app, /data-stat="upload"/);
  assert.doesNotMatch(app, /stats\.traffic/);
});

test('bits per second render at the right scale on the client', () => {
  const app = source('public/js/app.js');
  const body = app.slice(app.indexOf('formatRate(bps) {'), app.indexOf('formatRate(bps) {') + 400);
  assert.match(body, /'0 bps'/);
  assert.match(body, /kbps/);
  assert.match(body, /Mbps/);
  assert.match(body, /Gbps/);
});
