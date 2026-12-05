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
const { hasConsumableRunning, hasConsumableTime, rebuildAccountTime } = require('../src/services/timeLots');
const { creditMacAccount } = require('../src/services/timeCredit');

initializeDatabase();
const db = getDb();

const ROOT = path.join(__dirname, '..');
const source = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const MAC = 'AA:BB:CC:DD:EE:88';
const MAC_NO_COLON = 'AABBCCDDEE88';

db.prepare(
  "INSERT INTO routers (id, name, host, port, username, password, is_active) VALUES (1, 'Shop Router', '10.0.0.1', 8728, 'admin', 'x', 1)"
).run();

function reset() {
  db.exec('DELETE FROM hotspot_users; DELETE FROM vouchers; DELETE FROM device_sessions; DELETE FROM time_lots;');
}

/** A generated voucher: `rule` is what the operator picked in the modal. */
function addVoucher(minutes, rule, validityMinutes) {
  const code = `${rule === 'consumable' ? 'CONS' : 'PAUS'}-${crypto.randomBytes(2).toString('hex')}`;
  db.prepare(
    `INSERT INTO vouchers (router_id, code, username, profile, duration_minutes, price,
                           is_used, used_mac, used_hostname, voucher_rule, validity_minutes)
     VALUES (1, ?, ?, 'default', ?, 0, 0, '', '', ?, ?)`
  ).run(code, `u-${code}`, minutes, rule, validityMinutes || 0);
  return code;
}

async function withServer(run) {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/vouchers', require('../src/api/vouchers').default);
  app.use('/api/portal', require('../src/api/portal').default);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

const redeem = (base, code) => fetch(base + '/api/vouchers/redeem', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ mac: MAC, code, routerId: 1 }),
}).then(async r => ({ status: r.status, body: await r.json() }));

test('a consumable voucher lands as time that cannot be paused', async () => {
  reset();
  const code = addVoucher(30, 'consumable', 120); // validity is ignored for consumable

  await withServer(async (base) => {
    const res = await redeem(base, code);
    assert.equal(res.status, 200);
    assert.equal(res.body.rule, 'consumable', 'the portal is told which rule it redeemed');

    const lot = db.prepare(
      "SELECT rule, validity_seconds, expires_at FROM time_lots WHERE source = 'voucher' ORDER BY id DESC"
    ).get();
    assert.equal(lot.rule, 'consumable');
    assert.equal(Number(lot.validity_seconds), 0, 'consumable time never expires - it is burned');
    assert.equal(lot.expires_at, null);
    assert.equal(hasConsumableTime(db, 1, MAC_NO_COLON), true);

    const check = await fetch(
      base + `/api/portal/check-session?mac=${encodeURIComponent(MAC)}&routerId=1`
    ).then(r => r.json());
    assert.equal(check.canPause, false, 'the portal hides PAUSE');
    assert.equal(check.lots[0].rule, 'consumable');

    const pause = await fetch(base + '/api/portal/pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mac: MAC, routerId: 1 }),
    }).then(async r => ({ status: r.status, body: await r.json() }));
    assert.equal(pause.status, 400, 'the server refuses to freeze consumable time');
    assert.equal(pause.body.noPause, true);

    const acct = db.prepare('SELECT paused, expiry_at FROM hotspot_users WHERE username = ?').get(MAC_NO_COLON);
    assert.equal(Number(acct.paused), 0, 'the refused pause left the account running');
    assert.ok(acct.expiry_at, 'the clock keeps running');
  });
});

test('a pausable voucher carries the operator expiry and keeps PAUSE', async () => {
  reset();
  const code = addVoucher(60, 'pausable', 90); // 60 minutes that expire in 90 minutes

  await withServer(async (base) => {
    const res = await redeem(base, code);
    assert.equal(res.status, 200);
    assert.equal(res.body.rule, 'pausable');

    const lot = db.prepare(
      "SELECT rule, validity_seconds, seconds_left, expires_at FROM time_lots WHERE source = 'voucher' ORDER BY id DESC"
    ).get();
    assert.equal(lot.rule, 'pausable');
    assert.equal(Number(lot.validity_seconds), 90 * 60, 'the granted time expires after the window');
    assert.ok(Number(lot.seconds_left) >= 3598, 'the whole hour is on the lot');
    assert.ok(lot.expires_at, 'the running lot has a deadline');

    assert.equal(hasConsumableTime(db, 1, MAC_NO_COLON), false);

    const check = await fetch(
      base + `/api/portal/check-session?mac=${encodeURIComponent(MAC)}&routerId=1`
    ).then(r => r.json());
    assert.equal(check.canPause, true, 'pausable time may be frozen');
    assert.equal(check.lots[0].rule, 'pausable');
  });
});

test('once the consumable lot is spent the account can be paused again', () => {
  reset();
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  db.prepare(
    `INSERT INTO hotspot_users (router_id, username, password, profile, disabled) VALUES (1, ?, '', 'default', 0)`
  ).run(MAC_NO_COLON);
  db.prepare(
    `INSERT INTO time_lots (router_id, username, txn_id, source, rule, minutes, seconds_left, state, created_at, updated_at)
     VALUES (1, ?, 'VOUCHER-1', 'voucher', 'consumable', 30, 0, 'consumed', ?, ?)`
  ).run(MAC_NO_COLON, now, now);

  assert.equal(hasConsumableTime(db, 1, MAC_NO_COLON), false);
});

test('pausable time keeps PAUSE while a consumable voucher waits in the queue', async () => {
  reset();
  const code = addVoucher(30, 'consumable', 0);
  // 30 minutes of pausable coin time is what the customer is using right now.
  creditMacAccount(db, 1, MAC_NO_COLON, 30, 'radius', { txnId: 'TX-PAUSABLE', source: 'coin' });

  await withServer(async (base) => {
    const res = await redeem(base, code);
    assert.equal(res.status, 200, JSON.stringify(res.body));

    const lots = db.prepare('SELECT rule, state FROM time_lots ORDER BY id').all();
    assert.deepEqual(lots.map((l) => l.state), ['active', 'queued'], 'the voucher waits its turn');
    assert.deepEqual(lots.map((l) => l.rule), ['pausable', 'consumable']);
    assert.equal(hasConsumableTime(db, 1, MAC_NO_COLON), true, 'the account does hold consumable time');
    assert.equal(hasConsumableRunning(db, 1, MAC_NO_COLON), false, 'but the running purchase is pausable');

    const check = await fetch(
      base + `/api/portal/check-session?mac=${encodeURIComponent(MAC)}&routerId=1`
    ).then(r => r.json());
    assert.equal(check.canPause, true, 'PAUSE stays on the pausable purchase');
    assert.deepEqual(check.lots.map((l) => l.state), ['active', 'queued']);
    assert.deepEqual(check.lots.map((l) => l.rule), ['pausable', 'consumable']);

    const pause = await fetch(base + '/api/portal/pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mac: MAC, routerId: 1 }),
    }).then(async r => ({ status: r.status, body: await r.json() }));
    assert.equal(pause.status, 200, JSON.stringify(pause.body));

    const acct = db.prepare('SELECT paused FROM hotspot_users WHERE username = ?').get(MAC_NO_COLON);
    assert.equal(Number(acct.paused), 1, 'the running purchase was frozen');
    const frozen = db.prepare(
      'SELECT state, seconds_left FROM time_lots ORDER BY id'
    ).all();
    assert.deepEqual(frozen.map((l) => l.state), ['active', 'queued'], 'the queued voucher is untouched');
    assert.ok(Number(frozen[1].seconds_left) >= 1798, 'its own time is still waiting');
  });
});

test('a coin bought under a running consumable voucher cannot bring PAUSE back', async () => {
  reset();
  const code = addVoucher(30, 'consumable', 0);

  await withServer(async (base) => {
    const res = await redeem(base, code);
    assert.equal(res.status, 200, JSON.stringify(res.body));

    // The customer hopes a coin makes PAUSE appear again. It cannot: the
    // purchase they are running is consumable until every second is spent.
    creditMacAccount(db, 1, MAC_NO_COLON, 20, 'radius', { txnId: 'TX-COIN', source: 'coin' });

    const check = await fetch(
      base + `/api/portal/check-session?mac=${encodeURIComponent(MAC)}&routerId=1`
    ).then(r => r.json());
    assert.equal(check.canPause, false, 'the voucher rule is insisted');
    assert.deepEqual(check.lots.map((l) => l.state), ['active', 'queued'], 'the coin waits its turn');
    assert.deepEqual(check.lots.map((l) => l.rule), ['consumable', 'pausable']);

    const pause = await fetch(base + '/api/portal/pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mac: MAC, routerId: 1 }),
    }).then(async r => ({ status: r.status, body: await r.json() }));
    assert.equal(pause.status, 400);
    assert.equal(pause.body.noPause, true);
    const acct = db.prepare('SELECT paused FROM hotspot_users WHERE username = ?').get(MAC_NO_COLON);
    assert.equal(Number(acct.paused), 0, 'the refused pause left the voucher running');

    // Spent to the last second: the coin purchase starts and brings its own rule.
    db.prepare("UPDATE time_lots SET state = 'consumed', seconds_left = 0 WHERE rule = 'consumable'").run();
    rebuildAccountTime(db, 1, MAC_NO_COLON);

    const after = await fetch(
      base + `/api/portal/check-session?mac=${encodeURIComponent(MAC)}&routerId=1`
    ).then(r => r.json());
    assert.equal(after.canPause, true, 'the queued purchase now owns the clock and may be paused');
    assert.deepEqual(after.lots.map((l) => l.state), ['active']);
    assert.equal(after.lots[0].rule, 'pausable');
  });
});

test('the generate modal picks a rule and an expiry window', () => {
  const app = source('public/js/app.js');
  assert.match(app, /name="voucherRule"/, 'the operator picks pausable or consumable');
  assert.match(app, /value="pausable"/);
  assert.match(app, /value="consumable"/);
  assert.match(app, /id="voucher-validity-group"/, 'the pausable expiry window is in the form');
  assert.match(app, /name="validityDays"/);
  assert.match(app, /name="validityHours"/);
  assert.match(app, /toggleVoucherValidity/, 'consumable hides the window');
  assert.match(app, /voucherRule,\s*\n\s*validityMinutes,/, 'both are sent to the API');

  assert.match(app, /<th>Rule<\/th>/, 'the list shows the rule');
  assert.match(app, /voucher-consumable/, 'consumable rows are badged');
  assert.match(app, /voucher-pausable/);
  assert.match(app, /no pause/);
});

test('the generate API stores the rule and the redeem applies it to the lot', () => {
  const api = source('src/api/vouchers.ts');
  assert.match(api, /voucherRule, validityMinutes/, 'generate reads both fields');
  assert.match(api, /voucher_rule, validity_minutes/, 'generate stores them on the voucher');
  assert.match(api, /voucher_rule \|\| 'pausable'/, 'redeem reads the rule');
  assert.match(api, /rule: voucherRule/, 'the rule reaches the ledger');
  assert.match(api, /validitySeconds: validitySec > 0 \? validitySec : undefined/);
  assert.match(api, /rule: voucherRule,\s*\n\s*username: accountUsername/, 'redeem reports the rule');

  const credit = source('src/services/timeCredit.ts');
  assert.match(credit, /meta\?\.rule === 'consumable' \? 'consumable' : 'pausable'/);
  assert.match(credit, /rule === 'consumable'\s*\n\s*\? 0/, 'consumable time has no deadline');

  const lots = source('src/services/timeLots.ts');
  assert.match(lots, /export function hasConsumableTime/);
  assert.match(lots, /export function hasConsumableRunning/, 'the running purchase owns the rule');
  assert.match(lots, /COALESCE\(rule, 'pausable'\) = 'consumable'/, 'old lots stay pausable');
});

test('consumable time is protected in the portal and by the offline sweep', () => {
  const portal = source('public/assets/js/portal.js');
  assert.match(portal, /var canPauseSession = true;/);
  assert.match(portal, /data\.canPause === false/, 'check-session decides');
  assert.match(portal, /if \(!canPauseSession\) \{\s*\n\s*btn\.style\.display = 'none';/, 'PAUSE is hidden');
  assert.match(portal, /no pause/, 'the lot row explains why');

  const api = source('src/api/portal.ts');
  assert.match(api, /hasConsumableRunning\(db, routerId, username\)/, '/pause refuses only the running consumable time');
  assert.match(api, /canPause: canPauseFor\(effectiveUsername\)/, 'check-session reports canPause');
  assert.match(api, /return !hasConsumableRunning\(db, routerId, name\)/, 'a queued consumable lot does not hide PAUSE');

  const sessions = source('src/services/deviceSessions.ts');
  const autoPause = sessions.slice(
    sessions.indexOf('function autoPauseOfflineSession'),
    sessions.indexOf('function stillLiveElsewhere')
  );
  assert.match(autoPause, /hasConsumableRunning\(db, session\.router_id, acct\.username\)/, 'going offline does not freeze a running consumable purchase');
  assert.match(autoPause, /remaining = liveSeconds\(db, session\.router_id, acct\.username\)/, 'the frozen balance is everything still owned');
});
