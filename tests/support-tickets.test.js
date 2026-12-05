const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');
const { test, before, after } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');

// Never open the controller's real database, never use its JWT secret, and let
// the responder exist for this process only. The model is stubbed below, so
// nothing leaves the machine - and the tests that matter assert it is not
// called at all while a report is open.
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
  console.log('support ticket tests: using in-memory node:sqlite fallback');
}

const { initializeDatabase, getDb } = require('../src/database');
const {
  addTicketNote,
  askLinkText,
  getTicket,
  listTickets,
  looksLikeNewProblem,
  looksLikeSameProblem,
  looksLikeStatusAsk,
  openTicketCount,
  openTicketForThread,
  setTicketStatus,
  ticketForThread,
  ticketCounts,
  ticketLinkedText,
  ticketStatusText,
} = require('../src/services/supportTickets');
const { resumeIdleThreads } = require('../src/services/aiSupport');
const { SYNC_TABLES } = require('../src/services/tursoTables');

initializeDatabase();
const db = getDb();

db.prepare(
  "INSERT INTO routers (id, name, host, port, username, password) VALUES (1, 'Shop Router', '10.0.0.1', 8728, 'admin', 'x')",
).run();
db.prepare('INSERT INTO system_settings (id) VALUES (1) ON CONFLICT(id) DO NOTHING').run();
db.prepare('UPDATE system_settings SET ai_support_enabled = 1 WHERE id = 1').run();

/* ---- the model, stubbed -------------------------------------------------- */

const realFetch = global.fetch;
let modelCalls = 0;
/** The last request body sent to the model, for the "what may it use" checks. */
let lastModelRequest = null;

global.fetch = function patchedFetch(url, options) {
  const target = typeof url === 'string' ? url : String(url && url.url);
  if (target.indexOf('generativelanguage.googleapis.com') === -1) return realFetch(url, options);
  modelCalls += 1;
  if (options && typeof options.body === 'string') {
    try { lastModelRequest = JSON.parse(options.body); } catch (error) { lastModelRequest = null; }
  }
  return Promise.resolve({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      candidates: [{
        content: {
          parts: [{ text: JSON.stringify({ reply: 'Ang voucher po ay isang beses lang po ginagamit. Nasa report po ito at doon po kayo sasagutin.', need_human: false }) }],
        },
      }],
    }),
  });
};

/* ---- the panel under test ------------------------------------------------ */

let server, base;
const ADMIN = jwt.sign({ userId: 1, username: 'maria', role: 'admin' }, process.env.JWT_SECRET);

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

function call(path, { method = 'GET', body, admin = false } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (admin) headers.Authorization = `Bearer ${ADMIN}`;
  return realFetch(base + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
}

// Two hex digits per octet: a portal MAC that fails the identity check would
// be stored as `ip:<address>` and the test would look for the wrong thread.
const MAC = (n) => `aa:bb:cc:00:30:${String(n).padStart(2, '0')}`;
const CLIENT_IP = '192.168.50.30';
const threadRow = (id) => db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(id);
const threadOf = (mac) => db.prepare('SELECT * FROM chat_threads WHERE mac = ?').get(mac);
const messagesOf = (threadId) => db.prepare('SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY id').all(threadId);
const botMessages = (threadId) => messagesOf(threadId).filter((m) => m.sender === 'bot');
const countOf = (table, where, ...args) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...args).n);

async function waitFor(check, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the responder');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function sendFromPortal(mac, body) {
  const res = await call('/api/chat/messages', {
    method: 'POST',
    body: { mac, ip: CLIENT_IP, routerId: 1, body },
  });
  assert.equal(res.status, 200);
  return res.body;
}

/** A conversation with no messages of its own yet. */
function makeThread(n) {
  const mac = MAC(n);
  db.prepare('INSERT INTO chat_threads (mac, router_id, client_ip) VALUES (?, 1, ?)').run(mac, CLIENT_IP);
  return threadOf(mac);
}

/* ---- the ledger ---------------------------------------------------------- */

test('the report tables, the indexes and the cloud copy are all in place', () => {
  const ticketCols = db.prepare("PRAGMA table_info('support_tickets')").all().map((c) => c.name);
  for (const col of [
    'thread_id', 'router_id', 'mac', 'client_ip', 'vendo_device_id', 'vendo_name',
    'subject', 'summary', 'category', 'priority', 'status', 'resolution',
    'opened_by', 'assigned_to', 'created_at', 'updated_at', 'resolved_at', 'reopened_from',
    // The unconfirmed text a "same report or a new problem?" question is about.
    'awaiting_link', 'pending_text',
  ]) {
    assert.ok(ticketCols.includes(col), `support_tickets.${col}`);
  }
  const eventCols = db.prepare("PRAGMA table_info('support_ticket_events')").all().map((c) => c.name);
  for (const col of ['ticket_id', 'from_status', 'to_status', 'actor', 'note', 'created_at']) {
    assert.ok(eventCols.includes(col), `support_ticket_events.${col}`);
  }

  const indexes = db.prepare("PRAGMA index_list('support_tickets')").all().map((row) => row.name);
  for (const name of ['idx_support_tickets_status', 'idx_support_tickets_thread']) {
    assert.ok(indexes.includes(name), name);
  }
  // The old "one open report per conversation" unique index is gone: the
  // customer may confirm a separate problem, which opens a second report.
  assert.ok(!indexes.includes('idx_support_tickets_open'), 'the one-report index was dropped');

  // Reports live in this panel's own book, but the cloud copy must still carry
  // them: a forgotten entry here makes every report invisible to the backup.
  assert.ok(SYNC_TABLES.support_tickets, 'support_tickets is registered for the cloud copy');
  assert.ok(SYNC_TABLES.support_ticket_events, 'support_ticket_events is registered');
  assert.equal(SYNC_TABLES.support_tickets.pull, false);
  assert.equal(SYNC_TABLES.support_ticket_events.pull, false);
});

test('a hand-off opens one report, and a second complaint writes on the same one', () => {
  const thread = makeThread(1);

  const first = openTicketForThread(thread, {
    subject: 'Walang internet',
    summary: 'Customer asked for staff: wala pong internet',
    openedBy: 'bot',
  });
  assert.equal(first.created, true);
  assert.equal(first.ticket.status, 'open');
  assert.equal(Number(first.ticket.thread_id), Number(thread.id));
  assert.equal(Number(first.ticket.router_id), 1);
  assert.equal(first.ticket.mac, thread.mac);

  const second = openTicketForThread(thread, { subject: 'Walang internet ulit', openedBy: 'bot' });
  assert.equal(second.created, false, 'the conversation already has a report');
  assert.equal(Number(second.ticket.id), Number(first.ticket.id));
  assert.equal(countOf('support_tickets', 'thread_id = ?', thread.id), 1, 'one report per conversation at a time');

  // The touch is visible to the admin: a line on the timeline, nothing else.
  const events = db.prepare('SELECT actor, note FROM support_ticket_events WHERE ticket_id = ? ORDER BY id').all(first.ticket.id);
  assert.ok(events.some((row) => row.actor === 'system' && /wrote again/.test(row.note)));
});

test('a second open report is possible, but only the split path takes it', () => {
  const thread = makeThread(2);
  const first = openTicketForThread(thread, { subject: 'first' });

  const touched = openTicketForThread(thread, { subject: 'second' });
  assert.equal(touched.created, false, 'an ordinary message still lands on the open report');
  assert.equal(Number(touched.ticket.id), Number(first.ticket.id));

  // Only a customer-confirmed separate problem reaches this branch, and the
  // new report points back at the one it split from.
  const split = openTicketForThread(thread, { subject: 'separate problem', split: true });
  assert.equal(split.created, true);
  assert.equal(Number(split.ticket.reopened_from), Number(first.ticket.id));
  assert.equal(countOf('support_tickets', "thread_id = ? AND status = 'open'", thread.id), 2);

  const opened = messagesOf(thread.id).slice(-1)[0];
  assert.match(opened.body, new RegExp(`#${split.ticket.id}`), 'the new number is spoken');
  assert.match(opened.body, new RegExp(`#${first.ticket.id}`), 'the old report is still being worked on');
});

test('the hand-off answer is the report number, spoken by the responder', () => {
  const thread = makeThread(3);
  const { ticket } = openTicketForThread(thread, {
    subject: 'Barya na hindi pumasok',
    summary: 'Naglagay po ako ng barya, walang nangyari',
  });

  const rows = messagesOf(thread.id);
  assert.equal(rows.length, 1, 'a report opens with exactly one message');
  const ack = rows[0];
  assert.equal(ack.sender, 'bot');
  assert.ok(ack.body.includes(`#${ticket.id}`), 'the customer can quote the number back');
  assert.ok(!/model/i.test(ack.body));

  const meta = JSON.parse(ack.meta);
  assert.equal(meta.ticket, Number(ticket.id));
  assert.equal(meta.ticketStatus, 'open');

  // A bot turn is not unanswered staff work, but the thread does move.
  const after = threadRow(thread.id);
  assert.equal(Number(after.ai_turns), 1);
  assert.equal(Number(after.unread_admin), 0);
  assert.equal(after.ai_state, 'paused');
  assert.equal(after.ai_paused_until, null, 'no timer may wake the bot over the admin');
});

test('open, working and resolved each write one event and one line the customer reads', () => {
  const thread = makeThread(4);
  const { ticket } = openTicketForThread(thread, { subject: 'Voucher na hindi gumana' });
  const opened = messagesOf(thread.id).length;

  const working = setTicketStatus(ticket.id, 'working', { actor: 'admin:maria' });
  assert.equal(working.ok, true);
  assert.ok(working.message.includes(`#${ticket.id}`));
  assert.equal(messagesOf(thread.id).length, opened + 1);

  const refused = setTicketStatus(ticket.id, 'resolved', { actor: 'admin:maria' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'resolution-required', 'a resolution is what the customer paid for');
  assert.equal(messagesOf(thread.id).length, opened + 1, 'a refused move says nothing to the customer');

  const resolved = setTicketStatus(ticket.id, 'resolved', {
    actor: 'admin:maria',
    resolution: 'Binigyan po namin kayo ng 30 minuto.',
  });
  assert.equal(resolved.ok, true);
  assert.match(resolved.message, /30 minuto/);
  assert.equal(messagesOf(thread.id).length, opened + 2);

  const events = db.prepare(
    'SELECT from_status, to_status, actor FROM support_ticket_events WHERE ticket_id = ? ORDER BY id',
  ).all(ticket.id);
  assert.deepEqual(events.map((row) => `${row.from_status}>${row.to_status}`), ['>open', 'open>working', 'working>resolved']);
  assert.equal(events[events.length - 1].actor, 'admin:maria', 'the timeline says who did what');

  const row = db.prepare('SELECT * FROM support_tickets WHERE id = ?').get(ticket.id);
  assert.equal(row.status, 'resolved');
  assert.ok(row.resolved_at);

  const after = threadRow(thread.id);
  assert.equal(after.ai_state, 'bot', 'the responder owns the conversation again');
  assert.equal(after.ai_paused_until, null);
  assert.equal(after.ai_summary, '', 'the hand-off note is gone with the report');
});

test('a resolved report is finished: no going back, and the next complaint opens a new one', () => {
  const thread = makeThread(5);
  const { ticket } = openTicketForThread(thread, { subject: 'Walang koneksyon' });
  setTicketStatus(ticket.id, 'resolved', { resolution: 'Naibalik po ang oras ninyo.' });

  const back = setTicketStatus(ticket.id, 'working', { actor: 'admin:maria' });
  assert.equal(back.ok, false);
  assert.equal(back.error, 'illegal-transition', 'history is never rewritten');

  const again = openTicketForThread(thread, { subject: 'Wala pa rin' });
  assert.equal(again.created, true);
  assert.notEqual(Number(again.ticket.id), Number(ticket.id));
  assert.equal(Number(again.ticket.reopened_from), Number(ticket.id), 'the new report points at the one it follows');
});

test('asking the customer a question hands the chat back, still on the report', () => {
  const thread = makeThread(6);
  const { ticket } = openTicketForThread(thread, { subject: 'Ilang barya?' });

  const asked = setTicketStatus(ticket.id, 'waiting_customer', {
    actor: 'admin:maria',
    note: 'Ilang barya po ang inilagay ninyo?',
  });
  assert.equal(asked.ok, true);
  assert.match(asked.message, /Ilang barya/);
  const waiting = threadRow(thread.id);
  assert.equal(waiting.ai_state, 'bot', 'the customer is expected to answer');
  assert.equal(waiting.ai_paused_until, null);

  const answered = setTicketStatus(ticket.id, 'working', { actor: 'admin:maria' });
  assert.match(answered.message, /Ipinasa/, 'the answer was passed on, not a fresh "we are working"');
  assert.equal(threadRow(thread.id).ai_state, 'paused');
});

test('an internal note stays with staff and is never spoken into the chat', () => {
  const { ticket } = openTicketForThread(makeThread(7), { subject: 'Note test' });
  const before = messagesOf(ticket.thread_id).length;

  assert.equal(addTicketNote(ticket.id, 'Bantay ito: may kaso na si customer.', 'admin:maria'), true);
  assert.equal(messagesOf(ticket.thread_id).length, before, 'the customer sees nothing');

  const detail = getTicket(ticket.id);
  const note = detail.events.find((row) => /kaso/.test(row.note));
  assert.ok(note, 'the remark is on the timeline');
  assert.equal(note.actor, 'admin:maria');
  assert.equal(addTicketNote(999999, 'nowhere'), false);
});

test('the badge and the queue count the same reports', () => {
  const before = ticketCounts();
  const thread = makeThread(8);
  const { ticket } = openTicketForThread(thread, { subject: 'Counter test' });

  const opened = ticketCounts();
  assert.equal(opened.active, before.active + 1);
  assert.equal(openTicketCount(), opened.active);

  setTicketStatus(ticket.id, 'resolved', { resolution: 'Tapos na po.' });
  const done = ticketCounts();
  assert.equal(done.active, before.active);
  assert.equal(done.resolved, before.resolved + 1);
  assert.equal(openTicketCount(), done.active, 'a finished report is not work somebody still owes');

  const open = listTickets({ status: 'open' });
  assert.ok(open.length > 0);
  assert.ok(open.every((row) => row.status === 'open'));
  const active = listTickets({ status: 'active' });
  assert.ok(active.every((row) => ['open', 'working', 'waiting_customer'].includes(row.status)));
  assert.equal(active.length, ticketCounts().active);
  assert.equal(listTickets({ limit: 1 }).length, 1, 'the limit is honoured');
});

test('the status words come from the report, never from the model', () => {
  assert.equal(looksLikeStatusAsk('anong balita po?'), true);
  assert.equal(looksLikeStatusAsk('may update na po ba'), true);
  assert.equal(looksLikeStatusAsk('kamusta na po'), true);
  assert.equal(looksLikeStatusAsk('nagbayad po ako ng singkwenta kanina'), false, 'details are not a status ask');

  assert.match(ticketStatusText({ id: 7, status: 'open' }), /#7/);
  assert.match(ticketStatusText({ id: 7, status: 'working' }), /admin/);
  const done = ticketStatusText({ id: 7, status: 'resolved', resolution: 'Naibalik po ang 30 minuto.' });
  assert.match(done, /#7/);
  assert.match(done, /Naibalik po ang 30 minuto\./, 'the resolution the admin wrote is quoted back');

  // The two ways a customer answers "same report, or a new problem?".
  assert.equal(looksLikeNewProblem('bago po ito, ibang problema'), true);
  assert.equal(looksLikeNewProblem('bago ko lang po ito inilagay'), false, '"bago" alone is not a new problem');
  assert.equal(looksLikeSameProblem('oo, tungkol pa rin po doon'), true);
  assert.equal(looksLikeSameProblem('bago po ito'), false, 'a new problem is never read as the same one');
  assert.equal(looksLikeSameProblem('hindi ko po alam'), false, 'an unreadable answer is left for the customer');
  assert.match(askLinkText(7), /#7/);
  assert.match(ticketLinkedText(7), /#7/);
});

test('the portal poll carries the report the customer is waiting on', async () => {
  const mac = MAC(1); // the conversation the first hand-off test opened
  const res = await call(`/api/chat/thread?mac=${mac}&ip=${CLIENT_IP}&routerId=1`);

  assert.equal(res.status, 200);
  const ticket = ticketForThread(threadOf(mac).id);
  assert.ok(ticket, 'this conversation still has an open report');
  assert.equal(res.body.ticket.id, Number(ticket.id));
  assert.equal(res.body.ticket.status, ticket.status);
});

/* ---- the responder over a report ----------------------------------------- */

test('a customer writing on an open report is answered without the model', async () => {
  const mac = MAC(9);
  const before = modelCalls;

  await sendFromPortal(mac, 'pwede po ba makausap ang staff?');
  const thread = threadOf(mac);
  const ack = await waitFor(() => botMessages(thread.id)[0]);
  const ticket = ticketForThread(thread.id);
  assert.ok(ticket, 'the hand-off left a report behind');
  assert.ok(ack.body.includes(`#${ticket.id}`));
  assert.equal(modelCalls, before, 'the hand-off itself never waits on the API');

  // A status question is answered from the report's own status.
  await sendFromPortal(mac, 'anong update na po?');
  const status = await waitFor(() => (botMessages(thread.id).length >= 2 ? botMessages(thread.id)[1] : null));
  assert.ok(status.body.includes(`#${ticket.id}`));
  assert.match(status.body, /admin/, 'the customer is told who has it');
  assert.equal(modelCalls, before, 'no model call while a report is open');

  const meta = JSON.parse(status.meta);
  assert.equal(meta.ticket, Number(ticket.id));
  assert.equal(meta.ticketStatus, 'open');
  assert.equal(threadRow(thread.id).ai_state, 'paused', 'the admin keeps the conversation');
});

test('a new detail is answered, then held until the customer places it', async () => {
  const mac = MAC(9);
  const thread = threadOf(mac);
  const ticket = ticketForThread(thread.id);
  const summaryBefore = db.prepare('SELECT summary FROM support_tickets WHERE id = ?').get(ticket.id).summary;
  const spoken = botMessages(thread.id).length;

  await sendFromPortal(mac, 'singkwenta po ang inilagay ko kahapon mga alas tres');
  const answered = await waitFor(() => (botMessages(thread.id).length > spoken ? botMessages(thread.id)[spoken] : null));

  // A real answer, from the shop's articles, and it names the report.
  assert.match(answered.body, /voucher/i, 'the model answered the actual message');
  assert.match(answered.body, new RegExp(`#${ticket.id}`), 'the answer names the report');
  assert.equal(lastModelRequest && lastModelRequest.tools, undefined, 'over a report the model gets no tools at all');

  // ... and nothing is filed by itself.
  const held = db.prepare('SELECT awaiting_link, pending_text, summary FROM support_tickets WHERE id = ?').get(ticket.id);
  assert.equal(Number(held.awaiting_link), 1, 'the responder is waiting for the customer to place the message');
  assert.match(held.pending_text, /singkwenta/, 'the message waits on the report, unfiled');
  assert.equal(held.summary, summaryBefore, 'nothing was added automatically');

  // Only the customer's answer files it.
  await sendFromPortal(mac, 'oo, tungkol pa rin po doon');
  const grown = await waitFor(() => {
    const row = db.prepare('SELECT summary FROM support_tickets WHERE id = ?').get(ticket.id);
    return /singkwenta/.test(String(row.summary)) ? row : null;
  });
  assert.match(grown.summary, /singkwenta/, 'the admin reads the whole complaint in one place');

  const settled = db.prepare('SELECT awaiting_link, pending_text FROM support_tickets WHERE id = ?').get(ticket.id);
  assert.equal(Number(settled.awaiting_link), 0);
  assert.equal(settled.pending_text, '', 'the held text moved onto the report');
});

test('a confirmed new problem opens a second report and points back at the first', async () => {
  const mac = MAC(12);
  await sendFromPortal(mac, 'pwede po ba makausap ang staff?');
  const thread = threadOf(mac);
  await waitFor(() => botMessages(thread.id)[0]);
  const first = ticketForThread(thread.id);
  assert.ok(first, 'the hand-off opened the first report');

  // An ordinary message is answered and held, not filed.
  const spoken = botMessages(thread.id).length;
  await sendFromPortal(mac, 'sira po ang coin slot sa kabilang machine');
  await waitFor(() => (botMessages(thread.id).length > spoken ? botMessages(thread.id)[spoken] : null));
  assert.equal(countOf('support_tickets', 'thread_id = ?', thread.id), 1, 'still one report while the customer has not answered');

  // Confirming a separate problem opens a second report that follows the first.
  await sendFromPortal(mac, 'bago po ito, ibang problema po');
  const second = await waitFor(() => {
    const row = db.prepare(
      'SELECT * FROM support_tickets WHERE thread_id = ? AND id <> ? ORDER BY id DESC LIMIT 1',
    ).get(thread.id, first.id);
    return row || null;
  });

  assert.equal(Number(second.reopened_from), Number(first.id), 'the new report points at the one it split from');
  assert.equal(second.status, 'open');
  assert.equal(db.prepare('SELECT status FROM support_tickets WHERE id = ?').get(first.id).status, 'open', 'the first report is untouched');
  assert.match(second.summary, /sira po ang coin slot/, 'the held message moved to the new report');

  const opened = botMessages(thread.id).slice(-1)[0];
  assert.match(opened.body, new RegExp(`#${second.id}`), 'the customer is told the new number');
  assert.match(opened.body, new RegExp(`#${first.id}`), 'and that the first report is still open');
});

test('no restart or expired timer wakes the responder over an open report', async () => {
  const thread = threadOf(MAC(9));
  // What the shop used to hit: the hold expired, and the last message came back
  // to the troubleshooting prompt while an admin was still working on it.
  db.prepare("UPDATE chat_threads SET ai_paused_until = datetime('now', '-1 minute') WHERE id = ?").run(thread.id);

  const candidates = countOf(
    'chat_threads h',
    `h.ai_state = 'paused'
       AND (h.ai_paused_until IS NULL OR h.ai_paused_until <= datetime('now'))
       AND h.last_message_at >= datetime('now', '-12 hours')
       AND NOT EXISTS (SELECT 1 FROM support_tickets k
                       WHERE k.thread_id = h.id AND k.status IN ('open', 'working', 'waiting_customer'))`,
  );
  assert.equal(candidates, 0, 'every paused chat here has a report, so none of them may be resumed');

  const before = modelCalls;
  const spoken = botMessages(thread.id).length;
  assert.equal(resumeIdleThreads(), 0);
  await new Promise((resolve) => setTimeout(resolve, 200));

  assert.equal(modelCalls, before, 'the model was never asked');
  assert.equal(botMessages(thread.id).length, spoken, 'and the customer was not talked over');
  assert.equal(threadRow(thread.id).ai_state, 'paused');
});

/* ---- the admin endpoints ------------------------------------------------- */

test('the queue, the detail and the status change are all behind the admin token', async () => {
  const anon = await call('/api/chat/tickets');
  assert.equal(anon.status, 401);

  const listed = await call('/api/chat/tickets?status=active', { admin: true });
  assert.equal(listed.status, 200);
  assert.ok(Array.isArray(listed.body.tickets));
  assert.ok(listed.body.tickets.every((row) => ['open', 'working', 'waiting_customer'].includes(row.status)));
  assert.equal(listed.body.counts.active, listed.body.tickets.length);
  const first = listed.body.tickets[0];
  assert.ok(first.mac || first.router_name !== undefined, 'the row carries the customer the desk needs');

  const detail = await call(`/api/chat/tickets/${first.id}`, { admin: true });
  assert.equal(detail.status, 200);
  assert.equal(Number(detail.body.id), Number(first.id));
  assert.ok(Array.isArray(detail.body.events));
  assert.ok(detail.body.thread && 'ai_state' in detail.body.thread);
  assert.ok(detail.body.copy.resolved.includes('{{resolution}}'), 'the panel previews the real sentence');

  assert.equal((await call('/api/chat/tickets/999999', { admin: true })).status, 404);

  // No status at all is a caller mistake and must say what is allowed, not
  // "Unknown report status" for a button somebody just pressed.
  const blank = await call(`/api/chat/tickets/${first.id}`, { method: 'PATCH', admin: true, body: {} });
  assert.equal(blank.status, 400);
  assert.match(blank.body.error, /Pick a status/);

  // An illegal move is the admin's mistake and says so.
  const moving = await call(`/api/chat/tickets/${first.id}`, { method: 'PATCH', admin: true, body: { status: 'working' } });
  assert.equal(moving.status, 200);
  assert.equal(moving.body.ticket.status, 'working');

  const resolving = await call(`/api/chat/tickets/${first.id}`, { method: 'PATCH', admin: true, body: { status: 'resolved' } });
  assert.equal(resolving.status, 400);
  assert.equal(resolving.body.code, 'resolution-required');

  const bad = await call(`/api/chat/tickets/${first.id}`, { method: 'PATCH', admin: true, body: { status: 'open' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'illegal-transition');

  const resolved = await call(`/api/chat/tickets/${first.id}`, {
    method: 'PATCH',
    admin: true,
    body: { status: 'resolved', resolution: 'Naipakabit na po namin ang koneksyon ninyo.' },
  });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.ticket.status, 'resolved');
  assert.match(resolved.body.message, /Naipakabit/);
  assert.ok(resolved.body.ticket.events.some((row) => row.actor === 'admin:maria'));

  const noted = await call(`/api/chat/tickets/${first.id}/note`, { method: 'POST', admin: true, body: { note: 'followed up by phone' } });
  assert.equal(noted.status, 200);
  assert.ok(noted.body.ticket.events.some((row) => row.note === 'followed up by phone' && row.actor === 'admin:maria'));
  assert.equal((await call(`/api/chat/tickets/${first.id}/note`, { method: 'POST', admin: true, body: { note: '  ' } })).status, 400);
});

test('staff can open a report by hand for a customer on the phone', async () => {
  const thread = makeThread(10);

  const created = await call('/api/chat/tickets', {
    method: 'POST',
    admin: true,
    body: { threadId: thread.id, subject: 'Walk-in complaint', summary: 'Nawala po ang barya nila', category: 'coins' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.created, true);
  assert.equal(created.body.ticket.opened_by, 'admin:maria');
  assert.equal(created.body.ticket.category, 'coins');

  const again = await call('/api/chat/tickets', {
    method: 'POST',
    admin: true,
    body: { threadId: thread.id, subject: 'Walk-in complaint' },
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.created, false, 'the existing report is touched instead');

  assert.equal((await call('/api/chat/tickets', { method: 'POST', admin: true, body: { threadId: 999999 } })).status, 404);
});

test('the unread poll carries the open count that feeds the nav badge', async () => {
  const res = await call('/api/chat/unread', { admin: true });
  assert.equal(res.status, 200);
  assert.equal(typeof res.body.openTickets, 'number');
  assert.equal(res.body.openTickets, openTicketCount());
});

/* ---- deleting the conversation ------------------------------------------- */

test('deleting a conversation deletes its report and its history', async () => {
  const thread = makeThread(11);
  const { ticket } = openTicketForThread(thread, { subject: 'To be deleted' });
  setTicketStatus(ticket.id, 'working', { actor: 'admin:maria' });
  assert.ok(countOf('support_ticket_events', 'ticket_id = ?', ticket.id) >= 2);

  const removed = await call(`/api/chat/threads/${thread.id}`, { method: 'DELETE', admin: true });
  assert.equal(removed.status, 200);

  assert.equal(countOf('support_tickets', 'id = ?', ticket.id), 0, 'no orphan reports');
  assert.equal(countOf('support_ticket_events', 'ticket_id = ?', ticket.id), 0, 'and no orphan history');
});

/* ---- front-end contract -------------------------------------------------- */

test('the API client actually sends a PATCH body', async () => {
  // The report status used to arrive empty because this client only serialized
  // POST and PUT bodies, so every status button answered "Unknown report
  // status". Run the real file against a fake fetch and look at the request.
  const source = fs.readFileSync(require.resolve('../public/js/api.js'), 'utf8');
  const calls = [];
  const sandbox = {
    window: {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async (url, options) => {
      calls.push({ url, options });
      return { status: 200, ok: true, text: async () => '{"ok":true}' };
    },
    console,
    setTimeout,
    JSON,
    Promise,
    Error,
    encodeURIComponent,
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  await sandbox.window.api.updateSupportTicket(7, { status: 'working' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, 'PATCH');
  assert.equal(calls[0].options.body, JSON.stringify({ status: 'working' }), 'the body reaches the server');
  assert.match(calls[0].url, /\/api\/chat\/tickets\/7$/);
});

test('the panel, the widget and the API client all speak the report', () => {
  const panel = fs.readFileSync(require.resolve('../public/js/app.js'), 'utf8');
  const panelCss = fs.readFileSync(require.resolve('../public/css/style.css'), 'utf8');
  const api = fs.readFileSync(require.resolve('../public/js/api.js'), 'utf8');
  const widget = fs.readFileSync(require.resolve('../public/assets/js/chat-widget.js'), 'utf8');
  const widgetCss = fs.readFileSync(require.resolve('../public/assets/css/chat-widget.css'), 'utf8');

  // Admin side: the tab, the chip, the detail pane and the preview of the copy.
  assert.match(panel, /chatTabsHtml\(\)/);
  assert.match(panel, /setChatTab\(tab\)/);
  assert.match(panel, /chatTicketChip\(thread\)/);
  assert.match(panel, /renderChatTickets\(\)/);
  assert.match(panel, /paintChatTicket\(ticket\)/);
  assert.match(panel, /chatResolutionPreview\(ticket, typed\)/);
  assert.match(panel, /setChatTicketStatus\(ticketId, status\)/);
  assert.match(panel, /addChatTicketNote\(\)/);
  assert.match(panel, /ticketStatus/);
  assert.ok(panelCss.includes('.chat-tickets-table'));
  assert.ok(panelCss.includes('.ticket-chip'));
  assert.ok(panelCss.includes('.nav-badge.tickets'));

  assert.match(api, /getSupportTickets\(status/);
  assert.match(api, /updateSupportTicket\(/);
  assert.match(api, /addSupportTicketNote\(/);

  // Customer side: the strip rides the poll that already runs.
  assert.match(widget, /setTicket\(data\.ticket\)/);
  assert.ok(widgetCss.includes('.chat-ticket-strip'));
  assert.ok(widgetCss.includes('.chat-ticket-tag'));
});
