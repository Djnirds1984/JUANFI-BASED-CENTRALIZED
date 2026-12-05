import { Router, Request, Response, raw } from 'express';
import fs from 'fs';
import path from 'path';
import { getDb } from '../database';
import { authMiddleware } from '../middleware/auth';
import { vendoCandidates, vendoForClient } from '../services/vendoRoster';
import { aiPendingFor, queueReply } from '../services/aiSupport';
import {
  addTicketNote,
  getTicket,
  listTickets,
  openTicketCount,
  openTicketForThread,
  setTicketStatus,
  ticketCounts,
  ticketForThread,
} from '../services/supportTickets';
import type { ClientVendo } from '../services/vendoRoster';
import type { VendoCandidate } from '../services/vendoAutoSelect';

const router = Router();

const CHAT_IMAGE_DIR = path.join(__dirname, '..', '..', 'public', 'uploads', 'chat');
const CHAT_IMAGE_PREFIX = '/uploads/chat/';
const MAX_TEXT = 1000;

function normalizeIdentity(macRaw: unknown, ipRaw: unknown): string {
  const mac = String(macRaw || '').trim().toLowerCase().replace(/-/g, ':');
  if (/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) return mac;
  const ip = String(ipRaw || '').trim();
  if (/^[0-9a-fA-F:.]{3,45}$/.test(ip)) return `ip:${ip}`;
  return '';
}

function parseRouterId(value: unknown): number {
  const n = parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

/** The lease the portal reported, when it looks like one. */
function cleanClientIp(raw: unknown): string {
  const ip = String(raw || '').trim();
  return IPV4.test(ip) ? ip : '';
}

/**
 * Remember the lease the portal reported for this browser.
 *
 * A chat is keyed by MAC, and a MAC says nothing about where in the shop the
 * customer is standing - sub-vendos are separate VLAN/DHCP networks, and a
 * complaint is only actionable when the admin can name the network (and the
 * machine on it). The portal already sends its own lease with every poll,
 * message and read, so the thread keeps the latest one.
 */
function rememberClientIp(thread: any, raw: unknown): void {
  const ip = cleanClientIp(raw);
  if (!thread || !ip || String(thread.client_ip || '') === ip) return;
  const db = getDb();
  db.prepare("UPDATE chat_threads SET client_ip = ?, client_ip_at = datetime('now') WHERE id = ?")
    .run(ip, thread.id);
  thread.client_ip = ip;
}

/**
 * Best lease known for a thread: what the portal reported, then the identity
 * itself for IP-keyed threads, then the router's own device mirror (which
 * keeps the last address even after the phone is gone).
 */
function clientIpOf(thread: any): string {
  const stored = cleanClientIp(thread?.client_ip);
  if (stored) return stored;

  const mac = String(thread?.mac || '').trim();
  if (mac.indexOf('ip:') === 0) return cleanClientIp(mac.slice(3));
  if (!mac) return '';

  const row = getDb().prepare(
    `SELECT ip_address FROM active_devices
     WHERE router_id = ? AND mac_address = ? AND ip_address <> ''
     ORDER BY last_seen DESC LIMIT 1`
  ).get(parseRouterId(thread.router_id), mac) as any;
  return cleanClientIp(row && row.ip_address);
}

/** Where this customer sits: their lease and the sub-vendo serving it. */
function networkFor(
  thread: any,
  candidates?: VendoCandidate[],
): { clientIp: string; vendo: ClientVendo | null } {
  const clientIp = clientIpOf(thread);
  return { clientIp, vendo: vendoForClient(clientIp, parseRouterId(thread?.router_id), candidates) };
}

function ensureThread(mac: string, routerId: number) {
  const db = getDb();
  db.prepare('INSERT OR IGNORE INTO chat_threads (mac, router_id) VALUES (?, ?)').run(mac, routerId);
  return db.prepare('SELECT * FROM chat_threads WHERE mac = ? AND router_id = ?').get(mac, routerId) as any;
}

function previewFor(body: string, imagePath: string): string {
  if (imagePath) return '[Image]';
  return body.length > 120 ? `${body.slice(0, 117)}...` : body;
}

function detectImageExt(buf: Buffer): string | null {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

function saveChatImage(buf: Buffer): string | null {
  const ext = detectImageExt(buf);
  if (!ext) return null;
  fs.mkdirSync(CHAT_IMAGE_DIR, { recursive: true });
  const name = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  fs.writeFileSync(path.join(CHAT_IMAGE_DIR, name), buf);
  return CHAT_IMAGE_PREFIX + name;
}

function removeChatImage(imagePath: string) {
  if (!imagePath || !imagePath.startsWith(CHAT_IMAGE_PREFIX)) return;
  try {
    const file = path.join(CHAT_IMAGE_DIR, path.basename(imagePath));
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch (error: any) {
    console.error('Remove chat image error:', error);
  }
}

const rateBuckets = new Map<string, number[]>();
function allowRate(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const bucket = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (bucket.length >= limit) {
    rateBuckets.set(key, bucket);
    return false;
  }
  bucket.push(now);
  rateBuckets.set(key, bucket);
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) {
      if (!v.length || now - v[v.length - 1] > 600000) rateBuckets.delete(k);
    }
  }
  return true;
}

type ChatSender = 'user' | 'admin' | 'bot';

function insertMessage(thread: any, sender: ChatSender, body: string, imagePath: string, meta = '') {
  const db = getDb();
  // A message unread by the side that did NOT write it: staff do not need a
  // badge for their own answer, a customer gets one for an answer from staff or
  // from the support responder.
  const readByAdmin = sender === 'user' ? 0 : 1;
  const readByUser = sender === 'user' ? 1 : 0;
  const info = db
    .prepare(
      'INSERT INTO chat_messages (thread_id, sender, body, image_path, read_by_admin, read_by_user, meta) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(thread.id, sender, body, imagePath, readByAdmin, readByUser, meta);

  const preview = previewFor(body, imagePath);
  if (sender === 'user') {
    db.prepare(
      "UPDATE chat_threads SET last_message_at = datetime('now'), last_preview = ?, unread_admin = unread_admin + 1 WHERE id = ?",
    ).run(preview, thread.id);
  } else {
    // An admin reply takes the conversation over: from that moment the support
    // responder must not talk over them.
    const takeover = sender === 'admin' ? ", ai_state = 'human', ai_paused_until = NULL, ai_summary = ''" : '';
    db.prepare(
      `UPDATE chat_threads SET last_message_at = datetime('now'), last_preview = ?${takeover} WHERE id = ?`,
    ).run(preview, thread.id);
  }

  return db
    .prepare('SELECT id, thread_id, sender, body, image_path, created_at, meta FROM chat_messages WHERE id = ?')
    .get(info.lastInsertRowid) as any;
}

// ---- Public portal endpoints (no auth: guests can chat before buying time) ----

router.get('/thread', (req: Request, res: Response) => {
  try {
    const mac = normalizeIdentity(req.query.mac, req.query.ip);
    if (!mac) {
      res.status(400).json({ error: 'Device identity required' });
      return;
    }
    const db = getDb();
    const thread = db
      .prepare('SELECT * FROM chat_threads WHERE mac = ? AND router_id = ?')
      .get(mac, parseRouterId(req.query.routerId)) as any;
    if (!thread) {
      res.json({ thread: null, messages: [], unread: 0 });
      return;
    }
    rememberClientIp(thread, req.query.ip);
    const after = parseInt(String(req.query.after || '0'), 10) || 0;
    const messages = db
      .prepare(
        'SELECT id, sender, body, image_path, created_at, meta FROM chat_messages WHERE thread_id = ? AND id > ? ORDER BY id ASC LIMIT 200',
      )
      .all(thread.id, after);
    const unread = db
      .prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE thread_id = ? AND sender <> 'user' AND read_by_user = 0")
      .get(thread.id) as any;

    // The customer's own report, so the widget can say "Report #12 - with admin"
    // without a second request. It rides the poll that already runs.
    const ticket = ticketForThread(thread.id);

    res.json({
      thread: {
        id: thread.id,
        mac: thread.mac,
        router_id: thread.router_id,
        ai_state: thread.ai_state,
        ai_paused_until: thread.ai_paused_until,
        // Bumped when the responder asks about the coin slot. The widget wakes
        // the portal page on a change, so a floating dialog that is already on
        // screen re-reads the slot instead of waiting for its next tick.
        coin_refresh: Number(thread.coin_refresh) || 0,
      },
      ticket: ticket
        ? { id: ticket.id, status: ticket.status, updated_at: ticket.updated_at, resolution: ticket.resolution }
        : null,
      messages,
      unread: unread?.n || 0,
      // The widget draws typing dots while a reply is being written. This is
      // in-process state, so it goes out with the poll instead of a new route.
      aiPending: aiPendingFor(thread.id),
    });
  } catch (error: any) {
    console.error('Chat thread error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.post('/messages', (req: Request, res: Response) => {
  try {
    const mac = normalizeIdentity(req.body?.mac, req.body?.ip);
    if (!mac) {
      res.status(400).json({ error: 'Device identity required' });
      return;
    }
    const body = String(req.body?.body || '').trim().slice(0, MAX_TEXT);
    if (!body) {
      res.status(400).json({ error: 'Message cannot be empty' });
      return;
    }
    if (!allowRate(`text:${mac}`, 10, 60000)) {
      res.status(429).json({ error: 'Too many messages, please slow down' });
      return;
    }

    const thread = ensureThread(mac, parseRouterId(req.body?.routerId));
    rememberClientIp(thread, req.body?.ip);
    const message = insertMessage(thread, 'user', body, '');
    // Answer the browser first, then let the responder think. The customer's
    // send never waits for a model call.
    queueReply(thread.id);
    res.json({ message });
  } catch (error: any) {
    console.error('Chat send error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.post(
  '/messages/image',
  raw({ type: ['image/png', 'image/jpeg', 'image/webp'], limit: '5mb' }),
  (req: Request, res: Response) => {
    try {
      const mac = normalizeIdentity(req.query.mac, req.query.ip);
      if (!mac) {
        res.status(400).json({ error: 'Device identity required' });
        return;
      }
      const buf = req.body as Buffer;
      if (!buf || !Buffer.isBuffer(buf) || !buf.length) {
        res.status(400).json({ error: 'No image received' });
        return;
      }
      if (!allowRate(`image:${mac}`, 1, 5000)) {
        res.status(429).json({ error: 'Please wait before sending another image' });
        return;
      }
      const imagePath = saveChatImage(buf);
      if (!imagePath) {
        res.status(400).json({ error: 'Image must be PNG, JPEG or WebP' });
        return;
      }

      const thread = ensureThread(mac, parseRouterId(req.query.routerId));
      rememberClientIp(thread, req.query.ip);
      const message = insertMessage(thread, 'user', '', imagePath);
      // No vision in this version: the responder posts a short "staff will look
      // at this" note and hands the thread over (see services/aiSupport.ts).
      queueReply(thread.id);
      res.json({ message });
    } catch (error: any) {
      console.error('Chat image error:', error);
      res.status(500).json({ error: error.message });
    }
  },
);

router.post('/read', (req: Request, res: Response) => {
  try {
    const mac = normalizeIdentity(req.body?.mac, req.body?.ip);
    if (!mac) {
      res.status(400).json({ error: 'Device identity required' });
      return;
    }
    const db = getDb();
    const thread = db
      .prepare('SELECT * FROM chat_threads WHERE mac = ? AND router_id = ?')
      .get(mac, parseRouterId(req.body?.routerId)) as any;
    if (thread) {
      rememberClientIp(thread, req.body?.ip);
      db.prepare("UPDATE chat_messages SET read_by_user = 1 WHERE thread_id = ? AND sender = 'admin'").run(thread.id);
    }
    res.json({ ok: true });
  } catch (error: any) {
    console.error('Chat read error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ---- Admin endpoints ----

router.use(authMiddleware);

router.get('/threads', (_req: Request, res: Response) => {
  try {
    const db = getDb();
    const threads = db
      .prepare(
        `SELECT t.id, t.mac, t.router_id, t.client_ip, t.client_ip_at,
                t.last_message_at, t.last_preview, t.unread_admin, t.created_at,
                t.ai_state, t.ai_enabled, t.ai_paused_until, t.ai_turns, t.ai_summary, t.ai_last_at,
                r.name AS router_name
         FROM chat_threads t
         LEFT JOIN routers r ON r.id = t.router_id
         ORDER BY COALESCE(t.last_message_at, t.created_at) DESC
         LIMIT 200`,
      )
      .all() as any[];
    // Resolve the roster once, then place every thread on its network so the
    // inbox can answer "which sub-vendo is this customer standing at?".
    const candidates = vendoCandidates();
    // One extra query tells every row whether the conversation already has a
    // report, which is what the ticket chip next to the AI chip shows.
    const open = db.prepare(
      `SELECT id, thread_id, status, subject FROM support_tickets
       WHERE status IN ('open', 'working', 'waiting_customer')`,
    ).all() as any[];
    const byThread = new Map<number, any>(open.map((ticket) => [Number(ticket.thread_id), ticket]));
    res.json(threads.map((thread) => {
      const network = networkFor(thread, candidates);
      // client_ip is the lease to show: the stored one when the portal reported
      // it, otherwise the mirror/IP-keyed fallback the resolver found.
      return { ...thread, client_ip: network.clientIp, vendo: network.vendo, ticket: byThread.get(thread.id) || null };
    }));
  } catch (error: any) {
    console.error('Chat threads error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.get('/threads/:id/messages', (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    const db = getDb();
    const thread = db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(id) as any;
    if (!thread) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    db.prepare("UPDATE chat_messages SET read_by_admin = 1 WHERE thread_id = ? AND sender = 'user'").run(id);
    db.prepare('UPDATE chat_threads SET unread_admin = 0 WHERE id = ?').run(id);

    const before = parseInt(String(req.query.before || '0'), 10) || 0;
    const messages = before
      ? db
          .prepare(
            'SELECT id, thread_id, sender, body, image_path, created_at, meta FROM chat_messages WHERE thread_id = ? AND id < ? ORDER BY id DESC LIMIT 50',
          )
          .all(id, before)
          .reverse()
      : db
          .prepare(
            'SELECT id, thread_id, sender, body, image_path, created_at, meta FROM chat_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 50',
          )
          .all(id)
          .reverse();

    // The audit trail of what the responder did on this device, so the admin can
    // see exactly which fix was attempted and whether it worked.
    let actions: any[] = [];
    try {
      actions = db.prepare(
        'SELECT id, action, detail, ok, created_at FROM support_actions WHERE thread_id = ? ORDER BY id DESC LIMIT 20',
      ).all(id) as any[];
    } catch {
      actions = [];
    }

    res.json({ thread, messages, actions });
  } catch (error: any) {
    console.error('Chat messages error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.post('/threads/:id/messages', (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    const db = getDb();
    const thread = db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(id) as any;
    if (!thread) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    const body = String(req.body?.body || '').trim().slice(0, MAX_TEXT);
    if (!body) {
      res.status(400).json({ error: 'Message cannot be empty' });
      return;
    }
    const message = insertMessage(thread, 'admin', body, '');
    res.json({ message });
  } catch (error: any) {
    console.error('Chat reply error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.post(
  '/threads/:id/image',
  raw({ type: ['image/png', 'image/jpeg', 'image/webp'], limit: '5mb' }),
  (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id, 10);
      const db = getDb();
      const thread = db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(id) as any;
      if (!thread) {
        res.status(404).json({ error: 'Conversation not found' });
        return;
      }
      const buf = req.body as Buffer;
      if (!buf || !Buffer.isBuffer(buf) || !buf.length) {
        res.status(400).json({ error: 'No image received' });
        return;
      }
      const imagePath = saveChatImage(buf);
      if (!imagePath) {
        res.status(400).json({ error: 'Image must be PNG, JPEG or WebP' });
        return;
      }
      const message = insertMessage(thread, 'admin', '', imagePath);
      res.json({ message });
    } catch (error: any) {
      console.error('Chat admin image error:', error);
      res.status(500).json({ error: error.message });
    }
  },
);

// Hand the conversation back to the responder, or take it away from it without
// writing a reply first. Clearing the hold matters: an admin releasing a thread
// expects the next customer message to be answered, not to wait out the
// handover window the escalation left behind.
router.post('/threads/:id/ai', (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    const db = getDb();
    const thread = db.prepare('SELECT id FROM chat_threads WHERE id = ?').get(id) as any;
    if (!thread) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    const on = req.body?.on !== false;
    db.prepare(
      `UPDATE chat_threads
       SET ai_enabled = ?, ai_state = ?, ai_paused_until = NULL, ai_summary = ''
       WHERE id = ?`,
    ).run(on ? 1 : 0, on ? 'bot' : 'human', id);
    res.json({ ok: true, on });
  } catch (error: any) {
    console.error('Chat AI toggle error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.post('/threads/:id/read', (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    const db = getDb();
    db.prepare("UPDATE chat_messages SET read_by_admin = 1 WHERE thread_id = ? AND sender = 'user'").run(id);
    db.prepare('UPDATE chat_threads SET unread_admin = 0 WHERE id = ?').run(id);
    res.json({ ok: true });
  } catch (error: any) {
    console.error('Chat admin read error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.get('/unread', (_req: Request, res: Response) => {
  try {
    const db = getDb();
    const row = db.prepare('SELECT COALESCE(SUM(unread_admin), 0) AS unread FROM chat_threads').get() as any;
    const last = db
      .prepare("SELECT COALESCE(MAX(id), 0) AS last_id FROM chat_messages WHERE sender = 'user'")
      .get() as any;
    // Reports somebody still has to finish. The nav badge and the Reports tab
    // read this from the poller that already runs every few seconds.
    res.json({ unread: row?.unread || 0, last_id: last?.last_id || 0, openTickets: openTicketCount() });
  } catch (error: any) {
    console.error('Chat unread error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ---- Report tickets -------------------------------------------------------

/**
 * Who did it, for the report's timeline. The username, never the token: an
 * audit line that says "admin:maria" is worth something, "admin" is not.
 */
function actorOf(req: Request): string {
  const who = req.user && req.user.username ? String(req.user.username) : 'admin';
  return `admin:${who}`.slice(0, 60);
}

function limitOf(raw: unknown): number {
  const n = parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : 100;
}

router.get('/tickets', (req: Request, res: Response) => {
  try {
    const tickets = listTickets({
      status: String(req.query.status || ''),
      limit: limitOf(req.query.limit),
    });
    res.json({ tickets, counts: ticketCounts() });
  } catch (error: any) {
    console.error('Ticket list error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.get('/tickets/:id', (req: Request, res: Response) => {
  try {
    const ticket = getTicket(parseInt(req.params.id, 10));
    if (!ticket) {
      res.status(404).json({ error: 'Report not found' });
      return;
    }
    res.json(ticket);
  } catch (error: any) {
    console.error('Ticket detail error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.patch('/tickets/:id', (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    const result = setTicketStatus(id, String(req.body?.status || ''), {
      resolution: req.body?.resolution,
      note: req.body?.note,
      assignedTo: req.body?.assignedTo,
      actor: actorOf(req),
    });
    if (!result.ok) {
      // A missing report is a 404; an illegal move is the admin's mistake and
      // says so, instead of a bare 400 the panel cannot explain.
      const status = result.error === 'not-found' ? 404 : 400;
      res.status(status).json({ error: result.reason, code: result.error });
      return;
    }
    res.json({ ticket: getTicket(id), message: result.message || '', counts: ticketCounts() });
  } catch (error: any) {
    console.error('Ticket update error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Opening a report by hand: a customer on the phone or at the counter, whose
// complaint never went through the portal chat.
router.post('/tickets', (req: Request, res: Response) => {
  try {
    const threadId = parseInt(String(req.body?.threadId || ''), 10);
    const thread = Number.isFinite(threadId) && threadId > 0
      ? getDb().prepare('SELECT * FROM chat_threads WHERE id = ?').get(threadId) as any
      : null;
    if (!thread) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    const opened = openTicketForThread(thread, {
      subject: req.body?.subject,
      summary: req.body?.summary,
      category: req.body?.category,
      priority: req.body?.priority,
      openedBy: actorOf(req),
    });
    res.status(opened.created ? 201 : 200).json({
      ticket: getTicket(opened.ticket?.id),
      created: opened.created,
      counts: ticketCounts(),
    });
  } catch (error: any) {
    console.error('Ticket create error:', error);
    res.status(500).json({ error: error.message });
  }
});

// An internal remark on the report. Never posted into the customer's chat.
router.post('/tickets/:id/note', (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    const note = String(req.body?.note || '').trim();
    if (!note) {
      res.status(400).json({ error: 'Write a note first' });
      return;
    }
    if (!addTicketNote(id, note, actorOf(req))) {
      res.status(404).json({ error: 'Report not found' });
      return;
    }
    res.json({ ok: true, ticket: getTicket(id) });
  } catch (error: any) {
    console.error('Ticket note error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.delete('/threads/:id', (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    const db = getDb();
    const images = db
      .prepare("SELECT image_path FROM chat_messages WHERE thread_id = ? AND image_path != ''")
      .all(id) as any[];
    db.prepare('DELETE FROM chat_messages WHERE thread_id = ?').run(id);
    db.prepare('DELETE FROM chat_threads WHERE id = ?').run(id);
    images.forEach((row) => removeChatImage(row.image_path));
    res.json({ ok: true });
  } catch (error: any) {
    console.error('Chat delete error:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
