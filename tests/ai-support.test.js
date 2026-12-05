const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');

// Never open the controller's real database, never use its JWT secret, and let
// the responder exist for this process only. The model key here is a dummy: the
// network is stubbed, so nothing leaves the machine.
process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.GEMINI_API_KEY = 'test-key-not-real';
process.env.AI_SUPPORT_ENABLED = '1';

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
  console.log('ai support tests: using in-memory node:sqlite fallback');
}

const { initializeDatabase, getDb } = require('../src/database');
const { buildSupportFacts, runTool } = require('../src/services/aiTools');
const { resumeIdleThreads } = require('../src/services/aiSupport');
initializeDatabase();
const db = getDb();

db.prepare(
  "INSERT INTO routers (id, name, host, port, username, password) VALUES (1, 'Shop Router', '10.0.0.1', 8728, 'admin', 'x')",
).run();
db.prepare('INSERT INTO system_settings (id) VALUES (1) ON CONFLICT(id) DO NOTHING').run();

/* ---- the model, stubbed -------------------------------------------------- */

const realFetch = global.fetch;
let modelText = '';
let modelCalls = 0;
let modelStatus = 200;
/** The last request body sent to the model, for the "what does it know" checks. */
let lastModelRequest = null;
/** Optional queue of canned `parts` arrays, one entry per model call. */
let modelScript = null;

function setModelAnswer(reply, extra = {}) {
  modelText = JSON.stringify({
    candidates: [{ content: { parts: [{ text: JSON.stringify({ reply, action_taken: '', need_human: false, ...extra }) }] } }],
  });
}

/** Answer the next calls from a script, so a tool round can be exercised. */
function setModelScript(list) {
  modelScript = list.slice();
}

global.fetch = function patchedFetch(url, options) {
  const target = typeof url === 'string' ? url : String(url && url.url);
  if (target.indexOf('generativelanguage.googleapis.com') === -1) return realFetch(url, options);
  modelCalls += 1;
  if (options && typeof options.body === 'string') {
    try { lastModelRequest = JSON.parse(options.body); } catch (error) { lastModelRequest = null; }
  }
  return Promise.resolve({
    ok: modelStatus === 200,
    status: modelStatus,
    text: async () => {
      const scripted = modelScript && modelScript.length ? modelScript.shift() : null;
      return scripted ? JSON.stringify({ candidates: [{ content: { parts: scripted } }] }) : modelText;
    },
  });
};

setModelAnswer('Paki-open po ulit ang WiFi at pindutin ang RESUME sa portal para bumalik ang oras ninyo.');

/* ---- the panel under test ------------------------------------------------ */

let server, base;
const ADMIN = jwt.sign({ userId: 1, username: 'admin', role: 'admin' }, process.env.JWT_SECRET);

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/chat', require('../src/api/chat').default);
  app.use('/api/support-kb', require('../src/api/supportKb').default);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  global.fetch = realFetch;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function call(path, { method = 'GET', body, admin = false } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (admin) headers.Authorization = `Bearer ${ADMIN}`;
  return realFetch(base + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
}

const MAC = (n) => `aa:bb:cc:00:20:0${n}`;
const CLIENT_IP = '192.168.50.10'; // no sub-vendo / coin machine on this lease
const threadOf = (mac) => db.prepare('SELECT * FROM chat_threads WHERE mac = ?').get(mac);
const messagesOf = (threadId) => db.prepare('SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY id').all(threadId);
const botMessages = (threadId) => messagesOf(threadId).filter((m) => m.sender === 'bot');

async function waitFor(check, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the responder');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function setAiOn(on) {
  db.prepare('UPDATE system_settings SET ai_support_enabled = ? WHERE id = 1').run(on ? 1 : 0);
}

async function sendFromPortal(mac, body) {
  const res = await call('/api/chat/messages', {
    method: 'POST',
    body: { mac, ip: CLIENT_IP, routerId: 1, body },
  });
  assert.equal(res.status, 200);
  return res.body;
}

/* ---- schema -------------------------------------------------------------- */

test('the responder gets its own columns, audit table and starter articles', () => {
  const threadCols = db.prepare("PRAGMA table_info('chat_threads')").all().map((c) => c.name);
  for (const col of ['ai_state', 'ai_enabled', 'ai_paused_until', 'ai_turns', 'ai_summary', 'ai_last_at']) {
    assert.ok(threadCols.includes(col), `chat_threads.${col}`);
  }
  const messageCols = db.prepare("PRAGMA table_info('chat_messages')").all().map((c) => c.name);
  assert.ok(messageCols.includes('meta'), 'chat_messages.meta');

  const settings = db.prepare('SELECT * FROM system_settings WHERE id = 1').get();
  assert.equal(Number(settings.ai_support_enabled), 0, 'off until the operator turns it on');
  assert.equal(settings.ai_support_model, 'gemini-2.5-flash');
  assert.equal(Number(settings.ai_support_autofix), 1);

  const articles = db.prepare('SELECT COUNT(*) AS n FROM support_kb').get();
  assert.ok(Number(articles.n) >= 20, 'the shop starts with a help article for every service it sells');
  const titles = db.prepare('SELECT title FROM support_kb').all().map((row) => row.title);
  for (const wanted of [
    'Wallet: how to top up and pay with it',
    'PPPoE billing, due date and cut-off',
    'How to use a voucher code',
    'Piso PC time ran out or the screen locked',
  ]) {
    assert.ok(titles.includes(wanted), wanted);
  }
});

/* ---- the happy path ------------------------------------------------------ */

test('a portal message is answered and stored as a bot turn', async () => {
  seedOwnRecords(MAC(1));
  setAiOn(true);
  const before = modelCalls;
  await sendFromPortal(MAC(1), 'wala pong internet kahit kaka-load ko lang');

  const reply = await waitFor(() => botMessages(threadOf(MAC(1)).id)[0]);
  assert.match(reply.body, /RESUME/);
  assert.ok(modelCalls > before, 'the model was actually asked');

  const thread = threadOf(MAC(1));
  assert.equal(Number(thread.ai_turns), 1);
  assert.equal(thread.ai_state, 'bot');
  // A bot answer must not look like an unanswered customer message in the inbox.
  assert.equal(Number(thread.unread_admin), 1, 'only the customer message is unread for staff');
});

test('the customer can see the answer through the normal poll', async () => {
  const res = await call(`/api/chat/thread?mac=${MAC(1)}&ip=${CLIENT_IP}&routerId=1`);
  assert.equal(res.status, 200);
  const bodies = res.body.messages.map((m) => m.body).join('\n');
  assert.match(bodies, /RESUME/);
  assert.equal(res.body.aiPending, false);
  assert.equal(res.body.thread.ai_state, 'bot');
});

/* ---- the two safety rules ------------------------------------------------ */

test('a reply that names a source file never reaches the customer - a report does', async () => {
  setModelAnswer('Ayusin natin ito sa src/services/aiSupport.ts.');

  await sendFromPortal(MAC(2), 'bakit ganito');
  const bot = await waitFor(() => botMessages(threadOf(MAC(2)).id)[0]);

  assert.ok(!bot.body.includes('.ts'), 'the customer never sees the leak');
  assert.match(bot.body, /#[0-9]+/, 'they get a report number they can quote instead of silence');

  const thread = threadOf(MAC(2));
  assert.equal(thread.ai_state, 'paused');
  // The report, not a 30-minute timer, is what holds the conversation now: no
  // deadline may hand it back to the troubleshooting prompt over the admin.
  assert.equal(thread.ai_paused_until, null);
  assert.match(thread.ai_summary, /src|blocked/i);
  assert.ok(Number(thread.unread_admin) >= 1, 'staff is asked to look');

  const ticket = db.prepare(
    "SELECT * FROM support_tickets WHERE thread_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
  ).get(thread.id);
  assert.ok(ticket, 'the hand-off left a report behind');
  assert.match(bot.body, new RegExp(`#${ticket.id}`));
});

test('asking for a person opens a report and says its number, without asking the model', async () => {
  setModelAnswer('This answer must never be used.');
  const before = modelCalls;

  await sendFromPortal(MAC(3), 'pwede po ba makausap ang staff?');
  const bot = await waitFor(() => botMessages(threadOf(MAC(3)).id)[0]);

  assert.match(bot.body, /#[0-9]+/, 'the customer can quote a report number back to us');
  assert.equal(modelCalls, before, 'a human request never waits on the API');
  assert.equal(threadOf(MAC(3)).ai_state, 'paused');
});

test('an open report is never woken by the responder, however old the hold', async () => {
  const thread = threadOf(MAC(3));
  assert.equal(thread.ai_state, 'paused', 'the previous test opened a report');
  const ticket = db.prepare(
    "SELECT * FROM support_tickets WHERE thread_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
  ).get(thread.id);
  assert.ok(ticket, 'the hand-off created the report');

  // What the shop used to hit: the 30 minutes passed, nobody had answered yet,
  // and the next message went back into the full troubleshooting prompt while
  // it was still an admin's to answer.
  db.prepare("UPDATE chat_threads SET ai_paused_until = datetime('now', '-1 minute') WHERE id = ?").run(thread.id);
  assert.equal(
    Number(db.prepare(
      `SELECT COUNT(*) AS n FROM chat_threads h
       WHERE h.id = ? AND h.ai_state = 'paused'
         AND (h.ai_paused_until IS NULL OR h.ai_paused_until <= datetime('now'))
         AND h.last_message_at >= datetime('now', '-12 hours')
         AND NOT EXISTS (SELECT 1 FROM support_tickets k
                         WHERE k.thread_id = h.id AND k.status IN ('open', 'working', 'waiting_customer'))`,
    ).get(thread.id).n),
    0,
    'the report is what holds the chat now, so it is not a candidate for a resume',
  );

  setModelAnswer('Bumalik po ako. Tingnan natin ang koneksyon ninyo.');
  const before = modelCalls;
  const spoken = botMessages(thread.id).length;

  await sendFromPortal(MAC(3), 'anong update na po?');
  const answer = await waitFor(() => (botMessages(thread.id).length > spoken ? botMessages(thread.id)[spoken] : null));

  assert.match(answer.body, new RegExp(`#${ticket.id}`), 'the report number is repeated, not a new troubleshooting round');
  assert.equal(modelCalls, before, 'the model is not asked while a report is open');
  assert.equal(threadOf(MAC(3)).ai_state, 'paused', 'the admin still owns the conversation');
});

test('a staff member who answered keeps the chat, however old the hold is', async () => {
  db.prepare(
    "INSERT INTO chat_threads (mac, router_id, ai_state, ai_paused_until) VALUES (?, 1, 'human', datetime('now', '-1 day'))",
  ).run(MAC(6));
  const before = modelCalls;

  await sendFromPortal(MAC(6), 'hello po');
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.equal(botMessages(threadOf(MAC(6)).id).length, 0, 'a human keeps the thread');
  assert.equal(modelCalls, before);
  assert.equal(threadOf(MAC(6)).ai_state, 'human');
});

test('a chat left waiting by a restart is answered at startup', async () => {
  db.prepare(
    `INSERT INTO chat_threads (mac, router_id, ai_state, ai_paused_until, last_message_at)
     VALUES (?, 1, 'paused', datetime('now', '-2 hours'), datetime('now', '-1 hour'))`,
  ).run(MAC(8));
  const thread = threadOf(MAC(8));
  db.prepare(
    "INSERT INTO chat_messages (thread_id, sender, body, image_path, read_by_admin, read_by_user) VALUES (?, 'user', 'wala pa rin pong sagot', '', 0, 1)",
  ).run(thread.id);
  setModelAnswer('Pasensya na po sa paghihintay. Nandito na ako.');

  assert.ok(resumeIdleThreads() >= 1, 'the waiting chat is picked up');
  const answer = await waitFor(() => botMessages(thread.id)[0]);

  assert.match(answer.body, /Nandito na ako/);
  assert.equal(threadOf(MAC(8)).ai_state, 'bot');
});

test('a model that is down escalates quietly instead of inventing an answer', async () => {
  setModelAnswer('');
  modelStatus = 500;
  try {
    await sendFromPortal(MAC(4), 'hindi na po mag-connect');
    const thread = await waitFor(() => {
      const row = threadOf(MAC(4));
      return row && row.ai_state === 'paused' ? row : null;
    });
    assert.match(thread.ai_summary, /staff/i);
    // Silence used to be the answer here. Now the customer gets a report number
    // instead: still no invented help, but nothing is dropped either.
    const bot = botMessages(thread.id);
    assert.equal(bot.length, 1);
    assert.match(bot[0].body, /#[0-9]+/);
  } finally {
    modelStatus = 200;
    setModelAnswer('Salamat po sa paghihintay.');
  }
});

/* ---- the customer's own records ----------------------------------------- */

/**
 * Three good coin sales (10 coins, 60 minutes), one failed sale that must never
 * be counted, one paid GCash payment and one burned voucher - all this device's.
 */
function seedOwnRecords(mac) {
  const sale = db.prepare(
    `INSERT INTO aircoins_sales (device_id, router_id, mac, coins, minutes, status, created_at)
     VALUES (1, 1, ?, ?, ?, ?, datetime('now', ?))`,
  );
  sale.run(mac, 5, 30, 'ok', '-2 days');
  sale.run(mac, 3, 20, 'ok', '-1 day');
  sale.run(mac, 2, 10, 'ok', '-3 hours');
  sale.run(mac, 7, 70, 'error', '-1 day');

  db.prepare(
    `INSERT INTO payments (reference, mac_address, amount, minutes, status, paid_at)
     VALUES ('ref-own-1', ?, 20, 120, 'paid', datetime('now', '-1 day'))`,
  ).run(mac);
  db.prepare(
    `INSERT INTO vouchers (router_id, code, username, profile, duration_minutes, price, is_used, used_at, used_mac)
     VALUES (1, 'V-OWN-1', 'ownuser', 'default', 60, 10, 1, datetime('now', '-3 days'), ?)`,
  ).run(mac);
}

test('the model is told how many coins this customer inserted, and only theirs', async () => {
  setModelAnswer('Nakapasok ka na po ng 10 barya sa shop namin, 60 minuto ang nabili nito.');

  await sendFromPortal(MAC(1), 'ilang barya na po ang nailagay ko sa buong araw?');
  // The happy-path test already left one bot turn in this thread, so wait for
  // the second one: its request body is the one to inspect.
  const threadId = threadOf(MAC(1)).id;
  const bot = await waitFor(() => (botMessages(threadId).length >= 2 ? botMessages(threadId)[1] : null));
  assert.match(bot.body, /10/);

  // The facts travel as text inside the last content part, so compare the
  // decoded text - the JSON envelope would escape every quote.
  const lastPart = lastModelRequest.contents[lastModelRequest.contents.length - 1];
  const promptText = lastPart.parts.map((part) => String(part.text || '')).join('\n');
  assert.match(promptText, /coins_inserted_total/, 'the ledger goes into the prompt');
  assert.ok(promptText.includes('"coins_inserted_total": 10'), 'the good sales add up to ten coins');
  assert.ok(promptText.includes('"minutes_bought_with_coins": 60'), 'the failed sale is not counted');
  assert.ok(promptText.includes('"vouchers_used": 1'));
  assert.ok(promptText.includes('"online_payments": 1'));
  assert.ok(promptText.includes('"total_minutes_bought": 240'), '60 coins + 60 voucher + 120 GCash minutes');
  assert.ok(!promptText.includes(MAC(2)), 'no other customer is in the prompt');
});

test('the history tool reads one device and never changes anything', async () => {
  const thread = threadOf(MAC(1));
  const facts = await buildSupportFacts(thread);
  const before = db.prepare('SELECT COUNT(*) AS n FROM support_actions').get().n;

  const result = await runTool('customer_history', {}, {
    db, thread, facts, maxFixesPerHour: 3, autofix: false,
  });

  assert.equal(result.ok, true, 'reading is allowed even with autofix off');
  assert.equal(result.data.coins_inserted_total, 10);
  assert.equal(result.data.minutes_bought_with_coins, 60);
  assert.equal(result.data.vouchers_used, 1);
  assert.equal(result.data.online_payments, 1);
  assert.equal(result.data.online_payment_amount, 20);
  assert.equal(result.data.wallet_balance, null, 'no wallet is signed in on this device');
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM support_actions').get().n > before, 'the read is audited');
});

test('a chat keyed by the lease still hears that device\'s own coins', async () => {
  // The portal can reach us before it can name a MAC (a phone that has not
  // finished its first login), so the thread is keyed by its DHCP lease. The
  // coins on the ledger still belong to the phone sitting on that address.
  const lease = '192.168.50.77';
  const phone = MAC(7);
  db.prepare(
    `INSERT INTO active_devices (router_id, mac_address, ip_address, hostname)
     VALUES (1, ?, ?, 'phone-7')`,
  ).run(phone, lease);
  db.prepare(
    `INSERT INTO aircoins_sales (device_id, router_id, mac, coins, minutes, status)
     VALUES (1, 1, ?, 4, 20, 'ok')`,
  ).run(phone);
  setModelAnswer('Apat na barya po ang naitala sa device ninyo, 20 minuto ang katumbas.');

  const res = await call('/api/chat/messages', {
    method: 'POST',
    body: { mac: '', ip: lease, routerId: 1, body: 'ilang barya po ang nailagay ko?' },
  });
  assert.equal(res.status, 200);

  const thread = db.prepare('SELECT * FROM chat_threads WHERE mac = ?').get(`ip:${lease}`);
  assert.ok(thread, 'the lease is the thread identity');
  const bot = await waitFor(() => botMessages(thread.id)[0]);
  assert.match(bot.body, /apat/i);

  const lastPart = lastModelRequest.contents[lastModelRequest.contents.length - 1];
  const promptText = lastPart.parts.map((part) => String(part.text || '')).join('\n');
  assert.ok(promptText.includes('"coins_inserted_total": 4'), 'the lease resolves to the device that paid');
  assert.ok(!promptText.includes('"coins_inserted_total": 10'), 'another customer\'s coins are not mixed in');

  const facts = await buildSupportFacts(thread);
  assert.equal(facts.history.coinsInserted, 4);
  assert.equal(facts.history.coinMinutes, 20);
  assert.equal(facts.mac, `ip:${lease}`, 'the connection identity itself is untouched');
});

test('a tool round replays the signature Gemini asked for', async () => {
  setModelScript([
    [{ functionCall: { name: 'device_status', args: {} }, thoughtSignature: 'sig-test-123' }],
    [{
      text: JSON.stringify({
        reply: 'Tiningnan ko na po ang device ninyo. Online po kayo ngayon.',
        action_taken: 'device_status',
        need_human: false,
      }),
    }],
  ]);

  await sendFromPortal(MAC(9), 'check naman po ang device ko');
  const bot = await waitFor(() => botMessages(threadOf(MAC(9)).id)[0]);
  assert.match(bot.body, /Tiningnan/);

  // The second request carries the first model turn back. Without its
  // signature Gemini answers 400 and the customer waits for staff instead of
  // getting an answer - the exact failure seen on the shop's own box.
  assert.ok(
    JSON.stringify(lastModelRequest.contents).includes('sig-test-123'),
    'the thought signature is echoed back with the function call',
  );
});

test('the responder carries the whole service catalogue into every prompt', async () => {
  // A device this file has not used yet: the model-down test leaves its thread
  // paused for staff, and a paused thread gets no answer.
  const mac = 'aa:bb:cc:00:20:aa';
  setModelAnswer('Ang wallet po ay niloloadan ng barya sa portal at ginagamit pambili ng oras.');

  await sendFromPortal(mac, 'paano po mag top up ng wallet at paano po ang pppoe billing ninyo?');
  const bot = await waitFor(() => botMessages(threadOf(mac).id)[0]);
  assert.match(bot.body, /wallet/i);

  const lastPart = lastModelRequest.contents[lastModelRequest.contents.length - 1];
  const promptText = lastPart.parts.map((part) => String(part.text || '')).join('\n');

  // The services ride in every prompt, so a question the articles do not match
  // is still answered from what this shop actually sells.
  assert.match(promptText, /WHAT THIS SHOP SELLS/);
  assert.match(promptText, /PPPoE home subscription: a monthly line/);
  assert.match(promptText, /Wallet: a saved balance/);
  assert.match(promptText, /Piso PC \(cafe\)/);

  // And the articles that fit the question are quoted next to them.
  assert.match(promptText, /PPPoE billing, due date and cut-off/);
  assert.match(promptText, /Wallet: how to top up and pay with it/);
});

test('the wallet tool reads one signed-in wallet and refuses everything else', async () => {
  const mac = 'aa:bb:cc:00:20:bb';
  db.prepare('INSERT INTO chat_threads (mac, router_id, client_ip) VALUES (?, 1, ?)').run(mac, CLIENT_IP);
  const thread = threadOf(mac);
  const ctx = { db, thread, maxFixesPerHour: 3, autofix: true };

  // A device that never signed in has no balance to read.
  const anon = await runTool('wallet_status', {}, { ...ctx, facts: await buildSupportFacts(thread) });
  assert.equal(anon.ok, false);
  assert.equal(anon.error, 'not-signed-in');

  db.prepare(
    "INSERT INTO wallet_accounts (id, email, password_hash, balance_centavos) VALUES (6, 'six@example.com', 'x', 1250)",
  ).run();
  db.prepare('INSERT INTO wallet_devices (account_id, mac, router_id) VALUES (6, ?, 1)').run(mac);
  db.prepare(
    `INSERT INTO wallet_transactions (account_id, kind, amount_centavos, balance_after, minutes, reference)
     VALUES (6, 'topup', 500, 500, 0, 'tx-6-1')`,
  ).run();
  db.prepare(
    `INSERT INTO wallet_transactions (account_id, kind, amount_centavos, balance_after, minutes, reference)
     VALUES (6, 'convert', -100, 400, 30, 'tx-6-2')`,
  ).run();
  db.prepare(
    `INSERT INTO wallet_topup_sessions (code, account_id, device_id, device_ip, status, coins)
     VALUES ('W6', 6, 1, '10.0.0.9', 'settled', 3)`,
  ).run();

  const signed = await runTool('wallet_status', {}, { ...ctx, facts: await buildSupportFacts(thread) });
  assert.equal(signed.ok, true);
  assert.equal(signed.data.balance, 12.5, '1250 centavos is twelve pesos fifty');
  assert.equal(signed.data.recent_transactions.length, 2);
  assert.equal(signed.data.recent_transactions[0].minutes, 30, 'newest row first: the 30-minute purchase');
  assert.equal(signed.data.recent_transactions[1].amount, 5, 'the five-peso top-up behind it');
  assert.equal(signed.data.pending_topup.coins, 3, 'a coin top-up still waiting is reported');
});

/* ---- operator switches --------------------------------------------------- */

test('with the panel switch off the chat stays admin-only', async () => {
  setAiOn(false);
  const before = modelCalls;
  await sendFromPortal(MAC(5), 'wala pong internet');
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.equal(botMessages(threadOf(MAC(5)).id).length, 0);
  assert.equal(modelCalls, before);
  setAiOn(true);
});

test('autofix off refuses every fix while still allowing an explanation', async () => {
  const thread = { id: 999 };
  const ctx = {
    db,
    thread,
    maxFixesPerHour: 3,
    autofix: false,
    facts: {
      routerId: 1, routerName: 'Shop Router', routerConnected: false, mac: MAC(9), macMasked: 'aa:bb:cc:••:••:09',
      clientIp: '', vendo: null, trialUsed: false, currency: 'PHP',
      account: { exists: false, username: '', paused: false, pausedAuto: false, disabled: false, remainingSeconds: 0, expiresAt: null },
      session: null, live: { online: false, sessionTimeLeft: null }, coins: null,
      history: {
        coinsInserted: 0, coinsLast7Days: 0, coinMinutes: 0, lastCoinAt: null,
        vouchersRedeemed: 0, voucherMinutes: 0, lastVoucherAt: null,
        paymentsCount: 0, paymentMinutes: 0, paymentsAmount: 0, lastPaymentAt: null,
        sessionsSeen: 0, firstSeenAt: null, lastSeenAt: null,
        messagesFromCustomer: 0, walletBalance: null, lastTopupAt: null,
      },
    },
  };

  const refused = await runTool('resume_session', {}, ctx);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'autofix-disabled');

  const readOnly = await runTool('device_status', {}, { ...ctx });
  assert.equal(readOnly.ok, true, 'reading the state is always allowed');
});

/* ---- the help articles --------------------------------------------------- */

test('the article editor is admin-only and round-trips an article', async () => {
  const anon = await call('/api/support-kb');
  assert.equal(anon.status, 401);

  const created = await call('/api/support-kb', {
    method: 'POST',
    admin: true,
    body: { title: 'Test article', keywords: 'test', answer: 'Pindutin po ang REFRESH.', enabled: true },
  });
  assert.equal(created.status, 201);
  assert.ok(created.body.id);

  const listed = await call('/api/support-kb', { admin: true });
  const found = listed.body.find((a) => a.id === created.body.id);
  assert.equal(found.title, 'Test article');

  const removed = await call(`/api/support-kb/${created.body.id}`, { method: 'DELETE', admin: true });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.ok, true);
});

/* ---- front-end contract -------------------------------------------------- */

test('both chats show who is answering and offer a person', () => {
  const fs = require('node:fs');
  const panel = fs.readFileSync(require.resolve('../public/js/app.js'), 'utf8');
  const panelCss = fs.readFileSync(require.resolve('../public/css/style.css'), 'utf8');
  const widget = fs.readFileSync(require.resolve('../public/assets/js/chat-widget.js'), 'utf8');
  const widgetCss = fs.readFileSync(require.resolve('../public/assets/css/chat-widget.css'), 'utf8');

  // Panel: chips, bot bubbles, the AI toggle and the settings page.
  assert.match(panel, /chatAiChip\(thread\)/);
  assert.match(panel, /setChatThreadAi/);
  assert.match(panel, /aiSettingsHtml\(settings\)/);
  assert.match(panel, /loadSupportKbEditor/);
  assert.ok(panelCss.includes('.ai-chip'));
  assert.ok(panelCss.includes('.chat-row.bot .chat-bubble'));
  assert.ok(panelCss.includes('.kb-row'));

  // Portal widget: assistant label, typing dots, one tap to a human.
  assert.match(widget, /chat-human-btn/);
  assert.match(widget, /setTyping\(!!data\.aiPending\)/);
  assert.match(widget, /'Assistant'/);
  assert.ok(widgetCss.includes('.chat-msg.bot .chat-bubble'));
  assert.ok(widgetCss.includes('.chat-dots'));
});
