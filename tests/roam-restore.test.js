const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const test = require('node:test');

// Never open the controller's real database or use its authentication secret.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
// Freeze on the first missed poll: the auto-resume path is what matters here,
// not how long the device has to be gone before the freeze happens.
process.env.AUTO_PAUSE_OFFLINE_GRACE_SEC = '0';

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
  console.log('roam-restore tests: using in-memory node:sqlite fallback');
}

const { initializeDatabase, getDb } = require('../src/database');
const { mikroTikService } = require('../src/services/mikrotik');
const { restoreSession, syncSessionsWithDevices } = require('../src/services/deviceSessions');
const { setSessionSettings } = require('../src/services/sessionSettings');

initializeDatabase();
const db = getDb();
setSessionSettings({ auto_pause_offline: true });

const stamp = (at = Date.now()) => new Date(at).toISOString().replace('T', ' ').slice(0, 19);

function addRouter() {
  const info = db.prepare(
    `INSERT INTO routers (name, host, port, username, password) VALUES (?, '127.0.0.1', 8728, 'admin', 'x')`
  ).run(`r${crypto.randomBytes(4).toString('hex')}`);
  return Number(info.lastInsertRowid);
}

function addAccount(routerId, username, { paused = 0, pausedAuto = 0, minutes = 30 } = {}) {
  const info = db.prepare(
    `INSERT INTO hotspot_users (router_id, username, password, profile, disabled, paused, paused_auto, expiry_at)
     VALUES (?, ?, 'x', 'default', ?, ?, ?, ?)`
  ).run(
    routerId,
    username,
    paused ? 1 : 0,
    paused ? 1 : 0,
    pausedAuto ? 1 : 0,
    paused ? null : stamp(Date.now() + minutes * 60_000)
  );
  return Number(info.lastInsertRowid);
}

function addSession(routerId, mac, username, remaining = 600, status = 'active', online = 1) {
  const token = crypto.randomBytes(24).toString('hex');
  const info = db.prepare(
    `INSERT INTO device_sessions (session_token, mac_address, router_id, username, status,
        total_seconds, remaining_seconds, is_online, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(token, mac, routerId, username, status, remaining, remaining, online, stamp());
  return { id: Number(info.lastInsertRowid), token };
}

const account = (id) => db.prepare('SELECT * FROM hotspot_users WHERE id = ?').get(id);
const session = (id) => db.prepare('SELECT * FROM device_sessions WHERE id = ?').get(id);

// The router is never contacted in these tests: every identity decision is
// made from the DB, and the cache tests stub the fetch themselves.
const originals = {
  fetchActiveSessions: mikroTikService.fetchActiveSessions,
  fetchActiveConnections: mikroTikService.fetchActiveConnections,
  isConnected: mikroTikService.isConnected,
  removeActiveConnection: mikroTikService.removeActiveConnection,
  invalidateActiveCache: mikroTikService.invalidateActiveCache,
};
mikroTikService.isConnected = () => false;

test.after(() => { Object.assign(mikroTikService, originals); });

// ---------------------------------------------------------------------------
// Router-read sharing: the fix for "restores queue behind 100 polling portals"
// ---------------------------------------------------------------------------

test('concurrent active-session reads share one router fetch', async () => {
  let calls = 0;
  mikroTikService.fetchActiveSessions = async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return [{ id: '*1', mac: 'aa:bb:cc:00:00:01', user: 'u', address: '', server: '' }];
  };
  const routerId = 99001;
  mikroTikService.invalidateActiveCache(routerId);

  const [a, b, c] = await Promise.all([
    mikroTikService.getActiveSessions(routerId),
    mikroTikService.getActiveSessions(routerId),
    mikroTikService.getActiveSessions(routerId),
  ]);

  assert.equal(calls, 1, 'three concurrent callers must queue ONE router read');
  assert.equal(a, b);
  assert.equal(b, c);
  assert.equal(a.length, 1);
});

test('a repeat read inside the TTL is served from cache; invalidate forces a fresh one', async () => {
  let calls = 0;
  mikroTikService.fetchActiveSessions = async () => { calls++; return []; };
  const routerId = 99002;
  mikroTikService.invalidateActiveCache(routerId);

  await mikroTikService.getActiveSessions(routerId);
  await mikroTikService.getActiveSessions(routerId);
  assert.equal(calls, 1, 'second read within SESSION_CACHE_MS is cached');

  await mikroTikService.getActiveSessions(routerId, { maxAgeMs: 0 });
  assert.equal(calls, 2, 'maxAgeMs: 0 bypasses the cache');

  mikroTikService.invalidateActiveCache(routerId);
  await mikroTikService.getActiveSessions(routerId);
  assert.equal(calls, 3, 'a write must not leave a stale snapshot behind');
});

test('the full inventory is shared the same way', async () => {
  let calls = 0;
  mikroTikService.fetchActiveConnections = async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return [];
  };
  const routerId = 99003;
  mikroTikService.invalidateActiveCache(routerId);

  await Promise.all([
    mikroTikService.getActiveConnections(routerId),
    mikroTikService.getActiveConnections(routerId),
  ]);
  assert.equal(calls, 1);
});

// ---------------------------------------------------------------------------
// kickActiveSession: never kill the device we are restoring
// ---------------------------------------------------------------------------

test('a roam kick removes the old session but spares the new MAC', async () => {
  const removed = [];
  mikroTikService.removeActiveConnection = async (routerId, id) => { removed.push(id); };
  mikroTikService.invalidateActiveCache = () => {};

  const sessions = [
    { id: '*new', mac: 'aa:bb:cc:00:00:02', user: 'VOUCHER1', address: '', server: '' },
    { id: '*old', mac: 'aa:bb:cc:00:00:01', user: 'VOUCHER1', address: '', server: '' },
  ];
  const kicked = await mikroTikService.kickActiveSession(1, {
    username: 'VOUCHER1',
    exceptMac: 'aa:bb:cc:00:00:02',
    sessions,
  });

  assert.equal(kicked, true);
  assert.deepEqual(removed, ['*old'], 'the freshly logged-in device keeps its internet');
});

test('the kick reuses the snapshot it is given instead of reading the router again', async () => {
  let reads = 0;
  mikroTikService.fetchActiveSessions = async () => { reads++; return []; };
  mikroTikService.removeActiveConnection = async () => {};
  mikroTikService.invalidateActiveCache = () => {};

  await mikroTikService.kickActiveSession(1, { username: 'X', sessions: [] });
  assert.equal(reads, 0, 'the caller already read the table');
});

// ---------------------------------------------------------------------------
// restoreSession vs auto-pause
// ---------------------------------------------------------------------------

test('an auto-paused device is resumed by its token, not sent to the RESUME panel', async () => {
  const routerId = addRouter();
  const acctId = addAccount(routerId, 'AUTOFREEZE', { paused: true, pausedAuto: true });
  const { id, token } = addSession(routerId, 'aa:bb:cc:00:0a:01', 'AUTOFREEZE', 600, 'paused', 0);

  const res = await restoreSession({ token, mac: 'aa:bb:cc:00:0a:01', routerId });

  assert.equal(res.restore, true, 'the device comes back online without a manual tap');
  assert.equal(res.reason, undefined);
  assert.equal(res.username, 'AUTOFREEZE');

  const acct = account(acctId);
  assert.equal(Number(acct.disabled), 0, 'account re-enabled for RADIUS');
  assert.equal(Number(acct.paused), 0);
  assert.equal(Number(acct.paused_auto), 0, 'cleared so a later manual pause still works');
  const expiryMs = new Date(String(acct.expiry_at).replace(' ', 'T') + 'Z').getTime();
  const leftSec = Math.round((expiryMs - Date.now()) / 1000);
  assert.ok(Math.abs(leftSec - 600) <= 2, `expiry rebuilt from the frozen balance (${leftSec}s)`);

  assert.equal(session(id).status, 'active');
});

test('a pause the customer asked for stays paused across a reload', async () => {
  const routerId = addRouter();
  const acctId = addAccount(routerId, 'MANUALPAUSE', { paused: true, pausedAuto: false });
  const { id, token } = addSession(routerId, 'aa:bb:cc:00:0a:02', 'MANUALPAUSE', 600, 'paused', 0);

  const res = await restoreSession({ token, mac: 'aa:bb:cc:00:0a:02', routerId });

  assert.equal(res.restore, false);
  assert.equal(res.reason, 'paused');
  assert.equal(account(acctId).paused, 1, 'manual pause is honoured');
  assert.equal(session(id).status, 'paused');
});

test('the offline sweep marks the freeze as automatic', () => {
  const routerId = addRouter();
  const acctId = addAccount(routerId, 'SWEEP');
  addSession(routerId, 'aa:bb:cc:00:0a:03', 'SWEEP', 500);

  syncSessionsWithDevices(routerId, []);

  const acct = account(acctId);
  assert.equal(Number(acct.paused), 1);
  assert.equal(Number(acct.paused_auto), 1, 'only an automatic freeze may auto-resume');
});

// ---------------------------------------------------------------------------
// Wiring: the portal must offer the auto flag and act on it
// ---------------------------------------------------------------------------

test('check-session reports pausedAuto and the portal restores instead of showing RESUME', () => {
  const api = fs.readFileSync(require.resolve('../src/api/portal.ts'), 'utf8');
  assert.match(api, /SELECT id, username, paused_auto FROM hotspot_users/);
  assert.match(api, /pausedAuto: Number\(pausedAcct\.paused_auto\) === 1/);
  // check-session must stay on the cheap active-sessions read.
  assert.match(api, /await mikroTikService\.getActiveSessions\(routerId\)/);

  const portal = fs.readFileSync(require.resolve('../public/assets/js/portal.js'), 'utf8');
  const hits = portal.match(/data\.pausedAuto/g) || [];
  assert.ok(hits.length >= 2, 'both the boot check and the 5s sync honour pausedAuto');
  assert.match(portal, /if \(data\.pausedAuto && juanFiSessionAvailable\(\) && window\.JuanFiSession\.getToken\(\)\)/);
});

test('the sync only scans rows that can change on this tick', () => {
  const src = fs.readFileSync(require.resolve('../src/services/deviceSessions.ts'), 'utf8');
  assert.match(
    src,
    /WHERE router_id = \? AND \(is_online = 1 OR status = 'active'\)/,
    '700+ historical rows must not be re-examined every 5s'
  );
});
