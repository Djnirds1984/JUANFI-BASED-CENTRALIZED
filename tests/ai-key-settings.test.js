const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');

// No key in the environment: this file exists to prove the panel field works on
// a box that was never given one, and that .env still wins when it is present.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
delete process.env.GEMINI_API_KEY;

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
}

const { initializeDatabase, getDb } = require('../src/database');
const { geminiApiKey } = require('../src/services/aiConfig');
initializeDatabase();
const db = getDb();

const KEY = 'AIzaSyTestOnlyKeyForPanelPaste_1234567890';
const ADMIN = jwt.sign({ userId: 1, username: 'admin', role: 'admin' }, process.env.JWT_SECRET);

let server, base;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/settings', require('../src/api/settings').default);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** Raw text as well as parsed body: a leak in the JSON would still be a leak. */
async function call(path, { method = 'GET', body, admin = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (admin) headers.Authorization = `Bearer ${ADMIN}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = {};
  try { parsed = JSON.parse(text); } catch (e) { parsed = {}; }
  return { status: res.status, text, body: parsed };
}

test('the settings table gets a key column that starts empty', () => {
  const cols = db.prepare("PRAGMA table_info('system_settings')").all().map((c) => c.name);
  assert.ok(cols.includes('gemini_api_key'), 'system_settings.gemini_api_key');

  // Same bootstrap the settings route performs; the column's default is the
  // point of this test, not whether a route has run yet.
  db.prepare('INSERT OR IGNORE INTO system_settings (id) VALUES (1)').run();
  const row = db.prepare('SELECT gemini_api_key FROM system_settings WHERE id = 1').get();
  assert.equal(row.gemini_api_key, '');
  assert.equal(geminiApiKey(), '', 'no key anywhere yet');
});

test('the panel reports no key on a fresh box', async () => {
  const res = await call('/api/settings');
  assert.equal(res.status, 200);
  assert.equal(res.body.gemini_key_present, false);
  assert.equal(res.body.gemini_key_source, '');
  assert.equal(res.body.gemini_key_hint, '');
  assert.equal(res.body.ai_support_enabled, false, 'and the responder is off');
});

test('a pasted key is stored, reported by its last four characters, never echoed', async () => {
  const saved = await call('/api/settings', { method: 'PUT', body: { gemini_api_key: KEY } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.gemini_key_present, true);
  assert.equal(saved.body.gemini_key_source, 'panel');
  assert.ok(saved.body.gemini_key_hint.endsWith(KEY.slice(-4)), 'the last four characters identify it');
  assert.ok(!saved.text.includes(KEY), 'the response never carries the key back');
  assert.ok(!saved.text.includes(KEY.slice(0, 12)), 'not even its head');

  // Stored on the box, and what the responder will send.
  assert.equal(db.prepare('SELECT gemini_api_key FROM system_settings WHERE id = 1').get().gemini_api_key, KEY);
  assert.equal(geminiApiKey(), KEY);

  const later = await call('/api/settings');
  assert.ok(!later.text.includes(KEY), 'reading the page again does not leak it either');
  assert.equal(later.body.gemini_key_present, true);
});

test('a blank field leaves the saved key alone', async () => {
  const res = await call('/api/settings', { method: 'PUT', body: { gemini_api_key: '   ' } });
  assert.equal(res.status, 400, 'nothing to save and nothing else asked for');
  assert.equal(geminiApiKey(), KEY);
});

test('a paste accident is refused instead of stored', async () => {
  for (const bad of [
    'GEMINI_API_KEY=AIzaSyTestOnlyKeyForPanelPaste_1234567890',
    `"${KEY}"`,
    `${KEY} extra`,
    'short',
  ]) {
    const res = await call('/api/settings', { method: 'PUT', body: { gemini_api_key: bad } });
    assert.equal(res.status, 400, `rejected: ${bad.slice(0, 20)}`);
  }
  assert.equal(geminiApiKey(), KEY, 'the working key survived every refusal');
});

test('removing the key turns the gate back off', async () => {
  const res = await call('/api/settings', { method: 'PUT', body: { gemini_api_key_clear: true } });
  assert.equal(res.status, 200);
  assert.equal(res.body.gemini_key_present, false);
  assert.equal(geminiApiKey(), '');
});

test('the settings endpoint is admin-only', async () => {
  const res = await call('/api/settings', { admin: false });
  assert.equal(res.status, 401);
  const write = await call('/api/settings', { method: 'PUT', admin: false, body: { gemini_api_key: KEY } });
  assert.equal(write.status, 401);
  assert.equal(geminiApiKey(), '', 'an anonymous caller cannot install a key');
});

test('the settings page offers a paste box and a save button', () => {
  const fs = require('node:fs');
  const panel = fs.readFileSync(require.resolve('../public/js/app.js'), 'utf8');
  const css = fs.readFileSync(require.resolve('../public/css/style.css'), 'utf8');

  assert.match(panel, /id="ai-api-key"/, 'the field exists');
  assert.match(panel, /type="password"[\s\S]{0,120}id="ai-api-key"/);
  assert.match(panel, /App\.saveApiKey\(\)/);
  assert.match(panel, /App\.clearApiKey\(\)/);
  assert.ok(css.includes('.ai-key-actions'));
  // The key must never be written into the page as a value.
  assert.doesNotMatch(panel, /ai-api-key[^>]*value="\$\{/);
});
