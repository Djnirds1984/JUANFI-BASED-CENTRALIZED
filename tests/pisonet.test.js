const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Pisonet holds a paying customer's desktop hostage when the meter runs out, so it
// is tested against an in-memory database and a scripted RouterOS. No packet leaves
// the machine and nobody's PC gets locked by a test run.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
delete process.env.SMTP_HOST;
delete process.env.SMTP_USER;
delete process.env.SMTP_PASS;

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
  console.log('pisonet tests: using in-memory node:sqlite fallback');
}

const { initializeDatabase, getDb } = require('../src/database');
initializeDatabase();
const db = getDb();

const { mikroTikService: mt } = require('../src/services/mikrotik');
const cafe = require('../src/services/cafe');

db.prepare("INSERT INTO routers (name, host, username, password, is_active) VALUES ('CAFE-HEX', '10.8.8.1', 'admin', 'x', 1)").run();
const ROUTER = db.prepare('SELECT id FROM routers ORDER BY id LIMIT 1').get().id;

// ---- scripted router ---------------------------------------------------------
// /ip/hotspot/ip-binding behaves like the menu: a set on an existing .id mutates
// that row, an add appends one, and nothing on the router is ever keyed by comment.
let bindings = [];
let nextBinding = 1;
let routerUp = true;
const arpTable = [];
const leaseTable = [];

mt.isConnected = () => routerUp;
// RouterOS only takes these words for /ip/hotspot/ip-binding type. A mock that
// accepted anything would happily store 'bypass' and the shop would find every PC
// still hitting a login page, so the menu is enforced here.
const BINDING_TYPES = ['bypassed', 'not-bypassed', 'mac-coa'];
const checkType = (data) => {
  if (data && data.type !== undefined && !BINDING_TYPES.includes(data.type)) {
    throw new Error(`400 Bad Request - no such value for type (allowed: ${BINDING_TYPES.join(', ')})`);
  }
};
mt.getIpBindings = async () => bindings.map((b) => ({ ...b }));
mt.createIpBinding = async (_routerId, data) => {
  checkType(data);
  const entry = { '.id': `*${nextBinding++}`, ...data };
  bindings.push(entry);
  return { ret: entry['.id'] };
};
mt.updateIpBinding = async (_routerId, id, data) => {
  checkType(data);
  const entry = bindings.find((b) => b['.id'] === id);
  if (!entry) throw new Error(`400 Bad Request - no such entry ${id}`);
  Object.assign(entry, data);
  return [];
};
mt.deleteIpBinding = async (_routerId, id) => {
  const before = bindings.length;
  bindings = bindings.filter((b) => b['.id'] !== id);
  if (bindings.length === before) throw new Error(`400 Bad Request - no such entry ${id}`);
  return {};
};
mt.getArpEntries = async () => arpTable.map((e) => ({ ...e }));
mt.getDhcpLeases = async () => leaseTable.map((e) => ({ ...e }));

const bindingFor = (machine) => bindings.filter((b) => b.comment === `JuanFi pisonet ${machine.id}`);
const events = (machineId, event) =>
  db.prepare('SELECT * FROM cafe_sessions WHERE machine_id = ? AND event = ? ORDER BY id').all(machineId, event);
const seconds = (value) => Math.round(value / 1000);
const utcMs = (sql) => new Date(`${String(sql).replace(' ', 'T')}Z`).getTime();

// ------------------------------------------------------------------ settings

test('a fresh router has a rate list and no keyboard unlock until one is set', () => {
  const settings = cafe.getCafeSettings(ROUTER);
  assert.equal(settings.router_id, ROUTER);
  assert.equal(settings.currency, 'PHP');
  assert.equal(settings.pause_on_admin, 1);
  assert.equal(settings.admin_password_hash, '');
  assert.equal(cafe.hasAdminPassword(ROUTER), false);

  const rates = cafe.parseRateList(settings.rate_list);
  assert.equal(rates.length, 4);
  assert.deepEqual(rates[0], { label: '15 Minutes', minutes: 15, amount: 10 });
  // A line the cashier could not price is not a rate at all.
  assert.deepEqual(cafe.parseRateList('WEEK#0#500|broken|2 Hours#120#35').map((r) => r.minutes), [120]);
});

test('saving settings never overwrites the admin password', async () => {
  await cafe.setAdminPassword(ROUTER, 'cafe-0519');
  const saved = cafe.saveCafeSettings(ROUTER, { currency: 'Php', default_minutes: '9000', rate_list: '1 Hour#60#20' });
  assert.equal(saved.currency, 'Php');
  assert.equal(saved.default_minutes, 24 * 60, 'a stray huge number is clamped, not trusted');
  assert.equal(saved.rate_list, '1 Hour#60#20');
  assert.equal(cafe.hasAdminPassword(ROUTER), true, 'the hash survives an unrelated edit');
  assert.equal(await cafe.verifyAdminPassword(ROUTER, 'cafe-0519'), true);
  assert.equal(await cafe.verifyAdminPassword(ROUTER, 'cafe-0520'), false);
});

test('setting an admin password on a router nobody has opened the page for keeps the starter rates', async () => {
  db.prepare("INSERT INTO routers (name, host, username, password, is_active) VALUES ('CAFE-HEX-2', '10.8.8.2', 'admin', 'x', 1)").run();
  const other = db.prepare("SELECT id FROM routers WHERE name = 'CAFE-HEX-2'").get().id;
  // The owner does the obvious first thing: types a password. The row this creates
  // must carry the same starter values a plain read would have shown.
  await cafe.setAdminPassword(other, 'first-password');
  const settings = cafe.getCafeSettings(other);
  assert.equal(cafe.parseRateList(settings.rate_list).length, 4, 'the price buttons are still there');
  assert.equal(settings.currency, 'PHP');
  assert.equal(settings.pause_on_admin, 1, 'time still freezes during an admin session');
  assert.equal(cafe.hasAdminPassword(other), true);
  assert.equal(await cafe.verifyAdminPassword(other, 'first-password'), true);
  // And clearing it again must not invent a row with nothing in it.
  await cafe.setAdminPassword(other, '');
  assert.equal(cafe.hasAdminPassword(other), false);
  assert.equal(cafe.parseRateList(cafe.getCafeSettings(other).rate_list).length, 4);
});

// ------------------------------------------------------------------ adopting

test('a desktop is adopted with a bypass binding so it never sees a login page', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-01', macAddress: 'aa:bb:cc:dd:ee:01', hostname: 'DESKTOP-01', ipAddress: '10.8.8.11' });
  assert.equal(machine.mode, 'client');
  assert.equal(machine.running, 0, 'adopting a PC is not a sale - nobody paid yet');
  assert.equal(cafe.remainingSeconds(machine), 0);
  assert.equal(machine.token.length, 40);
  assert.match(machine.mac_address, /^AA:BB:CC:DD:EE:01$/, 'the MAC is stored the way RouterOS writes it');

  const owned = bindingFor(machine);
  assert.equal(owned.length, 1);
  assert.equal(owned[0].type, 'bypassed');
  assert.equal(owned[0]['mac-address'], 'AA:BB:CC:DD:EE:01');
  assert.equal(owned[0].server, 'all');
  assert.equal(events(machine.id, 'added').length, 1);
});

test('a second desktop cannot take a MAC that is already in use', async () => {
  await assert.rejects(
    () => cafe.addCafeMachine(ROUTER, { name: 'PC-02', macAddress: 'AABBCCDDEE01' }),
    (err) => err.status === 409 && /already using that MAC/.test(err.message)
  );
  // Re-adopting under another spelling of the same address is the same mistake.
  await assert.rejects(() => cafe.addCafeMachine(ROUTER, { name: 'PC-02b', macAddress: 'aa-bb-cc-dd-ee-01' }), (err) => err.status === 409);
});

test('a machine added while the router is offline is still registered and gets re-pushed later', async () => {
  routerUp = false;
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-OFF', macAddress: 'AA:BB:CC:DD:EE:FF' });
  assert.equal(bindingFor(machine).length, 0, 'nothing was written to a router that is not answering');
  routerUp = true;

  const report = await cafe.reconcileBindings(ROUTER);
  assert.ok(report.fixed >= 1, 'the sweep pushes the missing bypass');
  assert.equal(bindingFor(machine)[0].type, 'bypassed');
});

test('a PC that beaconed without a MAC gets its address from the router', async () => {
  const beacon = cafe.noteAgentHello({ hostname: 'DESKTOP-LOST', ip: '10.8.8.55', mac: '', version: '1.0.0' });
  assert.equal(beacon.known, false);
  const candidate = cafe.listCandidates(60).find((c) => c.hostname === 'DESKTOP-LOST');
  assert.ok(candidate, 'the Add dialog can see it as installed-but-not-added');

  arpTable.push({ address: '10.8.8.55', 'mac-address': 'AA:BB:CC:DD:EE:55' });
  assert.equal(await cafe.resolveMac(ROUTER, '10.8.8.55'), 'AABBCCDDEE55');
  // No ARP entry (a box that has been quiet) still answers from the lease table.
  leaseTable.push({ address: '10.8.8.99', 'mac-address': '11:22:33:44:55:66' });
  assert.equal(await cafe.resolveMac(ROUTER, '10.8.8.99'), '112233445566');
  assert.equal(await cafe.resolveMac(ROUTER, '10.8.8.123'), '', 'an address the router does not know stays unknown');
});

test('an installed agent picks its own token up once the shop adds it', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-CLAIM', macAddress: 'AA:BB:CC:DD:EE:11', hostname: 'DESKTOP-CLAIM' });
  // Before the add, the beacon could not claim anything; after it, the MAC matches.
  assert.equal(cafe.claimAgentMachine({ mac: 'AA:BB:CC:DD:EE:11' }), machine.token);
  assert.equal(cafe.claimAgentMachine({ mac: 'AA:BB:CC:DD:EE:99' }), null, 'an unknown PC gets nothing');

  // The laptop that answered with a ZeroTier card: the router recorded its Wi-Fi
  // address, so the name on file is what proves it is the PC the shop just added.
  const laptop = await cafe.addCafeMachine(ROUTER, { name: 'PC-LAPTOP', macAddress: '4C:34:88:A4:31:ED', hostname: 'DESKTOP-BU8FIV2' });
  assert.equal(
    cafe.claimAgentMachine({ hostname: 'desktop-bu8fiv2', mac: '02:50:DE:05:65:EC' }),
    laptop.token,
    'a made-up adapter address must not cost the PC the time it was sold'
  );
  // And the beacon knows it, so a registered laptop stops reappearing in the Add
  // dialog as if the shop had never added it.
  const seen = cafe.noteAgentHello({ hostname: 'DESKTOP-BU8FIV2', ip: '10.0.0.2', mac: '02:50:DE:05:65:EC', version: '1.2.7' });
  assert.equal(seen.known, true);
  assert.equal(seen.machineId, laptop.id);

  // A token already in use is never handed to a second machine: once this one has
  // phoned home it is no longer claimable.
  cafe.agentHeartbeat(machine.token, { bootId: 'boot-1' });
  assert.equal(cafe.claimAgentMachine({ mac: 'AA:BB:CC:DD:EE:11' }), null);
  assert.equal(cafe.claimAgentMachine({ hostname: 'DESKTOP-STRANGER', mac: 'AA:BB:CC:DD:EE:99' }), null, 'a PC the panel never recorded gets nothing');

  // Reinstalling wipes config.ini. Once the PC has gone quiet its own token comes
  // back instead of the machine waiting on the lock screen for ever.
  db.prepare("UPDATE cafe_machines SET last_seen = datetime('now', '-10 minutes') WHERE id = ?").run(machine.id);
  assert.equal(cafe.claimAgentMachine({ mac: 'AA:BB:CC:DD:EE:11' }), machine.token, 'a quiet PC reclaims its own token');
});

// -------------------------------------------------------------------- money

test('selling minutes extends what is already bought instead of restarting it', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-SELL', macAddress: 'AA:BB:CC:DD:EE:02' });
  assert.equal(cafe.machineState(machine, cafe.getCafeSettings(ROUTER)).locked, true, 'no time yet, so the desktop is locked');

  const started = await cafe.startCafeSession(ROUTER, machine.id, 60, 20, 'cashier1');
  const state = cafe.machineState(started, cafe.getCafeSettings(ROUTER));
  assert.equal(state.locked, false);
  assert.ok(Math.abs(state.secondsLeft - 3600) <= 2, `about an hour, got ${state.secondsLeft}`);
  assert.equal(events(machine.id, 'started').length, 1);

  const topped = await cafe.startCafeSession(ROUTER, machine.id, 30, 10, 'cashier1');
  assert.ok(Math.abs(cafe.remainingSeconds(topped) - 5400) <= 2, 'the 60 minutes already paid for are kept');
  assert.equal(events(machine.id, 'extended').length, 1);
  assert.equal(events(machine.id, 'started').length, 1, 'a top-up is not a new sale of the same clock');

  await assert.rejects(() => cafe.startCafeSession(ROUTER, machine.id, 0), (err) => err.status === 400);
  await assert.rejects(() => cafe.startCafeSession(ROUTER, machine.id, 100000), (err) => err.status === 400);
});

test('a locked machine costs nothing: the meter stops at the freeze instant', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-PAUSE', macAddress: 'AA:BB:CC:DD:EE:03' });
  const running = await cafe.startCafeSession(ROUTER, machine.id, 120, 35, 'cashier');
  const tenMinutes = Date.now() + 10 * 60000;

  // Ten minutes of play, then the cashier locks it.
  const spent = { ...running, expires_at: running.expires_at, running: 1 };
  assert.ok(cafe.remainingSeconds(spent, tenMinutes) < 7200, 'a live meter does drain');

  const paused = cafe.pauseCafeMachine(ROUTER, machine.id, 'client', 'cashier', 'paused');
  const held = cafe.remainingSeconds(paused, tenMinutes);
  assert.equal(cafe.remainingSeconds(paused, tenMinutes + 3600000), held, 'an hour later it still reads the same');
  assert.equal(cafe.machineState(paused, cafe.getCafeSettings(ROUTER)).locked, true);
  assert.equal(cafe.machineState(paused, cafe.getCafeSettings(ROUTER)).lockAt, null, 'nothing to count down to');

  // Resuming buys from where it stopped.
  const resumed = await cafe.startCafeSession(ROUTER, machine.id, 15, 5, 'cashier');
  assert.ok(Math.abs(cafe.remainingSeconds(resumed) - (held + 900)) <= 3, 'banked time plus the new 15 minutes');
});

test('the money ledger only counts sales and knows who did them', () => {
  const summary = cafe.cafeSummary(ROUTER, 1);
  const sold = db.prepare("SELECT * FROM cafe_sessions WHERE event IN ('started','extended')").all();
  assert.ok(sold.length >= 3, 'the earlier tests made real sales');
  assert.equal(summary.sales, sold.length, 'only money events are a sale');
  assert.equal(summary.minutes, sold.reduce((n, r) => n + r.minutes, 0));
  assert.equal(summary.amount, sold.reduce((n, r) => n + r.amount, 0));
  // Locking, unlocking, expiry and adoption all belong on the same ledger, but
  // none of them are money.
  const chores = db.prepare("SELECT COUNT(*) AS c FROM cafe_sessions WHERE event NOT IN ('started','extended')").get();
  assert.ok(chores.c > 0);
  const sale = summary.recent.find((row) => row.event === 'extended');
  assert.equal(sale.operator, 'cashier1');
});

test('resetting wipes paid time and releasing hands a serviced PC back paused', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-RESET', macAddress: 'AA:BB:CC:DD:EE:04' });
  await cafe.startCafeSession(ROUTER, machine.id, 60, 20, 'cashier');
  const cleared = cafe.resetCafeMachine(ROUTER, machine.id, 'owner');
  assert.equal(cleared.expires_at, null);
  assert.equal(cleared.running, 0);
  assert.equal(cafe.remainingSeconds(cleared), 0);
  assert.equal(cafe.machineState(cleared, cafe.getCafeSettings(ROUTER)).locked, true);

  cafe.pauseCafeMachine(ROUTER, machine.id, 'admin', 'owner', 'unlocked');
  const released = await cafe.releaseCafeMachine(ROUTER, machine.id, 'owner');
  assert.equal(released.mode, 'client');
  assert.equal(released.running, 0, 'the next customer has not paid yet');

  // Releasing a machine nobody unlocked is a no-op, not a surprise lock.
  const untouched = await cafe.releaseCafeMachine(ROUTER, machine.id, 'owner');
  assert.equal(untouched.mode, 'client');
});

test('a PC handed back after service keeps the time it was sold', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-SERVICED', macAddress: 'AA:BB:CC:DD:EE:71' });
  await cafe.startCafeSession(ROUTER, machine.id, 120, 35, 'cashier');
  cafe.pauseCafeMachine(ROUTER, machine.id, 'admin', 'owner', 'unlocked');

  const back = await cafe.releaseCafeMachine(ROUTER, machine.id, 'owner');
  assert.equal(back.mode, 'client');
  assert.equal(back.running, 1, 'the clock the customer paid for is still theirs');
  const state = cafe.machineState(back, cafe.getCafeSettings(ROUTER));
  assert.equal(state.locked, false, 'two paid hours must not come back as a lock screen');
  assert.ok(state.secondsLeft >= 119 * 60, `about two hours left, got ${state.secondsLeft}`);
});

// The dead end this comes from: the shop added two hours, the meter was stopped,
// the lock screen showed the time and said "ask the counter to press Start", and
// Start only sold more minutes. Time paid for and no way to spend it.
test('time the shop already sold can be started without buying more', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-BANKED', macAddress: 'AA:BB:CC:DD:EE:72' });
  await cafe.startCafeSession(ROUTER, machine.id, 120, 35, 'cashier');
  cafe.pauseCafeMachine(ROUTER, machine.id, 'client', 'cashier', 'paused');

  const held = cafe.getCafeMachine(ROUTER, machine.id);
  assert.equal(held.running, 0, 'the meter is stopped');
  const before = cafe.machineState(held, cafe.getCafeSettings(ROUTER));
  assert.ok(before.secondsLeft >= 119 * 60, 'but the paid time is still there');
  assert.equal(before.locked, true, 'which is why the PC sat on the lock screen');

  const started = cafe.useBankedCafeTime(ROUTER, machine.id, 'agent');
  assert.equal(started.running, 1, 'the banked time is now being spent');
  const after = cafe.machineState(started, cafe.getCafeSettings(ROUTER));
  assert.equal(after.locked, false, 'and the desktop is usable');
  assert.ok(after.secondsLeft >= 119 * 60, `nothing was lost on the way, got ${after.secondsLeft}`);
  assert.ok(events(machine.id, 'started').some((e) => e.detail === 'held time started'),
    'the ledger says which start this was - the bank, not a sale');

  // A PC may only start its own machine, and only when there is something to spend.
  const own = cafe.useBankedCafeTimeByToken(machine.token);
  assert.equal(own.id, machine.id, 'the token names one machine and one only');
  cafe.resetCafeMachine(ROUTER, machine.id, 'owner');
  assert.throws(() => cafe.useBankedCafeTimeByToken(machine.token), /No paid time/, 'an empty bank starts nothing');
});

// ---------------------------------------------------------------- the coin slot

test('a coin buys time from the price list and hands the desktop over', async () => {
  // The starter list, stated here so this test does not depend on what an earlier
  // one typed into the settings row.
  cafe.saveCafeSettings(ROUTER, {
    rate_list: '15 Minutes#15#10|30 Minutes#30#15|1 Hour#60#20|2 Hours#120#35',
    coin_value: 1,
    coin_minutes: 0,
  });
  assert.equal(cafe.coinMinutesPerPeso(cafe.getCafeSettings(ROUTER)), 1.5, 'fifteen minutes for ten pesos');

  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-COIN', macAddress: 'AA:BB:CC:DD:EE:C1' });
  const paid = cafe.addCafeCoins(machine.token, { seq: 1, count: 1 });
  assert.equal(paid.ok, true);
  assert.equal(paid.duplicate, false);
  assert.equal(paid.pesos, 1);
  assert.equal(paid.minutes, 2);
  assert.ok(paid.secondsLeft > 0 && paid.secondsLeft <= 120, `the meter is running, got ${paid.secondsLeft}`);
  assert.equal(paid.state.locked, false);
  assert.equal(paid.state.mode, 'client');

  const row = db.prepare('SELECT * FROM cafe_machines WHERE id = ?').get(machine.id);
  assert.equal(row.running, 1, 'a coin starts the customer clock');
  const sale = events(machine.id, 'coin');
  assert.equal(sale.length, 1);
  assert.equal(sale[0].amount, 1);
  assert.equal(sale[0].operator, 'coin slot', 'the ledger knows a coin is not a cashier');

  // The same pulse delivered twice - a retry after a dropped reply - must not buy
  // the same coin twice.
  const repeat = cafe.addCafeCoins(machine.token, { seq: 1, count: 1 });
  assert.equal(repeat.duplicate, true);
  assert.equal(repeat.minutes, 0);
  assert.equal(events(machine.id, 'coin').length, 1, 'one pulse, one row');

  // Ten pesos at once is the fifteen-minute line, not ten separate roundings.
  const roll = cafe.addCafeCoins(machine.token, { seq: 2, count: 10 });
  assert.equal(roll.pesos, 10);
  assert.equal(roll.minutes, 15);

  assert.throws(() => cafe.addCafeCoins('not-a-token', { seq: 3 }), (err) => err.status === 404, 'an unknown PC cannot buy time');
});

test('a coin dropped during an admin session banks time instead of ending it', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-COIN-ADMIN', macAddress: 'AA:BB:CC:DD:EE:C2' });
  await cafe.startCafeSession(ROUTER, machine.id, 30, 10, 'cashier');
  cafe.pauseCafeMachine(ROUTER, machine.id, 'admin', 'owner', 'unlocked');
  const before = cafe.remainingSeconds(db.prepare('SELECT * FROM cafe_machines WHERE id = ?').get(machine.id));

  const paid = cafe.addCafeCoins(machine.token, { seq: 1, count: 5 });
  assert.equal(paid.minutes, 8, 'five pesos at 1.5 minutes each rounds up to eight');
  assert.equal(paid.state.mode, 'admin', 'the owner still has the PC');
  assert.equal(paid.state.locked, false, 'and a coin is not a way out of the lock screen either');

  const row = db.prepare('SELECT * FROM cafe_machines WHERE id = ?').get(machine.id);
  assert.equal(row.running, 0, 'the meter stays stopped while the owner works');
  const after = cafe.remainingSeconds(row);
  assert.ok(Math.abs(after - (before + 8 * 60)) <= 2, `banked ${before}s should grow by eight minutes, got ${after}`);
  await cafe.releaseCafeMachine(ROUTER, machine.id, 'owner');
});

test('the coin rate is saved with the rest of the shop settings', () => {
  const saved = cafe.saveCafeSettings(ROUTER, { coin_value: '5', coin_minutes: '3' });
  assert.equal(saved.coin_value, 5);
  assert.equal(saved.coin_minutes, 3);
  assert.equal(cafe.coinMinutesPerPeso(saved), 3, 'a set rate wins over the price list');

  const wild = cafe.saveCafeSettings(ROUTER, { coin_value: 0, coin_minutes: 99999 });
  assert.equal(wild.coin_value, 5, 'zero is not a price');
  assert.equal(wild.coin_minutes, 1440, 'a day per coin is the ceiling');

  cafe.saveCafeSettings(ROUTER, { coin_value: 1, coin_minutes: 0 });
});

// ------------------------------------------------------------ the admin story

// Captured by the unlock test and reused by the reboot and handback tests, since
// the exact instant the meter was frozen is the only honest baseline.
let adminBanked = 0;

test('the keyboard unlock is answered by the panel, not by anything on the PC', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-ADMIN', macAddress: 'AA:BB:CC:DD:EE:05' });
  await cafe.startCafeSession(ROUTER, machine.id, 90, 30, 'cashier');
  // The agent reports its boot id before anybody hands it over, which is what
  // lets the panel tell "the shop owner unlocked this" from "this PC was restarted".
  cafe.agentHeartbeat(machine.token, { bootId: 'boot-aaaa', ip: '10.8.8.50' });
  // Read the clock at the moment of the handover: a loaded test run can burn a
  // couple of seconds between the sale and the unlock, and that time is spent.
  adminBanked = cafe.remainingSeconds(db.prepare('SELECT * FROM cafe_machines WHERE id = ?').get(machine.id));
  assert.ok(Math.abs(adminBanked - 5400) <= 5);

  const denied = await cafe.agentUnlock(machine.token, 'guessing');
  assert.equal(denied.ok, false);
  assert.match(denied.error, /Wrong admin password/);
  assert.equal(events(machine.id, 'unlock-denied').length, 1, 'a shop owner can see somebody fished at it');
  assert.equal(db.prepare('SELECT mode FROM cafe_machines WHERE id = ?').get(machine.id).mode, 'client');

  const granted = await cafe.agentUnlock(machine.token, 'cafe-0519');
  assert.equal(granted.ok, true);
  assert.equal(granted.state.mode, 'admin');
  assert.equal(granted.state.locked, false, 'the desktop is usable while the owner works');
  assert.equal(granted.state.lockAt, null, 'no countdown to the lock screen');
  assert.ok(Math.abs(granted.state.secondsLeft - adminBanked) <= 2, 'the customer keeps the time they had');

  // Twenty minutes of patching later, none of it is charged to the customer.
  const row = db.prepare('SELECT * FROM cafe_machines WHERE id = ?').get(machine.id);
  assert.ok(Math.abs(cafe.remainingSeconds(row, Date.now() + 20 * 60000) - adminBanked) <= 2, `the meter froze, got ${cafe.remainingSeconds(row, Date.now() + 1200000)}`);
  assert.equal(events(machine.id, 'unlocked')[0].operator, 'agent');
});

test('a reboot drops the admin session and brings the lock straight back', async () => {
  const machine = db.prepare("SELECT * FROM cafe_machines WHERE name = 'PC-ADMIN'").get();
  // Same boot id as the one on file: Windows did not go through startup, so the
  // shop owner keeps the desktop.
  const steady = cafe.agentHeartbeat(machine.token, { bootId: 'boot-aaaa' });
  assert.equal(steady.mode, 'admin');
  assert.equal(steady.locked, false);
  assert.equal(events(machine.id, 'rebooted').length, 0);

  const beat = cafe.agentHeartbeat(machine.token, { bootId: 'boot-cccc' });
  assert.equal(beat.mode, 'client');
  assert.equal(beat.locked, true, 'Windows went through startup, so the customer screen is back');
  assert.ok(Math.abs(beat.secondsLeft - adminBanked) <= 3, 'and the banked time is still on the clock');
  assert.equal(beat.lockAt, null, 'nothing to count down to - it is locked this instant');
  assert.equal(events(machine.id, 'rebooted').length, 1);
  assert.equal(events(machine.id, 'rebooted')[0].detail, 'admin unlock dropped');

  // The new boot id is what is remembered from here on.
  cafe.agentHeartbeat(machine.token, { bootId: 'boot-cccc' });
  assert.equal(events(machine.id, 'rebooted').length, 1);
});

test('handing the machine back from its own settings window locks it and keeps the time', async () => {
  const machine = db.prepare("SELECT * FROM cafe_machines WHERE name = 'PC-ADMIN'").get();
  await cafe.agentUnlock(machine.token, 'cafe-0519');
  const handed = cafe.agentRelock(machine.token);
  assert.equal(handed.ok, true);
  assert.equal(handed.state.mode, 'client');
  assert.equal(handed.state.locked, true);
  assert.ok(Math.abs(handed.state.secondsLeft - adminBanked) <= 3);
  assert.equal(events(machine.id, 'released').length, 1);

  // An agent with a token the panel does not know gets an error, never a free pass.
  const ghost = cafe.agentRelock('deadbeef'.repeat(5));
  assert.equal(ghost.ok, false);
  assert.match(ghost.error, /not registered/);
});

test('without an admin password the keyboard cannot be used to get in', async () => {
  const machine = db.prepare("SELECT * FROM cafe_machines WHERE name = 'PC-SELL'").get();
  await cafe.startCafeSession(ROUTER, machine.id, 30, 10, 'cashier');
  const before = machine.mode;
  await cafe.setAdminPassword(ROUTER, '');
  const blocked = await cafe.agentUnlock(machine.token, 'anything');
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /No admin password/);
  assert.equal(db.prepare('SELECT mode FROM cafe_machines WHERE id = ?').get(machine.id).mode, before);
  await cafe.setAdminPassword(ROUTER, 'cafe-0519');
});

// ------------------------------------------------------------------- heartbeat

test('the heartbeat hands over an absolute instant so the panel may disappear', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-BEAT', macAddress: 'AA:BB:CC:DD:EE:06' });
  await cafe.startCafeSession(ROUTER, machine.id, 15, 5, 'cashier');

  const beat = cafe.agentHeartbeat(machine.token, { bootId: 'boot-1', ip: '10.8.8.60', version: '1.0.0', hostname: 'DESKTOP-BEAT' });
  assert.equal(beat.machineId, machine.id);
  assert.equal(beat.paused, false);
  assert.equal(beat.locked, false);
  assert.ok(Math.abs(beat.secondsLeft - 900) <= 2);
  assert.ok(Math.abs(utcMs(beat.lockAt) - (Date.now() + 900000)) <= 3000, 'lockAt is the deadline, not a number to count');

  const stored = db.prepare('SELECT * FROM cafe_machines WHERE id = ?').get(machine.id);
  assert.equal(stored.ip_address, '10.8.8.60');
  assert.equal(stored.hostname, 'DESKTOP-BEAT');
  assert.equal(stored.agent_version, '1.0.0');
  assert.equal(cafe.listCafeMachines(ROUTER).find((m) => m.id === machine.id).online, true);

  // Unknown token: the agent has to be told its PC is not in the shop yet.
  assert.equal(cafe.agentHeartbeat('ffffffff'.repeat(5), { bootId: 'x' }), null);
});

test('a loopback heartbeat does not overwrite the address the shop typed in', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-LOCALIP', macAddress: 'AA:BB:CC:DD:EE:0B', ipAddress: '10.8.8.11' });
  // The panel was poked from its own box (a local test, or a proxy without
  // X-Forwarded-For). 127.0.0.1 is not where the desktop lives.
  cafe.agentHeartbeat(machine.token, { bootId: 'boot-a', ip: '127.0.0.1' });
  assert.equal(db.prepare('SELECT ip_address FROM cafe_machines WHERE id = ?').get(machine.id).ip_address, '10.8.8.11');
  // An address the agent reports from its own NIC does move it.
  cafe.agentHeartbeat(machine.token, { bootId: 'boot-a', ip: '10.8.8.77' });
  assert.equal(db.prepare('SELECT ip_address FROM cafe_machines WHERE id = ?').get(machine.id).ip_address, '10.8.8.77');
  // Same story for a beacon: it must not be filed as a desktop sitting on the router.
  cafe.noteAgentHello({ hostname: 'DESKTOP-LOCAL', ip: '127.0.0.1', mac: '' });
  assert.equal(cafe.listCandidates(60).find((c) => c.hostname === 'DESKTOP-LOCAL').ip_address, '');
});

test('a machine that runs out reports it once', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-EXPIRE', macAddress: 'AA:BB:CC:DD:EE:07' });
  await cafe.startCafeSession(ROUTER, machine.id, 60, 20, 'cashier');
  db.prepare("UPDATE cafe_machines SET expires_at = datetime('now','-1 minute') WHERE id = ?").run(machine.id);

  const beat = cafe.agentHeartbeat(machine.token, { bootId: 'boot-2' });
  assert.equal(beat.locked, true);
  assert.equal(beat.secondsLeft, 0);
  // The agent is still handed the deadline it blew past, so it locks at once
  // instead of waiting for an instruction that will never change.
  assert.ok(utcMs(beat.lockAt) <= Date.now(), 'lockAt is already in the past');

  cafe.agentHeartbeat(machine.token, { bootId: 'boot-2' });
  cafe.agentHeartbeat(machine.token, { bootId: 'boot-2' });
  assert.equal(events(machine.id, 'expired').length, 1, 'the expiry is written once, not on every poll');
  assert.equal(db.prepare('SELECT running FROM cafe_machines WHERE id = ?').get(machine.id).running, 0);
});

test('the ticker expires the machines that are switched off mid-session', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-TICK', macAddress: 'AA:BB:CC:DD:EE:08' });
  await cafe.startCafeSession(ROUTER, machine.id, 5, 5, 'cashier');
  db.prepare("UPDATE cafe_machines SET expires_at = datetime('now','-10 seconds'), last_seen = NULL WHERE id = ?").run(machine.id);

  const report = cafe.cafeTick(Date.now());
  assert.ok(report.expired >= 1);
  const row = db.prepare('SELECT * FROM cafe_machines WHERE id = ?').get(machine.id);
  assert.equal(row.running, 0);
  assert.equal(events(machine.id, 'expired').length, 1);
  // A second pass must not double-book the same expiry.
  assert.equal(cafe.cafeTick(Date.now()).expired, 0);
});

test('forgetting a desktop takes its router bypass with it', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-GONE', macAddress: 'AA:BB:CC:DD:EE:09' });
  assert.equal(bindingFor(machine).length, 1);
  assert.equal(await cafe.removeCafeMachine(ROUTER, machine.id), true);
  assert.equal(bindingFor(machine).length, 0, 'a forgotten PC must go back through the hotspot login');
  assert.equal(db.prepare('SELECT * FROM cafe_machines WHERE id = ?').get(machine.id), undefined);
  assert.equal(await cafe.removeCafeMachine(ROUTER, machine.id), false);
});

test('an edit that renames a desktop does not lose its binding', async () => {
  const machine = await cafe.addCafeMachine(ROUTER, { name: 'PC-EDIT', macAddress: 'AA:BB:CC:DD:EE:0A' });
  const renamed = await cafe.updateCafeMachine(ROUTER, machine.id, { name: 'PC-17', ipAddress: '10.8.8.17' });
  assert.equal(renamed.name, 'PC-17');
  assert.equal(renamed.mac_address, 'AA:BB:CC:DD:EE:0A');
  assert.equal(bindingFor(renamed).length, 1, 'still exactly one binding for this machine');
});

// ------------------------------------------------- what the panel must not leak

test('the admin password is a hash and the panel never tells an agent more than its own machine', () => {
  const stored = db.prepare('SELECT admin_password_hash FROM cafe_settings WHERE router_id = ?').get(ROUTER);
  assert.ok(stored.admin_password_hash.startsWith('$2'), 'bcrypt, never plaintext');
  assert.ok(!stored.admin_password_hash.includes('cafe-0519'));
  // A token only ever resolves through its own row, so a PC cannot ask about another.
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'api', 'cafe.ts'), 'utf8');
  const agentBlock = source.slice(source.indexOf('agent endpoints'), source.indexOf('admin endpoints'));
  assert.ok(agentBlock.includes('authMiddleware'), 'the agent half runs before the admin half and stays there');
  assert.ok(!/router\/:routerId/.test(agentBlock), 'no agent route can name a router or list machines');
});

// The lock screen's USE MY TIME button is the only thing that calls these, so the
// whole chain is checked at once: button -> agent call -> route -> panel.
test('the lock screen has a button that starts held time', () => {
  const block = agentSources.find((s) => s.name === 'BlockForm.cs');
  const program = agentSources.find((s) => s.name === 'Program.cs');
  const client = agentSources.find((s) => s.name === 'PanelClient.cs');
  assert.ok(block.text.includes('USE MY TIME'), 'the lock screen offers the button');
  assert.ok(block.text.includes('Agent.UseTime()'), 'and it asks the agent');
  assert.ok(block.text.includes('public bool ShowUseTime'), 'shown only when time is held');
  assert.ok(program.text.includes('view.ShowUseTime = hasTime'), 'which the agent decides from the clock');
  assert.ok(program.text.includes('public static void UseTime()'), 'the agent can start held time');
  assert.ok(client.text.includes('/agent/use-time'), 'it has a call of its own, not a sale');
  assert.ok(apiSource.includes("router.post('/agent/use-time'"), 'the panel mounts it');
  assert.ok(apiSource.includes("machines/:id/use-time"), 'and the counter has the same button');
  assert.ok(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8').includes('App.cafeUseTime('),
    'the Pisonet row offers Use time when the bank has something in it');
});

// --------------------------------------------------------- the coin hardware
//
// The board in pisonet-nodemcu exists so the pulse wire never reaches the PC's
// RS-232 pins: it counts the pulse and hands the PC one byte. Either end of
// that contract drifting loses coins without saying anything, so both files are
// pinned here.

test('the PisoNet firmware turns a pulse on any GPIO into one byte for the PC', () => {
  const folder = path.join(__dirname, '..', 'pisonet-nodemcu');
  const firmware = fs.readFileSync(path.join(folder, 'pisonet_nodemcu', 'main.cpp'), 'utf8');
  const ini = fs.readFileSync(path.join(folder, 'platformio.ini'), 'utf8');

  assert.ok(ini.includes('src_dir = pisonet_nodemcu'), 'the board firmware has a project of its own');
  assert.ok(firmware.includes('Serial.write((uint8_t)cfg.pulseByte)'), 'one byte per coin, and nothing else is written');
  assert.ok(firmware.includes('attachInterrupt('), 'the pin is read by interrupt, so a pulse is never missed');
  assert.ok(firmware.includes('bounceSkips++'), 'a bouncing contact is ignored rather than sold twice');
  assert.ok(firmware.includes('INPUT_PULLUP'), 'the line rests high, so a coin is a falling edge');
  assert.ok(firmware.includes('"D1"') && firmware.includes('"D5"') && firmware.includes('"D7"'),
    'the pulse pin is chosen from the board page, not assumed');
  assert.ok(firmware.includes('COIN_DEBUG 0'), 'nothing is printed in a shop, where a printed byte is money');
  assert.ok(firmware.includes('WiFi.softAP'), 'the pin is set on the board itself, with no shop network needed');
});

test('the PC listens on the board COM port and ignores what it says at boot', () => {
  const coin = agentSources.find((s) => s.name === 'CoinSerial.cs');
  const settings = agentSources.find((s) => s.name === 'SettingsForm.cs');

  assert.ok(coin.text.includes('Settle(open, name);'), 'boot noise is dropped before a byte is counted');
  assert.ok(coin.text.includes('const int SettleMs = 2500;'), 'for the couple of seconds a board takes to boot');
  assert.ok(coin.text.includes('open.ReadExisting()'), 'by reading what is waiting and throwing it away');
  assert.ok(coin.text.includes('if (wanted >= 0 && value != wanted) continue;'), 'only the configured byte buys time');
  assert.ok(coin.text.includes('PinMode'), 'the motherboard pin path is still there for a direct wire');
  assert.ok(settings.text.includes('USB serial (adapter, NodeMCU)'), 'the Coin tab names the board');
  assert.ok(settings.text.includes('Pulse byte 1-255'), 'and says the byte is a number, not a letter');
});

// ------------------------------------------------------- panel/agent contract
//
// The C# agent and the TypeScript panel are written in different languages and run
// on different boxes, so the strings they agree on are checked against each other
// here instead of in a manual test at the shop.

const agentDir = path.join(__dirname, '..', 'cafe-client');
const agentSources = fs.existsSync(path.join(agentDir, 'src'))
  ? fs.readdirSync(path.join(agentDir, 'src')).filter((f) => f.endsWith('.cs')).map((f) => ({ name: f, text: fs.readFileSync(path.join(agentDir, 'src', f), 'utf8') }))
  : [];
const agentAll = agentSources.map((s) => s.text).join('\n');
const apiSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'api', 'cafe.ts'), 'utf8');

test('the agent exists and is what the panel offers for download', () => {
  assert.ok(agentSources.length >= 6, 'the agent sources are there to build');
  assert.ok(agentAll.includes('build.ps1') || fs.existsSync(path.join(agentDir, 'build.ps1')), 'and a build script that needs no SDK');
  // The route reads the build through agentRelease, so that is where the name and
  // the folder build.ps1 writes to have to agree.
  const releaseSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'agentRelease.ts'), 'utf8');
  assert.ok(releaseSource.includes("'cafe-client', 'dist'"), 'the download route serves the folder build.ps1 writes to');
  assert.match(releaseSource, /AGENT_EXE = 'Aircoins_cafeclient\.exe'/, 'and the exe name build.ps1 writes');
  assert.match(releaseSource, /AGENT_SETUP = 'Aircoins_cafeclient-Setup\.exe'/, 'plus the setup a technician runs');
  const buildScript = fs.readFileSync(path.join(agentDir, 'build.ps1'), 'utf8');
  assert.ok(buildScript.includes('Aircoins_cafeclient'), 'build.ps1 writes that name');
  assert.ok(buildScript.includes('Aircoins_cafeclient-Setup'), 'and that setup, with the agent embedded in it');
});

test('every panel endpoint the agent calls is really mounted', () => {
  assert.ok(agentAll.length > 0, 'agent sources found');
  const called = new Set();
  for (const match of agentAll.matchAll(/PanelApi\("([^"]+)"\)/g)) called.add(match[1]);
  assert.ok(called.size >= 4, `the agent should be calling hello, heartbeat, unlock and relock, saw ${[...called]}`);
  const mounted = new Set([...apiSource.matchAll(/router\.(?:get|post|put|delete)\('([^']+)'/g)].map((m) => m[1]));
  for (const route of called) {
    assert.ok(mounted.has(route), `the agent calls ${route} but the panel does not have it`);
  }
  assert.ok(mounted.has('/discover'), 'the HTTP discovery twin is mounted');
});

test('the agent speaks the same discovery protocol as the panel', () => {
  const discovery = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'cafeDiscovery.ts'), 'utf8');
  const magic = discovery.match(/MAGIC = '([^']+)'/)[1];
  const answer = discovery.match(/ANSWER = '([^']+)'/)[1];
  const port = Number(discovery.match(/CAFE_DISCOVERY_PORT \|\| '(\d+)'/)[1]);
  assert.ok(agentAll.includes(`"${magic}"`), 'the agent shouts the token the panel listens for');
  assert.ok(agentAll.includes(`"${answer}`), 'and reads the reply the panel sends');
  assert.ok(agentAll.includes(`DiscoveryPort = ${port}`), 'on the same UDP port');
  const version = discovery.match(/AGENT_VERSION = '([^']+)'/)[1];
  assert.ok(agentAll.includes(`Version = "${version}"`), 'and the version the panel reports is the agent version');
});

test('the Pisonet page shows a registered PC that has not collected its token', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const cell = app.slice(app.indexOf('renderAgentCell(m)'), app.indexOf('cafeVersionLess(a, b)'));
  // "offline" is not enough: the shop cannot tell a PC that never picked up its
  // token from one that is switched off, and the token is the only thing standing
  // between a paid machine and a lock screen.
  assert.ok(cell.includes('waiting for PC'), 'a PC that has never phoned home is called out');
  assert.ok(cell.indexOf('if (!m.last_seen)') < cell.indexOf('badge-offline'), 'and not reported as merely offline');
});

test('the agent can read the panel answers it lives on', () => {
  const json = agentSources.find((s) => s.name === 'MiniJson.cs').text;
  const read = json.slice(json.indexOf('private static string ReadStr'), json.indexOf('private static object ReadBool'));
  // Every key and string value arrives with a quote in front of it. Without this
  // step the first key came back empty, so a whole reply parsed to nothing: the
  // token was handed over on every hello and thrown away, and the lock screen
  // never learned about the time that was sold.
  assert.match(read, /if \(i < s\.Length && s\[i\] == '"'\) i\+\+;/, 'the reader steps over the opening quote');
  assert.ok(json.includes("if (c == '\"') return ReadStr(s, ref i);"), 'and every string goes through it');
  // The proof that it works is behavioural, so it lives in the selftest the
  // build runs on the real exe.
  const selftest = agentSources.find((s) => s.name === 'SelfTest.cs').text;
  assert.ok(selftest.includes('"panel reply parsing", PanelReply'), 'the selftest parses a real hello and a real heartbeat reply');
  assert.ok(selftest.includes('MiniJson.Str(hello, "token", "")'), 'including the token the PC cannot work without');
});

test('the agent names the network card the panel recorded', () => {
  const config = agentSources.find((s) => s.name === 'Config.cs').text;
  const mac = config.slice(config.indexOf('public static string MacAddress'), config.indexOf('static bool IsMadeUpAddress'));
  // A laptop also has ZeroTier, Radmin, a Hyper-V switch and Bluetooth up. The
  // first one used to be reported, so the panel never recognised the PC it had
  // just added and the lock screen never learned about the time that was sold.
  assert.ok(mac.includes('RouteAddress()'), 'the MAC follows the address the heartbeat leaves from');
  assert.ok(mac.includes('HoldsAddress(ni, routed)'), 'and is read from the card that holds it');
  assert.ok(mac.includes('IsMadeUpAddress(hex)'), 'a locally administered address is never preferred');
  assert.ok(mac.indexOf('onRoute.Length > 0') < mac.indexOf('live.Length > 0'), 'routed card first, then a live one');
  assert.ok(config.includes('probe.Connect(new IPEndPoint(target, 53))'), 'the route is asked without sending a packet');
  const ip = config.slice(config.indexOf('public static string LocalIp'), config.indexOf('static string routeIp'));
  assert.ok(ip.includes('lanIp = RouteAddress();'), 'the address in the Add dialog comes from the same route');
});

test('the admin handover is the part the shop asked for and cannot be faked locally', () => {
  // Ctrl+Alt+F12 is the only way in from the keyboard, and it asks the panel.
  assert.match(agentAll, /VK_F12 = 0x7B/);
  assert.match(agentAll, /Held\(VK_CONTROL\) && Held\(VK_MENU\)/);
  assert.ok(agentAll.includes('PanelClient.Unlock(token, password)'), 'the password goes to the panel');
  assert.ok(agentAll.includes('ShowLogin('), 'the box is drawn on the lock screen, not popped over it');
  assert.ok(!agentAll.includes('AdminPromptForm'), 'and there is no separate dialog left to hide behind the lock');
  assert.ok(!/Set\("(Password|AdminPassword)"/.test(agentAll), 'and is never written into config.ini');
  // The lock screen keeps working with the panel gone: it is given an instant, and
  // the agent caches its own state so a reboot cannot buy free time.
  assert.match(agentAll, /MiniJson\.Str\(state, "name", machineName\)/);
  assert.ok(agentAll.includes('Config.Set("LastPhase"') && agentAll.includes('Config.Set("LastStamp"'), 'state is cached across a restart');
});

test('the agent starts itself on boot so rebooting is not an escape', () => {
  assert.ok(agentAll.includes('Software\\Microsoft\\Windows\\CurrentVersion\\Run'), 'it writes the Windows Run key');
  assert.ok(agentAll.includes('InstallAutostart()'), 'the Run entry is written by the agent itself');
  assert.ok(agentAll.includes('Config.GetFlag("AutoStart", true) && !Config.AutostartInstalled()'), 'and re-armed on every startup');
  // The panel notices the restart through boot_id, which is the other half of the deal.
  assert.ok(agentAll.includes('BootId = Guid.NewGuid'), 'a boot id is generated per process');
});

test('the setup leaves the desktop locked, not handed over', () => {
  const installerDir = path.join(agentDir, 'installer');
  const installerAll = fs.readdirSync(installerDir)
    .filter((f) => f.endsWith('.cs'))
    .map((f) => fs.readFileSync(path.join(installerDir, f), 'utf8'))
    .join('\n');
  assert.ok(installerAll.includes('Fill(map, "LockOnStart", "1")'), 'a fresh install asks for a locked desktop');
  assert.ok(installerAll.includes('Processes.Launch(exe, "--lock")'), 'and starts the agent locked');
  assert.ok(agentAll.includes('Array.IndexOf(args, "--lock")'), 'the agent understands that flag');
  assert.ok(agentAll.includes('LockOnStart'), 'and a reboot does not undo it');
});

test('the first window comes from the message loop, never the constructor', () => {
  // A Form.Show() from Controller's constructor failed with "Error creating window
  // handle" and took the whole agent with it: the set-up said Installed and no
  // meter was running at all. Restore() now only decides the phase.
  const from = agentAll.indexOf('public static void Restore()');
  assert.ok(from > 0, 'Restore is still where the boot state is settled');
  const restoreBody = agentAll.slice(from, agentAll.indexOf('static void Persist()', from));
  assert.ok(restoreBody.length > 0, 'and it was read whole');
  assert.ok(!restoreBody.includes('ShowBlock()'), 'the constructor path must not create the lock screen');
  assert.ok(!restoreBody.includes('ShowTimer()'), 'nor the timer strip');
  assert.ok(restoreBody.includes('bootSurface'), 'it hands the first surface to the pump instead');
  assert.ok(agentAll.includes('if (bootSurface)'), 'and the pump is what puts it up');
  assert.ok(agentAll.includes('EnsureLockScreen()'), 'a window that will not build is retried, not fatal');
});

test('the setup says so when the agent does not stay running', () => {
  const installerDir = path.join(agentDir, 'installer');
  const installerAll = fs.readdirSync(installerDir)
    .filter((f) => f.endsWith('.cs'))
    .map((f) => fs.readFileSync(path.join(installerDir, f), 'utf8'))
    .join('\n');
  assert.ok(installerAll.includes('AgentDeath('), 'starting is not the same as running');
  assert.ok(installerAll.includes('Windows would not start the agent'), 'and a refused start is never silence');
  assert.ok(!installerAll.includes('Processes.Launch(exe, "--lock");\n'), 'the launch result is checked');
});

// An extended window style is not a free-form number. Windows rejects an
// undefined bit with ERROR_INVALID_PARAMETER, CreateWindowEx hands back nothing,
// and the window simply never exists - which is how a lock screen that was
// coded, compiled and installed turned out to be a plain desktop.
test('every extended window style is one Windows knows', () => {
  const known = new Set(['0x00000080', '0x08000000']);
  const used = [];
  for (const file of agentSources) {
    const re = /ExStyle\s*\|=\s*(0x[0-9A-Fa-f]{8})/g;
    let hit = re.exec(file.text);
    while (hit !== null) {
      used.push({ name: file.name, flag: hit[1].toLowerCase() });
      hit = re.exec(file.text);
    }
  }
  assert.ok(used.length >= 2, 'the lock screen and the timer strip each set one');
  for (const one of used) {
    assert.ok(known.has(one.flag), one.name + ' asks for ' + one.flag + ', which is not a WS_EX_* constant');
  }
  assert.ok(!agentAll.includes('0x00800000'), 'the bit that kept the lock screen off the screen stays gone');
});

// An owner must never be trapped by their own meter - the lock screen covers
// everything and the Task Manager policy removes the last way out. This button
// is the door, and it has to undo all of it, not just close a window.
test('the settings panel can give the desktop back for good', () => {
  const settings = agentSources.find((s) => s.name === 'SettingsForm.cs');
  assert.ok(settings, 'the settings window is there');
  assert.ok(settings.text.includes('Free this PC'), 'a locked-out owner has a button');
  assert.ok(settings.text.includes('Agent.LeaveForDesktop()'), 'and it asks the agent instead of exiting on its own');

  const from = agentAll.indexOf('public static void LeaveForDesktop()');
  assert.ok(from > 0, 'the agent knows how to leave');
  const next = agentAll.indexOf('\n        public static void ', from + 10);
  const body = agentAll.slice(from, next > from ? next : from + 1600);
  assert.ok(body.includes('Native.RemoveHooks()'), 'the admin key stops being swallowed');
  assert.ok(body.includes('Native.ReleaseLockDown()'), 'Task Manager and the desktop icons are given back');
  assert.ok(body.includes('Application.Exit()'), 'the timer process ends');
});

// "machine is not yet registered" was written in a detail line that nothing
// pointed at, and no part of the window offered to register the PC, so the owner
// had no way to see it or act on it. The tab has to exist, be the first one shown,
// and the button has to report what the panel actually answered.
test('the settings window shows whether this PC is registered', () => {
  const settings = agentSources.find((s) => s.name === 'SettingsForm.cs');
  const program = agentSources.find((s) => s.name === 'Program.cs');
  assert.ok(settings.text.includes('NewPage("Registration")'), 'registration has a tab of its own');
  assert.ok(settings.text.indexOf('NewPage("Registration")') < settings.text.indexOf('NewPage("General")'),
    'and it opens first, so it is what the window shows');
  assert.ok(settings.text.includes('Agent.ClaimToken()'), 'a button asks the panel right now');
  assert.ok(settings.text.includes('Config.Token = typed'), 'and the token the panel shows can be pasted in');
  assert.ok(settings.text.includes('NOT REGISTERED YET'), 'the not-registered state is spelled out');
  assert.ok(settings.text.includes('REGISTERED\\r\\n'), 'and so is the registered one');

  const from = program.text.indexOf('public static string ClaimToken()');
  assert.ok(from > 0, 'the agent can claim on demand');
  const body = program.text.slice(from, from + 1600);
  assert.ok(body.includes('PanelClient.Hello()'), 'it asks the same question the poll asks');
  assert.ok(body.includes('Config.Token = issued'), 'keeps the token it is handed');
  assert.ok(body.includes('Config.Save()'), 'writes it down, so a restart does not lose it');
  assert.ok(body.includes('Wake()'), 'and the poll picks the new state up at once');
  assert.ok(program.text.includes('wake.Set();'), 'the wake-up really releases the poll thread');
});

// The shop's own laptop was left out of Add PC with no explanation: the candidate
// list drops everything already added, so the one desktop the owner wanted to
// confirm was installed was the one the dialog hid.
test('the Add PC dialog shows the desktops already added', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const start = app.indexOf('async showAddPcModal()');
  const modal = app.slice(start, app.indexOf('async addDetectedPc', start));
  assert.ok(modal.length > 0, 'the dialog is there');
  assert.ok(modal.includes('for (const m of existing)'), 'the desktops already on the books are listed');
  assert.ok(modal.includes('added: true'), 'marked as added, so no second Add button appears');
  assert.ok(app.includes('already added</span>'), 'and the Agent column says so');
});

// Two topmost windows cannot both own the top: the lock screen is full screen and
// kept winning, so the owner saw Settings open and then be covered floor to
// ceiling. Our own surfaces have to stand down for as long as it is open.
test('the lock screen steps aside for the settings window', () => {
  const program = agentSources.find((s) => s.name === 'Program.cs');
  assert.ok(program, 'the agent is there');

  const open = program.text.indexOf('static void ShowSettings()');
  assert.ok(open > 0, 'the settings window is opened from one place');
  const body = program.text.slice(open, open + 1400);
  assert.ok(body.includes('HideBlock()'), 'the overlay is taken down before Settings is raised');
  assert.ok(body.includes('HideTimer()'), 'and so is the always-on-top timer strip');
  assert.ok(body.indexOf('HideBlock()') < body.indexOf('Native.BringToFront(settingsForm)'),
    'both go first, then Settings comes to the front');
  assert.ok(body.includes('ShowBlock()'), 'closing it puts the lock back when the PC is still locked');

  assert.ok(program.text.includes('if (SettingsOpen) HideTimer();'),
    'the tick does not raise the strip over an open Settings window');
  assert.ok(program.text.includes('else ShowTimer();'),
    'the strip is back on the next tick after it closes');

  // The heartbeat says "locked" every few seconds and comes back through
  // ShowBlock(), which is what re-covered the owner's window.
  const show = program.text.indexOf('static void ShowBlock()');
  assert.ok(show > 0, 'there is one place that puts the overlay up');
  const showBody = program.text.slice(show, show + 1200);
  assert.ok(showBody.includes('if (SettingsOpen) return;'),
    'a locked heartbeat cannot raise the overlay over Settings');
  assert.ok(showBody.indexOf('if (SettingsOpen) return;') < showBody.indexOf('new BlockForm()'),
    'and it decides before anything is shown');

  const login = program.text.indexOf('public static void LoginAction(string action)');
  const loginBody = program.text.slice(login, login + 900);
  assert.ok(loginBody.includes('if (SettingsOpen)'), 'the admin key does not put the lock back over Settings');
  assert.ok(loginBody.indexOf('if (SettingsOpen)') < loginBody.indexOf('if (loginOpen)'),
    'and that is decided before the password box is reopened');
});

// The DisableTaskMgr route cannot work: ...\CurrentVersion\Policies is read-only
// for the account the shop runs as, so the value went in only while the setup had
// an administrator token and could never be taken back at logon. Task Manager is
// now closed as a window, which needs no rights and leaves nothing behind.
test('Task Manager is closed while locked, never disabled by policy', () => {
  const native = agentSources.find((s) => s.name === 'Native.cs');
  assert.ok(native, 'Native is there');

  const from = native.text.indexOf('public static void CloseTaskManager()');
  assert.ok(from > 0, 'the agent knows how to close Task Manager');
  const body = native.text.slice(from, from + 1200);
  assert.ok(body.includes('GetProcessesByName("taskmgr")'), 'it looks for the real Task Manager');
  assert.ok(body.includes('.Kill()'), 'and closes it');

  const heal = native.text.indexOf('public static void ReleaseLockDown()');
  assert.ok(heal > 0, 'the leftovers of an older build can be given back');
  const healBody = native.text.slice(heal, heal + 900);
  assert.ok(healBody.includes('"DisableTaskMgr"'), 'Task Manager is released');
  assert.ok(healBody.includes('"NoDesktop"'), 'the desktop icons are released');
  assert.ok(healBody.includes('"NoRun"'), 'and the Run dialog');
  assert.ok(healBody.includes('RegistryHive.LocalMachine') && healBody.includes('RegistryHive.CurrentUser'),
    'in both hives, because an older build wrote both');

  assert.ok(!native.text.includes('SetValue("DisableTaskMgr"'), 'the per-user policy is never written again');
  assert.ok(!native.text.includes('SetValue("NoDesktop"'), 'nor the hidden-icons policy');
  assert.ok(!native.text.includes('SetValue("NoRun"'), 'nor the Run-dialog policy');

  const init = agentAll.indexOf('public static void Init()');
  const start = agentAll.indexOf('public static void Start()', init);
  const initBody = agentAll.slice(init, start > init ? start : init + 1200);
  assert.ok(initBody.includes('Native.ReleaseLockDown()'), 'every start gives back what a killed run left behind');

  assert.ok(agentAll.includes('if (phase == Phase.Locked && Config.GetFlag("Guard", true))'),
    'the tick only watches for Task Manager while the PC is locked and the box is ticked');
  assert.ok(agentAll.includes('Native.CloseTaskManager()'), 'and closes it when it appears');

  const installerAll = fs.readdirSync(path.join(agentDir, 'installer'))
    .filter((f) => f.endsWith('.cs'))
    .map((f) => fs.readFileSync(path.join(agentDir, 'installer', f), 'utf8')).join('\n');
  assert.ok(installerAll.includes('HealPolicies()'), 'and the setup clears the leftovers while it is still elevated');
});

// ------------------------------------------------- failing windows stay failures
//
// The unhandled-exception box WinForms shows by default offers "Quit", and on a
// pisonet Quit is the meter gone and the desktop handed back. These are the three
// places that could put one in front of a customer.

test('a failing window is logged, never the Continue/Quit box', () => {
  const program = fs.readFileSync(path.join(agentDir, 'src', 'Program.cs'), 'utf8');
  const update = fs.readFileSync(path.join(agentDir, 'src', 'UpdateClient.cs'), 'utf8');
  const settings = fs.readFileSync(path.join(agentDir, 'src', 'SettingsForm.cs'), 'utf8');
  const native = fs.readFileSync(path.join(agentDir, 'src', 'Native.cs'), 'utf8');

  assert.ok(program.includes('Application.ThreadException +='), 'a window error is taken, not offered as Continue/Quit');
  assert.ok(program.includes('Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException)'));
  assert.ok(program.includes('AppDomain.CurrentDomain.UnhandledException +='), 'a background thread is covered too');
  assert.match(program, /public static void Tick\(\)\s*\{\s*try \{ Pump\(\); \}/, 'and a broken window cannot stop the clock');

  // A MessageBox belongs to the thread that owns its parent. Reaching for the
  // owner from the update worker is how "Error creating window handle" happened.
  assert.ok(!settings.includes('FindForm()'), 'the update worker must not look for the owner window');
  assert.ok(update.includes('ui.Invoke('), 'the confirmation box is put on the window\'s own thread');
  assert.ok(!/MessageBox\.Show\(owner,/.test(update), 'never parented to another thread\'s window');

  // A throw inside a low-level hook unwinds into user32, not into a form.
  assert.match(native, /catch \(Exception err\) \{ Log\.Write\("admin hotkey failed/, 'the hook survives a throwing hotkey handler');
});

// -------------------------------------------------------------- admin wiring

const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const apiClientSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'api.js'), 'utf8');
const shell = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('leaving the Pisonet page stops its poller', () => {
  const navigate = appSource.slice(appSource.indexOf('  navigate(page) {'), appSource.indexOf('  async renderPage('));
  assert.match(navigate, /this\.clearCafePollers\(\)/, 'the 3-second table refresh has to be torn down');
  assert.match(appSource, /_cafeInterval = setInterval/, 'and there is a refresh to tear down');
  assert.match(appSource, /case 'pisonet': await this\.renderPisonet\(\); break;/);
  assert.match(shell, /data-page="pisonet"/);
});

test('the api client has a method for every endpoint the page calls', () => {
  const start = appSource.indexOf('async renderPisonet()');
  const block = appSource.slice(start, appSource.indexOf('openModal(title, bodyHtml', start));
  const used = new Set([...block.matchAll(/\bapi\.([A-Za-z0-9_]+)\(/g)].map((m) => m[1]));
  assert.ok(used.size >= 6, `the page should be talking to the panel, saw ${[...used]}`);
  for (const name of used) {
    assert.ok(new RegExp(`\\b${name}\\s*\\(`).test(apiClientSource), `api.${name}() is missing from api.js`);
  }
});

test('a machine row refreshes its clock without rebuilding the table', () => {
  assert.match(appSource, /cafeStateKey\(m\) \{/);
  assert.match(appSource, /_cafeMachines = machines/, 'the sell dialog reads the live rows');
  assert.match(appSource, /data-cafe-id=/, 'rows are patched in place by machine id');
});
