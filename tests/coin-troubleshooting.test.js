const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const express = require('express');

// Nothing touches the controller's database or its coin machine files: the
// panel under test owns an in-memory database and a throwaway data directory.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.GEMINI_API_KEY = 'test-key-not-real';
process.env.AI_SUPPORT_ENABLED = '1';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'coin-troubleshoot-'));
process.env.AIRCOINS_DATA_DIR = DATA_DIR;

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
  console.log('coin troubleshooting tests: using in-memory node:sqlite fallback');
}

/*
 * The two rosters are stubbed before the services read them, so a test can say
 * which machine the customer's network owns - and "nothing" for the unmapped
 * shop, which is the case the assistant has to ask about.
 */
const DEVICE = { id: 7, name: 'Vendo 7', ip: '10.0.0.17', firmwareType: 'aircoins', routerId: 1 };
const registryPath = require.resolve('../src/services/deviceRegistry');
require.cache[registryPath] = {
  id: registryPath,
  filename: registryPath,
  loaded: true,
  exports: {
    loadDevices: () => [DEVICE],
    findDevice: (id) => (Number(id) === DEVICE.id ? DEVICE : undefined),
    findDeviceByIp: () => undefined,
    saveDevices: () => {},
    firmwareTypeOf: (device) => (device && device.firmwareType === 'aircoins' ? 'aircoins' : 'juanfi'),
  },
};

/** What the customer's own network resolves to; null is the unmapped shop. */
let vendoChoice = null;
const rosterPath = require.resolve('../src/services/vendoRoster');
require.cache[rosterPath] = {
  id: rosterPath,
  filename: rosterPath,
  loaded: true,
  exports: {
    vendoForClient: () => vendoChoice,
    vendoCandidates: () => [],
    foreignVendo: () => false,
    hotspotConfigPath: () => path.join(DATA_DIR, 'hotspot-config.rsc'),
    parseMultiVendoAddresses: () => [],
    registryClaims: () => [],
  },
};

const { initializeDatabase, getDb } = require('../src/database');
const {
  awaitingMachineAnswer,
  coinActionFor,
  coinChecksSent,
  isCoinInsertionComplaint,
  noteCoinRefresh,
  stillFailing,
} = require('../src/services/coinTroubleshooting');
const { copyLanguage, looksLikeCebuano, replyLanguage } = require('../src/services/supportLanguage');
const { demandsAPerson } = require('../src/services/aiGuard');

initializeDatabase();
const db = getDb();

db.prepare(
  "INSERT INTO routers (id, name, host, port, username, password) VALUES (1, 'Shop Router', '10.0.0.1', 8728, 'admin', 'x')",
).run();
db.prepare('INSERT INTO system_settings (id) VALUES (1) ON CONFLICT(id) DO NOTHING').run();
db.prepare('UPDATE system_settings SET ai_support_enabled = 1 WHERE id = 1').run();

/* ---- the coin machine's own heartbeat ------------------------------------ */

/** The panel's record of when the box last spoke. Older than its window = offline. */
function setMachineSeen(minutesAgo) {
  const lastSeen = new Date(Date.now() - minutesAgo * 60000).toISOString();
  fs.writeFileSync(
    path.join(DATA_DIR, 'aircoins-status.json'),
    JSON.stringify({ [String(DEVICE.id)]: { lastSeen, ip: DEVICE.ip, mac: 'aa:bb:cc:00:00:07' } }),
  );
}

/* ---- the model, stubbed -------------------------------------------------- */

const realFetch = global.fetch;
let modelCalls = 0;
let modelText = '';
function setModelAnswer(reply) {
  modelText = JSON.stringify({
    candidates: [{ content: { parts: [{ text: JSON.stringify({ reply, action_taken: '', need_human: false }) }] } }],
  });
}
global.fetch = function patchedFetch(url, options) {
  const target = typeof url === 'string' ? url : String(url && url.url);
  if (target.indexOf('generativelanguage.googleapis.com') === -1) return realFetch(url, options);
  modelCalls += 1;
  return Promise.resolve({ ok: true, status: 200, text: async () => modelText });
};
setModelAnswer('Puwede po kayong mag-top up sa wallet sa portal, sa TOP UP na button.');

/* ---- the portal endpoints ------------------------------------------------ */

let server, base;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/chat', require('../src/api/chat').default);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  global.fetch = realFetch;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const CLIENT_IP = '192.168.50.10';
const MAC = (n) => `aa:bb:cc:00:30:${String(n).padStart(2, '0')}`;
const threadOf = (mac) => db.prepare('SELECT * FROM chat_threads WHERE mac = ?').get(mac);
const messagesOf = (threadId) => db.prepare('SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY id').all(threadId);
const botMessages = (threadId) => messagesOf(threadId).filter((m) => m.sender === 'bot');
const ticketsOf = (threadId) => db.prepare('SELECT * FROM support_tickets WHERE thread_id = ? ORDER BY id').all(threadId);

async function waitFor(check, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the responder');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function sendFromPortal(mac, body, ip = CLIENT_IP) {
  const res = await realFetch(`${base}/api/chat/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mac, ip, routerId: 1, body }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

/** Send and wait for the next bot turn in this thread. */
async function sendAndWait(mac, body) {
  const thread = threadOf(mac);
  const spoken = thread ? botMessages(thread.id).length : 0;
  await sendFromPortal(mac, body);
  const id = threadOf(mac).id;
  return waitFor(() => (botMessages(id).length > spoken ? botMessages(id)[spoken] : null));
}

/* ---- the words ----------------------------------------------------------- */

test('only a real coin problem is taken out of the model\'s hands', () => {
  assert.equal(isCoinInsertionComplaint('dili maka hulog ang barya'), true);
  assert.equal(isCoinInsertionComplaint('hindi pumapasok ang barya sa slot'), true);
  assert.equal(isCoinInsertionComplaint('coins not registering on the machine'), true);
  // A wallet top-up is a different service, however it is worded.
  assert.equal(isCoinInsertionComplaint('paano i-insert ang coins sa wallet ko?'), false);
  assert.equal(isCoinInsertionComplaint('how much is a gcash top up'), false);
  // A question about totals is not a complaint.
  assert.equal(isCoinInsertionComplaint('ilang barya na ang nailagay ko?'), false);
  // Nothing about coins at all.
  assert.equal(isCoinInsertionComplaint('wala pong internet'), false);
});

test('"still failing" is not read into "not yet tried"', () => {
  assert.equal(stillFailing('wala pa rin nadagdag'), true);
  assert.equal(stillFailing('gihapon wala ang barya'), true);
  assert.equal(stillFailing('duha ka beses na nako gisulayan'), true);
  assert.equal(stillFailing('hindi pa'), false);
  assert.equal(stillFailing('wala pa'), false);
});

test('Cebuano is recognised without mistaking Tagalog for it', () => {
  assert.equal(looksLikeCebuano('dili maka hulog ang barya'), true);
  assert.equal(looksLikeCebuano('unsaon ni pag-ayo?'), true);
  assert.equal(looksLikeCebuano('wala gihapun nadugang ang oras'), true);
  assert.equal(looksLikeCebuano('hindi pumapasok ang barya'), false);
  assert.equal(looksLikeCebuano('the coins are not working'), false);
});

test('the shop setting never overrides the customer\'s own language, except "always English"', () => {
  assert.equal(replyLanguage('auto', 'dili maka hulog ang barya'), 'ceb');
  assert.equal(replyLanguage('fil', 'dili maka hulog ang barya'), 'ceb');
  assert.equal(replyLanguage('auto', 'hindi pumapasok ang barya'), 'auto');
  assert.equal(replyLanguage('fil', 'hindi pumapasok ang barya'), 'fil');
  assert.equal(replyLanguage('en', 'dili maka hulog ang barya'), 'en');
  assert.equal(copyLanguage('auto', 'dili maka hulog ang barya'), 'ceb');
  assert.equal(copyLanguage('auto', 'hindi pumapasok ang barya'), 'fil');
  // A fixed sentence has no "auto": the shop's own language is the fallback,
  // unless the operator pinned English for everybody.
  assert.equal(copyLanguage('auto', 'coins not working please'), 'fil');
  assert.equal(copyLanguage('en', 'coins not working please'), 'en');
});

test('an offline box beats every other coin answer', () => {
  const base = { complaint: true, machineKnown: false, machineOnline: null, checks: 0, machineNamed: false, still: false };
  assert.equal(coinActionFor(base), 'ask_vendo');
  assert.equal(coinActionFor({ ...base, machineNamed: true }), 'checklist');
  assert.equal(coinActionFor({ ...base, machineKnown: true }), 'checklist');
  assert.equal(coinActionFor({ ...base, machineKnown: true, still: true, checks: 1 }), 'report');
  assert.equal(coinActionFor({ ...base, machineKnown: true, checks: 1 }), 'retry');
  assert.equal(coinActionFor({ ...base, machineKnown: true, machineOnline: false }), 'offline');
  assert.equal(coinActionFor({ ...base, complaint: false }), 'none');
});

test('an explicit request for a person is not a greeting', () => {
  assert.equal(demandsAPerson('gusto ko makausap ang manager'), true);
  assert.equal(demandsAPerson('gusto nako makig-istorya sa admin'), true);
  assert.equal(demandsAPerson('pwede po ba makausap ang staff?'), true);
  assert.equal(demandsAPerson('admin, tulong po'), false);
});

test('the coin state is remembered in the messages, not a new table', () => {
  db.prepare("INSERT INTO chat_threads (mac, router_id, client_ip) VALUES (?, 1, ?)").run(MAC(90), CLIENT_IP);
  const thread = threadOf(MAC(90));
  db.prepare(
    "INSERT INTO chat_messages (thread_id, sender, body, meta) VALUES (?, 'bot', 'x', ?)",
  ).run(thread.id, JSON.stringify({ coinAsk: true }));
  const asked = db.prepare('SELECT MAX(id) AS id FROM chat_messages WHERE thread_id = ?').get(thread.id).id;
  assert.equal(awaitingMachineAnswer(thread.id, asked), false, 'the question itself is not an answer');

  db.prepare("INSERT INTO chat_messages (thread_id, sender, body) VALUES (?, 'user', 'machine 3')").run(thread.id);
  const answer = db.prepare('SELECT MAX(id) AS id FROM chat_messages WHERE thread_id = ?').get(thread.id).id;
  assert.equal(awaitingMachineAnswer(thread.id, answer), true);
  assert.equal(awaitingMachineAnswer(thread.id, asked), false, 'an older message is not the answer');

  db.prepare("INSERT INTO chat_messages (thread_id, sender, body, meta) VALUES (?, 'bot', 'y', ?)")
    .run(thread.id, JSON.stringify({ coinCheck: true }));
  assert.equal(coinChecksSent(thread.id), 1);

  const before = Number(threadOf(MAC(90)).coin_refresh) || 0;
  noteCoinRefresh(thread.id);
  assert.equal(Number(threadOf(MAC(90)).coin_refresh), before + 1);
});

/* ---- the pre-escalation flow --------------------------------------------- */

test('an unmapped vendo is asked about in Cebuano, without a report or the model', async () => {
  vendoChoice = null;
  const before = modelCalls;
  const reply = await sendAndWait(MAC(11), 'admin, dili maka hulog ang barya');

  assert.match(reply.body, /Unsa nga PisoWiFi machine o vendo number/);
  assert.match(reply.body, /landmark/);
  assert.deepEqual(JSON.parse(reply.meta), { coinAsk: true }, 'the answer to this continues the flow');
  assert.equal(modelCalls, before, 'the checklist is not left to the model');
  assert.equal(ticketsOf(threadOf(MAC(11)).id).length, 0, 'no report for a question we can ask');
  assert.equal(Number(threadOf(MAC(11)).coin_refresh), 1, 'the portal is nudged to re-read the slot');
});

test('the machine answer continues the checklist instead of going to the model', async () => {
  const before = modelCalls;
  const reply = await sendAndWait(MAC(11), 'Machine 3, duol sa tindahan');

  assert.match(reply.body, /naka-siga ba ang suga sa coin slot/);
  assert.match(reply.body, /Na-press ba nimo ang INSERT COIN/);
  assert.deepEqual(JSON.parse(reply.meta), { coinCheck: true });
  assert.equal(modelCalls, before);
  assert.equal(ticketsOf(threadOf(MAC(11)).id).length, 0, 'the first attempt never becomes a report');
  assert.equal(Number(threadOf(MAC(11)).coin_refresh), 2);
});

test('a second attempt that still fails opens the report', async () => {
  const modelBefore = modelCalls;
  const reply = await sendAndWait(MAC(11), 'gihapon wala ang barya, walay nadugang nga oras');

  const thread = threadOf(MAC(11));
  const tickets = ticketsOf(thread.id);
  assert.equal(tickets.length, 1, 'one report, on the second failed attempt');
  assert.equal(tickets[0].status, 'open');
  assert.match(tickets[0].subject, /coins still not registering/);
  assert.match(reply.body, new RegExp(`#${tickets[0].id}`), 'the customer gets a number to quote');
  assert.equal(thread.ai_state, 'paused', 'the report owns the chat now');
  assert.equal(modelCalls, modelBefore, 'a machine that is online is not a model question');
});

test('an offline coin box is reported at once, in the customer\'s language', async () => {
  vendoChoice = { name: 'Vendo 7', ip: DEVICE.ip, confident: true, value: 'aircoins:7' };
  setMachineSeen(30);
  const before = modelCalls;
  const reply = await sendAndWait(MAC(13), 'dili mo pasok ang barya sa machine 7');

  const thread = threadOf(MAC(13));
  assert.match(reply.body, /offline o pawong ang coin slot box/);
  assert.match(reply.body, /Gi-alert na nako ang admin/);
  const tickets = ticketsOf(thread.id);
  assert.equal(tickets.length, 1, 'an offline box belongs to the admin immediately');
  assert.match(tickets[0].subject, /coin machine offline/);
  assert.match(tickets[0].summary, /Vendo 7/, 'the report names the box to open');
  assert.equal(modelCalls, before);
});

test('a mapped, online box still gets the checklist before any report', async () => {
  vendoChoice = { name: 'Vendo 7', ip: DEVICE.ip, confident: true, value: 'aircoins:7' };
  setMachineSeen(0);
  const reply = await sendAndWait(MAC(14), 'hindi pumapasok ang barya, ilang beses ko na inilagay');

  assert.match(reply.body, /is the light on the coin slot|nakasindi ba ang ilaw/i);
  assert.deepEqual(JSON.parse(reply.meta), { coinCheck: true });
  assert.equal(ticketsOf(threadOf(MAC(14)).id).length, 0);
});

test('a person asked for by name is never held behind the coin checklist', async () => {
  vendoChoice = null;
  const reply = await sendAndWait(MAC(15), 'gusto ko makausap ang manager, hindi pumapasok ang barya');

  const thread = threadOf(MAC(15));
  const tickets = ticketsOf(thread.id);
  assert.equal(tickets.length, 1);
  assert.match(reply.body, new RegExp(`#${tickets[0].id}`));
  assert.ok(!/naka-siga|nakasindi ba ang ilaw|is the light/i.test(reply.body), 'no checklist on the way to staff');
});

test('a wallet question is still the model\'s, not the coin slot\'s', async () => {
  vendoChoice = null;
  const before = modelCalls;
  const reply = await sendAndWait(MAC(16), 'paano po mag-top up ng wallet ko?');

  assert.match(reply.body, /TOP UP/);
  assert.ok(modelCalls > before, 'the model answered a wallet question');
  assert.equal(ticketsOf(threadOf(MAC(16)).id).length, 0);
});

test('the portal poll carries the coin counter so an open page can re-check', async () => {
  const thread = threadOf(MAC(11));
  const res = await realFetch(`${base}/api/chat/thread?mac=${MAC(11)}&ip=${CLIENT_IP}&routerId=1`);
  const body = await res.json();
  assert.equal(Number(body.thread.coin_refresh), Number(thread.coin_refresh));
  assert.ok(Number(body.thread.coin_refresh) >= 2);
});

/* ---- the same checklist, inside a report that is already open ------------ */

test('a coin complaint inside an open report still gets the machine question', async () => {
  vendoChoice = null;
  await sendAndWait(MAC(17), 'gusto ko po makausap ang manager');
  const thread = threadOf(MAC(17));
  assert.equal(ticketsOf(thread.id).length, 1, 'the request for a person opened the report');

  const before = modelCalls;
  const reply = await sendAndWait(MAC(17), 'hindi pumapasok ang barya dito');

  // The article answer is not the answer to a dead slot: the machine question is.
  assert.match(reply.body, /Aling PisoWiFi machine o anong vendo number/);
  const meta = JSON.parse(reply.meta);
  assert.equal(meta.coinAsk, true, 'the answer to this continues the flow');
  assert.equal(meta.link_question, true, 'and the message still waits for the customer');
  assert.equal(modelCalls, before, 'the checklist does not wait on the model');
  assert.equal(ticketsOf(thread.id).length, 1, 'a report is already open - none is opened again');

  const held = db.prepare('SELECT awaiting_link, pending_text FROM support_tickets WHERE id = ?').get(ticketsOf(thread.id)[0].id);
  assert.equal(Number(held.awaiting_link), 1);
  assert.match(held.pending_text, /barya dito/, 'nothing was filed by itself');
  assert.ok(Number(threadOf(MAC(17)).coin_refresh) >= 1, 'the portal is nudged to re-read the slot');
});

test('the answer to the checklist files it on the report it belongs to', async () => {
  vendoChoice = { name: 'Vendo 7', ip: DEVICE.ip, confident: true, value: 'aircoins:7' };
  setMachineSeen(0);

  const thread = threadOf(MAC(17));
  const ticket = ticketsOf(thread.id)[0];
  // "gihapon wala" is not the word "same", but it is the same problem said
  // the way people at a dead slot say it.
  const reply = await sendAndWait(MAC(17), 'gihapon wala ang barya, walay nadugang nga oras');

  const filed = await waitFor(() => {
    const row = db.prepare('SELECT * FROM support_tickets WHERE id = ?').get(ticket.id);
    return /barya dito/.test(String(row.summary)) ? row : null;
  });
  assert.equal(Number(filed.awaiting_link), 0);
  assert.equal(ticketsOf(thread.id).length, 1, 'the same report, not a second one');
  assert.match(reply.body, new RegExp(`report #${ticket.id}`), 'the customer is told where it went');
});

test('a checklist that already failed is not repeated over the report', async () => {
  vendoChoice = { name: 'Vendo 7', ip: DEVICE.ip, confident: true, value: 'aircoins:7' };
  setMachineSeen(0);

  // MAC(11) already has one checklist and an open report from the flow above.
  const thread = threadOf(MAC(11));
  const reply = await sendAndWait(MAC(11), 'sira ang coin slot, wala gihapon nadugang');

  assert.match(reply.body, /Tungkol pa rin po ba ito sa report #|still about report #/i);
  assert.equal(JSON.parse(reply.meta).link_question, true, 'the message waits for the customer\'s word');
  assert.equal(ticketsOf(thread.id).length, 1, 'the second failed attempt does not open a second report');
  assert.ok(!/sulayi pag-usab|subukan po ulit|try once more/i.test(reply.body), 'no third retry sentence');
});
