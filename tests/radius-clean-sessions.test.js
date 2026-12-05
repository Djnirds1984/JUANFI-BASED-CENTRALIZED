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

const { purgeOldSessions, normalizePurgeDays } = require('../src/services/sessionCleanup');

const ROOT = path.join(__dirname, '..');
const source = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const OLD = '2020-01-01 00:00:00';
const RECENT = new Date().toISOString().replace('T', ' ').slice(0, 19);
const FUTURE = new Date(Date.now() + 3600000).toISOString().replace('T', ' ').slice(0, 19);

db.prepare(
  "INSERT INTO routers (id, name, host, port, username, password, is_active, auth_mode) VALUES (1, 'Shop', '10.0.0.1', 8728, 'admin', 'x', 1, 'radius')"
).run();

function reset() {
  db.exec(`
    DELETE FROM radius_sessions;
    DELETE FROM session_bindings;
    DELETE FROM device_sessions;
    DELETE FROM active_devices;
    DELETE FROM hotspot_users;
  `);
}

function addSession(username, { status, started, stopped }) {
  return Number(db.prepare(
    `INSERT INTO radius_sessions (router_id, username, session_id, status, started_at, updated_at, stopped_at)
     VALUES (1, ?, ?, ?, ?, ?, ?)`
  ).run(username, `sid-${username}-${status}`, status, started, stopped || started, stopped || null).lastInsertRowid);
}

function addToken(mac, { status, online, remaining, lastSeen, username }) {
  return Number(db.prepare(
    `INSERT INTO device_sessions (session_token, mac_address, username, router_id, total_seconds,
                                  remaining_seconds, status, is_online, first_seen, last_seen)
     VALUES (?, ?, ?, 1, 60, ?, ?, ?, ?, ?)`
  ).run(`tok-${mac}-${status}`, mac, username || '', remaining, status, online ? 1 : 0, lastSeen, lastSeen).lastInsertRowid);
}

function addDevice(mac, { status, lastSeen, user, access, name }) {
  return Number(db.prepare(
    `INSERT INTO active_devices (router_id, mac_address, status, last_seen, ended_at, user, access_mode, custom_hostname)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)`
  ).run(mac, status, lastSeen, lastSeen, user || '', access || 'normal', name || '').lastInsertRowid);
}

function addAccount(username, { expiry, paused }) {
  return Number(db.prepare(
    `INSERT INTO hotspot_users (router_id, username, password, profile, disabled, expiry_at, paused)
     VALUES (1, ?, '', 'default', ?, ?, ?)`
  ).run(username, paused ? 1 : 0, expiry, paused ? 1 : 0).lastInsertRowid);
}

const rowCount = (table) => db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n;

test('preview reports what would go but deletes nothing', () => {
  reset();
  addSession('old-finished', { status: 'stopped', started: OLD, stopped: OLD });
  addSession('recent-finished', { status: 'stopped', started: RECENT, stopped: RECENT });
  addSession('live', { status: 'active', started: RECENT });
  addToken('AA:00:00:00:00:01', { status: 'expired', online: 0, remaining: 0, lastSeen: OLD });
  addDevice('AA:00:00:00:00:09', { status: 'inactive', lastSeen: OLD });

  const before = { rs: rowCount('radius_sessions'), ds: rowCount('device_sessions'), ad: rowCount('active_devices') };
  const preview = purgeOldSessions(1, { days: 1 });

  assert.equal(preview.dryRun, true);
  assert.equal(preview.radiusSessions, 1, 'only the old finished session counts');
  assert.equal(preview.deviceSessions, 1, 'only the expired idle token counts');
  assert.equal(preview.devices, 1, 'only the stale device row counts');
  assert.equal(preview.total, 3);

  assert.deepEqual(
    { rs: rowCount('radius_sessions'), ds: rowCount('device_sessions'), ad: rowCount('active_devices') },
    before,
    'preview must roll back'
  );
});

test('confirmed purge removes exactly the previewed records', () => {
  reset();
  addSession('old-finished', { status: 'stopped', started: OLD, stopped: OLD });
  addSession('recent-finished', { status: 'stopped', started: RECENT, stopped: RECENT });
  addSession('live', { status: 'active', started: RECENT });
  addToken('AA:00:00:00:00:01', { status: 'expired', online: 0, remaining: 0, lastSeen: OLD });
  addDevice('AA:00:00:00:00:09', { status: 'inactive', lastSeen: OLD });

  const preview = purgeOldSessions(1, { days: 1 });
  const removed = purgeOldSessions(1, { days: 1, confirm: true });

  assert.equal(removed.dryRun, false);
  assert.deepEqual(
    { rs: removed.radiusSessions, ds: removed.deviceSessions, ad: removed.devices },
    { rs: preview.radiusSessions, ds: preview.deviceSessions, ad: preview.devices }
  );
  assert.equal(rowCount('radius_sessions'), 2, 'active + recent finished stay');
  assert.equal(rowCount('device_sessions'), 0);
  assert.equal(rowCount('active_devices'), 0);

  const usernames = db.prepare('SELECT username FROM radius_sessions ORDER BY username').all().map((r) => r.username);
  assert.deepEqual(usernames, ['live', 'recent-finished']);
});

test('live sessions, paused balances and tied devices survive', () => {
  reset();
  // A paused customer: token frozen with time, account paused, old device row.
  addToken('AA:00:00:00:00:10', { status: 'paused', online: 0, remaining: 1500, lastSeen: OLD, username: 'paused-account' });
  addAccount('paused-account', { expiry: FUTURE, paused: true });
  addDevice('AA:00:00:00:00:10', { status: 'offline', lastSeen: OLD, user: 'paused-account' });

  // A device row tied to a token that is old but still owns time.
  addToken('AA:00:00:00:00:11', { status: 'active', online: 0, remaining: 600, lastSeen: OLD });
  addDevice('AA:00:00:00:00:11', { status: 'inactive', lastSeen: OLD });

  // A live session row, a blocked device, a named device and a recent device.
  addSession('live', { status: 'active', started: OLD });
  addDevice('AA:00:00:00:00:12', { status: 'inactive', lastSeen: OLD, access: 'blocked' });
  addDevice('AA:00:00:00:00:13', { status: 'inactive', lastSeen: OLD, name: 'Counter PC' });
  addDevice('AA:00:00:00:00:14', { status: 'inactive', lastSeen: RECENT });

  // An account with paid time protects its device even when the token is gone.
  addDevice('AA:00:00:00:00:15', { status: 'inactive', lastSeen: OLD, user: 'paid-account' });
  addAccount('paid-account', { expiry: FUTURE, paused: false });

  const report = purgeOldSessions(1, { days: 1, confirm: true });
  assert.equal(report.radiusSessions, 0, 'an active accounting row is never removed');
  assert.equal(report.deviceSessions, 0, 'tokens with time or paused stay');
  assert.equal(report.devices, 0, 'protected device rows stay');
  assert.equal(rowCount('active_devices'), 6);
});

test('old tokens and ghost rows of another router are left alone', () => {
  reset();
  db.prepare(
    "INSERT OR IGNORE INTO routers (id, name, host, port, username, password, is_active) VALUES (2, 'Other', '10.0.0.2', 8728, 'admin', 'x', 1)"
  ).run();
  db.prepare(
    `INSERT INTO radius_sessions (router_id, username, session_id, status, started_at, updated_at, stopped_at)
     VALUES (2, 'other-old', 'sid-2', 'stopped', ?, ?, ?)`
  ).run(OLD, OLD, OLD);
  db.prepare(
    `INSERT INTO device_sessions (session_token, mac_address, username, router_id, remaining_seconds, status, is_online, first_seen, last_seen)
     VALUES ('tok-2', 'BB:00:00:00:00:01', '', 2, 0, 'expired', 0, ?, ?)`
  ).run(OLD, OLD);
  db.prepare(
    `INSERT INTO active_devices (router_id, mac_address, status, last_seen, ended_at)
     VALUES (2, 'BB:00:00:00:00:09', 'inactive', ?, ?)`
  ).run(OLD, OLD);

  const report = purgeOldSessions(1, { days: 1, confirm: true });
  assert.equal(report.total, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM radius_sessions WHERE router_id = 2').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM device_sessions WHERE router_id = 2').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM active_devices WHERE router_id = 2').get().n, 1);
});

test('the day window is clamped to a sane range', () => {
  assert.equal(normalizePurgeDays(undefined), 1);
  assert.equal(normalizePurgeDays('abc'), 1);
  assert.equal(normalizePurgeDays(0), 1);
  assert.equal(normalizePurgeDays(-4), 1);
  assert.equal(normalizePurgeDays('3'), 3);
  assert.equal(normalizePurgeDays(400), 365);
});

test('RADIUS page exposes the cleanup button and the preview-then-delete flow', () => {
  const app = source('public/js/app.js');
  const api = source('public/js/api.js');
  const routes = source('src/api/hotspot.ts');

  assert.match(app, /id="radius-clean-sessions"/, 'button markup');
  assert.match(app, /api\.purgeOldSessions\(this\.selectedRouterId, days, false\)/, 'preview call');
  assert.match(app, /api\.purgeOldSessions\(this\.selectedRouterId, days, true\)/, 'confirmed call');
  assert.match(app, /Live sessions, paused balances and devices with time left are kept\./);

  assert.match(api, /async purgeOldSessions\(routerId, days = 1, confirm = false\)/);
  assert.match(api, /purge-old-sessions`, \{ days, confirm \}/);

  assert.match(routes, /router\.post\('\/router\/:routerId\/purge-old-sessions'/);
  assert.match(routes, /confirm: req\.body\?\.confirm === true/);
});
