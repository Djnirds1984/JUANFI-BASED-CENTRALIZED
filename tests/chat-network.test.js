const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');

// Never open the controller's real database or use its authentication secret.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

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
  console.log('chat network tests: using in-memory node:sqlite fallback');
}

const { initializeDatabase, getDb } = require('../src/database');
const vendoRoster = require('../src/services/vendoRoster');
initializeDatabase();
const db = getDb();

db.prepare(
  "INSERT INTO routers (id, name, host, port, username, password) VALUES (1, 'Shop Router', '10.0.0.1', 8728, 'admin', 'x')"
).run();

// The roster is the developer's real device list on disk; keep the test
// independent of it and of the hotspot config.js.
const candidates = [
  { value: 'aircoins:5', name: 'Melanie Annex', ip: '10.0.200.208', routerId: 1, subnets: ['10.0.200.0/24'] },
  { value: 'aircoins:6', name: 'Kurama Main', ip: '10.0.201.10', routerId: 1, subnets: ['10.0.201.0/24'] },
];
vendoRoster.vendoCandidates = () => candidates;

// ---- the resolver (real code, fixture roster) ---------------------------------

test('a lease inside a declared subnet names that machine', () => {
  const vendo = vendoRoster.vendoForClient('10.0.200.57', 1, candidates);
  assert.equal(vendo.name, 'Melanie Annex');
  assert.equal(vendo.ip, '10.0.200.208');
  assert.equal(vendo.reason, 'subnet');
});

test('the machine address itself resolves by address', () => {
  const vendo = vendoRoster.vendoForClient('10.0.201.10', 1, candidates);
  assert.equal(vendo.name, 'Kurama Main');
  assert.equal(vendo.reason, 'address');
});

test('two machines on one flat /24 stay unmapped instead of guessing', () => {
  const flat = [
    { value: 'a', name: 'Counter A', ip: '10.0.50.10', routerId: 1, subnets: [] },
    { value: 'b', name: 'Counter B', ip: '10.0.50.11', routerId: 1, subnets: [] },
  ];
  assert.equal(vendoRoster.vendoForClient('10.0.50.57', 1, flat), null);
});

test('no lease means no answer', () => {
  assert.equal(vendoRoster.vendoForClient('', 1, candidates), null);
  assert.equal(vendoRoster.vendoForClient('not-an-ip', 1, candidates), null);
});

// ---- the chat thread remembers WHERE the customer is --------------------------

let server, base;
const ADMIN = jwt.sign({ userId: 1, username: 'admin', role: 'admin' }, process.env.JWT_SECRET);

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/chat', require('../src/api/chat').default);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function call(path, { method = 'GET', body, admin = false } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (admin) headers.Authorization = `Bearer ${ADMIN}`;
  return fetch(base + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
}

const MAC = (n) => `aa:bb:cc:00:10:0${n}`;
const threadOf = (mac) => db.prepare('SELECT * FROM chat_threads WHERE mac = ?').get(mac);
const threadIn = async (mac) => (await call('/api/chat/threads', { admin: true })).body.find((t) => t.mac === mac);

test('existing databases are healed with the lease columns', () => {
  const cols = db.prepare("PRAGMA table_info('chat_threads')").all().map((c) => c.name);
  assert.ok(cols.includes('client_ip'), 'client_ip column');
  assert.ok(cols.includes('client_ip_at'), 'client_ip_at column');
});

test('a message from the portal stores the lease it came from', async () => {
  const res = await call('/api/chat/messages', {
    method: 'POST',
    body: { mac: MAC(1), ip: '10.0.200.57', routerId: 1, body: 'no internet here' },
  });
  assert.equal(res.status, 200);

  const thread = threadOf(MAC(1));
  assert.equal(thread.client_ip, '10.0.200.57');
  assert.ok(thread.client_ip_at, 'the stamp tells the admin how fresh the lease is');
});

test('every portal poll refreshes the lease (roaming customer)', async () => {
  const res = await call(`/api/chat/thread?mac=${MAC(1)}&ip=10.0.200.99&routerId=1`);
  assert.equal(res.status, 200);
  assert.equal(threadOf(MAC(1)).client_ip, '10.0.200.99');
});

test('the admin inbox says which sub-vendo the chat belongs to', async () => {
  const thread = await threadIn(MAC(1));
  assert.ok(thread, 'thread is listed');
  assert.equal(thread.client_ip, '10.0.200.99');
  assert.equal(thread.vendo.name, 'Melanie Annex');
  assert.equal(thread.vendo.ip, '10.0.200.208');
  assert.equal(thread.vendo.reason, 'subnet');
});

test('an old thread without a lease falls back to the router device mirror', async () => {
  db.prepare(
    "INSERT INTO active_devices (router_id, mac_address, ip_address) VALUES (1, ?, '10.0.201.77')"
  ).run(MAC(2));
  db.prepare("INSERT INTO chat_threads (mac, router_id) VALUES (?, 1)").run(MAC(2));

  const thread = await threadIn(MAC(2));
  assert.equal(thread.client_ip, '10.0.201.77');
  assert.equal(thread.vendo.name, 'Kurama Main');
});

test('a thread with no known lease stays honest instead of guessing', async () => {
  db.prepare("INSERT INTO chat_threads (mac, router_id) VALUES (?, 1)").run(MAC(3));

  const thread = await threadIn(MAC(3));
  assert.equal(thread.client_ip, '');
  assert.equal(thread.vendo, null);
});

test('an IP-keyed thread uses its own identity as the lease', async () => {
  db.prepare("INSERT INTO chat_threads (mac, router_id) VALUES ('ip:10.0.200.150', 1)").run();

  const thread = await threadIn('ip:10.0.200.150');
  assert.equal(thread.client_ip, '10.0.200.150');
  assert.equal(thread.vendo.name, 'Melanie Annex');
});

// ---- front-end contract -------------------------------------------------------

test('the admin UI shows the sub-vendo in the list and the conversation header', () => {
  const fs = require('node:fs');
  const page = fs.readFileSync(require.resolve('../public/js/app.js'), 'utf8');
  const css = fs.readFileSync(require.resolve('../public/css/style.css'), 'utf8');

  assert.match(page, /chatNetworkLabel\(thread\)/);
  assert.match(page, /Sub-vendo: \$\{vendo\.name\}/);
  assert.match(page, /class="chat-thread-net"/);
  assert.match(page, /class="chat-net-line"/);
  assert.match(page, /unconfirmed/);
  assert.ok(css.includes('.chat-thread-net'), 'thread line styling');
  assert.ok(css.includes('.chat-net-line'), 'header line styling');
});
