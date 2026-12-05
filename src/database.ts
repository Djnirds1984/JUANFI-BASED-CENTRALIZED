import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { config } from './config';
// The help articles and the service catalogue are customer-facing prose, so they
// live beside the responder that reads them rather than in the schema file.
import { SUPPORT_KB_SEED } from './services/supportContent';

const dbDir = path.dirname(config.dbPath);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const db = new Database(config.dbPath);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

/**
 * Folds the per-batch coin rows an earlier build wrote into the one sale they
 * always were. Each old row held the difference since the row before it, so the
 * paid rows of one slot add up to exactly what that customer spent; retries and
 * failures in between were the same coins waiting for a credit and are dropped.
 * The first row keeps the time the first coin landed. Runs once - a slot has a
 * single row afterwards, so a second pass finds nothing to do.
 */
function mergeBatchedCoinSales(database: Database.Database): void {
  try {
    const groups = database.prepare(
      `SELECT session_id FROM aircoins_sales
        WHERE session_id <> '' GROUP BY session_id HAVING COUNT(*) > 1`
    ).all() as any[];
    if (!groups.length) return;

    const rowsOf = database.prepare(
      `SELECT id, status, coins, minutes, error, created_at
         FROM aircoins_sales WHERE session_id = ? ORDER BY id`
    );
    const merge = database.prepare(
      `UPDATE aircoins_sales
          SET coins = ?, minutes = ?, batch_coins = ?, batch_minutes = ?, status = ?, error = ?, txn_id = ?
        WHERE id = ?`
    );
    const dropRest = database.prepare('DELETE FROM aircoins_sales WHERE session_id = ? AND id <> ?');

    let merged = 0;
    for (const group of groups) {
      const rows = rowsOf.all(group.session_id) as any[];
      const paid = rows.filter((row) => row.status === 'ok' || row.status === 'unassigned');
      if (!paid.length) continue;
      const keep = paid[0];
      const coins = paid.reduce((sum, row) => sum + (Number(row.coins) || 0), 0);
      const minutes = paid.reduce((sum, row) => sum + (Number(row.minutes) || 0), 0);
      const error = rows.map((row) => String(row.error || '')).filter(Boolean).pop() || '';
      const day = new Date(Date.parse(String(keep.created_at).replace(' ', 'T') + 'Z') + 8 * 3600 * 1000)
        .toISOString().slice(0, 10).replace(/-/g, '');
      const txnId = `TX-${day}-${String(group.session_id).slice(0, 6).toUpperCase()}`;
      database.transaction(() => {
        merge.run(coins, minutes, coins, minutes, keep.status, error.slice(0, 200), txnId, keep.id);
        dropRest.run(group.session_id, keep.id);
      })();
      merged += 1;
    }
    if (merged) console.log(`aircoins: folded ${merged} batched coin sale(s) into one row each`);
  } catch (error: any) {
    console.error('AirCoins sale fold failed:', error.message);
  }
}

export function initializeDatabase(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS routers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 8728,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      description TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      use_rest_api INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS hotspot_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      profile TEXT NOT NULL DEFAULT 'default',
      uptime_limit TEXT DEFAULT '00:00:00',
      bytes_in_quota INTEGER DEFAULT 0,
      bytes_out_quota INTEGER DEFAULT 0,
      comment TEXT,
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS bandwidth_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      rate_limit TEXT NOT NULL,
      burst TEXT,
      priority INTEGER DEFAULT 8,
      description TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ppp_customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      profile TEXT NOT NULL DEFAULT 'default',
      service TEXT NOT NULL DEFAULT 'pppoe',
      local_address TEXT,
      remote_address TEXT,
      uptime_limit TEXT DEFAULT '00:00:00',
      bytes_in_quota INTEGER DEFAULT 0,
      bytes_out_quota INTEGER DEFAULT 0,
      comment TEXT,
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS vouchers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      code TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL,
      password TEXT,
      profile TEXT NOT NULL,
      duration_minutes INTEGER,
      data_limit_mb INTEGER,
      price REAL NOT NULL DEFAULT 0,
      is_used INTEGER NOT NULL DEFAULT 0,
      used_at TEXT,
      -- Who burned the code: the device MAC (AA:BB:..) and the name the shop
      -- knows it by. Without this a used voucher is only a code, and a customer
      -- whose time ran out cannot be told apart from any other phone.
      used_mac TEXT NOT NULL DEFAULT '',
      used_hostname TEXT NOT NULL DEFAULT '',
      expires_at TEXT,
      -- What the voucher grants when it is redeemed:
      --   pausable   - the customer may freeze the clock, so the time carries a
      --                deadline (validity_minutes) it must be used inside.
      --   consumable - no pause: once redeemed the clock runs until the time is
      --                spent, online or not, and it never expires.
      voucher_rule TEXT NOT NULL DEFAULT 'pausable',
      validity_minutes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS monitoring_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      cpu_load INTEGER,
      memory_total INTEGER,
      memory_used INTEGER,
      uptime INTEGER,
      version TEXT,
      recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS portal_files (
      path TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS active_devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      mac_address TEXT NOT NULL DEFAULT '',
      ip_address TEXT NOT NULL DEFAULT '',
      hostname TEXT NOT NULL DEFAULT '',
      custom_hostname TEXT NOT NULL DEFAULT '',
      user TEXT NOT NULL DEFAULT '',
      server TEXT NOT NULL DEFAULT '',
      login_by TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      uptime TEXT NOT NULL DEFAULT '',
      session_time_left TEXT NOT NULL DEFAULT '',
      bytes_in INTEGER NOT NULL DEFAULT 0,
      bytes_out INTEGER NOT NULL DEFAULT 0,
      rx_rate TEXT NOT NULL DEFAULT '0 bps',
      tx_rate TEXT NOT NULL DEFAULT '0 bps',
      mikrotik_active_id TEXT NOT NULL DEFAULT '',
      first_seen TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen TEXT NOT NULL DEFAULT (datetime('now')),
      ended_at TEXT,
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS device_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_token TEXT NOT NULL UNIQUE,
      mac_address TEXT NOT NULL DEFAULT '',
      previous_mac TEXT,
      username TEXT NOT NULL DEFAULT '',
      password TEXT,
      profile TEXT,
      router_id INTEGER NOT NULL DEFAULT 1,
      hotspot_server TEXT NOT NULL DEFAULT '',
      total_seconds INTEGER NOT NULL DEFAULT 0,
      remaining_seconds INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      is_online INTEGER NOT NULL DEFAULT 0,
      first_seen TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen TEXT NOT NULL DEFAULT (datetime('now')),
      last_rebind_at TEXT,
      expires_at TEXT
      -- No FK on router_id: the portal can't know the controller's router id
      -- and defaults to 1; router_id is only used for admin grouping.
    );

    -- One row per coin transaction: its minutes and its own Validity Period
    -- clock. hotspot_users.expiry_at is derived from these (now + the live
    -- seconds) and the oldest lot is burned first, so a purchase that is never
    -- used is closed on its own deadline instead of extending later purchases.
    CREATE TABLE IF NOT EXISTS time_lots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      txn_id TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'coin',
      -- 'pausable' (may be frozen) or 'consumable' (burns until spent). While a
      -- consumable lot is live the account cannot be paused, manually or by the
      -- offline auto-pause.
      rule TEXT NOT NULL DEFAULT 'pausable',
      minutes INTEGER NOT NULL DEFAULT 0,
      seconds_left INTEGER NOT NULL DEFAULT 0,
      validity_seconds INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'queued',
      starts_at TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS device_macs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mac_address TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL DEFAULT '',
      router_id INTEGER,
      first_seen TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS session_bindings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      old_mac TEXT NOT NULL DEFAULT '',
      new_mac TEXT NOT NULL DEFAULT '',
      hotspot_server TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT 'login',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES device_sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS radius_clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL UNIQUE,
      shared_secret TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS radius_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER,
      log_type TEXT NOT NULL DEFAULT 'info',
      username TEXT DEFAULT '',
      source_ip TEXT DEFAULT '',
      response_code INTEGER,
      message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS radius_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      rate_rx INTEGER NOT NULL DEFAULT 0,
      rate_tx INTEGER NOT NULL DEFAULT 0,
      burst_rx INTEGER NOT NULL DEFAULT 0,
      burst_tx INTEGER NOT NULL DEFAULT 0,
      burst_threshold_rx INTEGER NOT NULL DEFAULT 0,
      burst_threshold_tx INTEGER NOT NULL DEFAULT 0,
      burst_time_rx INTEGER NOT NULL DEFAULT 0,
      burst_time_tx INTEGER NOT NULL DEFAULT 0,
      session_timeout INTEGER NOT NULL DEFAULT 0,
      idle_timeout INTEGER NOT NULL DEFAULT 0,
      quota_rx INTEGER NOT NULL DEFAULT 0,
      quota_tx INTEGER NOT NULL DEFAULT 0,
      quota_total INTEGER NOT NULL DEFAULT 0,
      validity_period INTEGER NOT NULL DEFAULT 0,
      validity_fixed_expiry TEXT,
      shared_users INTEGER NOT NULL DEFAULT 1,
      price REAL NOT NULL DEFAULT 0,
      is_default INTEGER NOT NULL DEFAULT 0,
      description TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS radius_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      session_id TEXT NOT NULL,
      nas_ip TEXT,
      profile_id INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      stopped_at TEXT,
      input_octets INTEGER NOT NULL DEFAULT 0,
      output_octets INTEGER NOT NULL DEFAULT 0,
      input_packets INTEGER NOT NULL DEFAULT 0,
      output_packets INTEGER NOT NULL DEFAULT 0,
      session_time INTEGER NOT NULL DEFAULT 0,
      terminate_cause TEXT,
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_radius_logs_router ON radius_logs(router_id);
    CREATE INDEX IF NOT EXISTS idx_radius_logs_created ON radius_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_radius_profiles_router ON radius_profiles(router_id);
    CREATE INDEX IF NOT EXISTS idx_radius_sessions_router ON radius_sessions(router_id, status);
    CREATE INDEX IF NOT EXISTS idx_radius_sessions_user ON radius_sessions(username);
    CREATE INDEX IF NOT EXISTS idx_radius_sessions_sid ON radius_sessions(session_id);
    -- The RADIUS page stats count today's sessions; without this the count scans
    -- the whole accounting table, which grows by ~1.5k rows a day on a busy shop.
    CREATE INDEX IF NOT EXISTS idx_radius_sessions_router_started ON radius_sessions(router_id, started_at);

    CREATE INDEX IF NOT EXISTS idx_hotspot_users_router ON hotspot_users(router_id);
    CREATE INDEX IF NOT EXISTS idx_vouchers_router ON vouchers(router_id);
    CREATE INDEX IF NOT EXISTS idx_vouchers_code ON vouchers(code);
    CREATE INDEX IF NOT EXISTS idx_monitoring_logs_router ON monitoring_logs(router_id);
    CREATE INDEX IF NOT EXISTS idx_monitoring_logs_recorded ON monitoring_logs(recorded_at);
    CREATE INDEX IF NOT EXISTS idx_active_devices_router ON active_devices(router_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_active_devices_mac ON active_devices(router_id, mac_address) WHERE mac_address <> '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_device_sessions_mac ON device_sessions(router_id, mac_address) WHERE mac_address <> '';
    CREATE INDEX IF NOT EXISTS idx_time_lots_account ON time_lots(router_id, username, state);
    CREATE INDEX IF NOT EXISTS idx_device_sessions_username ON device_sessions(username);
    CREATE INDEX IF NOT EXISTS idx_device_sessions_router_seen ON device_sessions(router_id, is_online, last_seen);
    CREATE INDEX IF NOT EXISTS idx_device_macs_username ON device_macs(username);
    CREATE INDEX IF NOT EXISTS idx_session_bindings_session ON session_bindings(session_id);
    CREATE INDEX IF NOT EXISTS idx_radius_clients_router ON radius_clients(router_id);

    CREATE TABLE IF NOT EXISTS payment_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT 'paymongo',
      public_key TEXT NOT NULL DEFAULT '',
      secret_key TEXT NOT NULL DEFAULT '',
      webhook_secret TEXT NOT NULL DEFAULT '',
      currency TEXT NOT NULL DEFAULT 'PHP',
      amount REAL NOT NULL DEFAULT 0,
      minutes INTEGER NOT NULL DEFAULT 0,
      description TEXT NOT NULL DEFAULT 'Internet Time',
      methods TEXT NOT NULL DEFAULT 'qrph',
      button_label TEXT NOT NULL DEFAULT 'PAY GCASH',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reference TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL DEFAULT 'paymongo',
      router_id INTEGER,
      mac_address TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      minutes INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      provider_ref TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      paid_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status);

    -- One row per AirCoins coin sale, whoever it was sold to. An unassigned row
    -- (mac = '') is money the box took with no device to credit: it is still revenue
    -- the shop earned, so it is recorded instead of refused. The sales report
    -- reads this, which is what puts AirCoins boxes in the same report as
    -- JuanFi counters, vouchers and GCash. A feed into one coin slot is ONE row
    -- carrying the transaction id and the totals - not one row per handful.
    CREATE TABLE IF NOT EXISTS aircoins_sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      router_id INTEGER NOT NULL DEFAULT 0,
      mac TEXT NOT NULL DEFAULT '',
      coins INTEGER NOT NULL DEFAULT 0,
      minutes INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ok',
      error TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      batch_coins INTEGER NOT NULL DEFAULT 0,
      batch_minutes INTEGER NOT NULL DEFAULT 0,
      txn_id TEXT NOT NULL DEFAULT '',
      -- The moment an unassigned row was moved onto a customer's device, by
      -- whom, and from which chat. A row with claimed_at set is spent: the
      -- claim is the reservation, so the same coins can never be paid twice.
      claimed_at TEXT NOT NULL DEFAULT '',
      claimed_mac TEXT NOT NULL DEFAULT '',
      claim_thread_id INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_aircoins_sales_created ON aircoins_sales(created_at);
    CREATE INDEX IF NOT EXISTS idx_aircoins_sales_device ON aircoins_sales(device_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_aircoins_sales_session ON aircoins_sales(session_id);

    -- The answer given to one coin bank the board offered for sale, keyed by the
    -- key the board stamped on it. A board that never got the reply keeps the
    -- coins in its bank and posts again, so this is what lets the panel answer
    -- the same key instead of crediting the same pesos twice.
    CREATE TABLE IF NOT EXISTS aircoins_redeems (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      redeem_key TEXT NOT NULL,
      response TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(device_id, redeem_key)
    );

    CREATE TABLE IF NOT EXISTS payment_rates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      minutes INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS system_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      currency TEXT NOT NULL DEFAULT 'PHP',
      company_name TEXT NOT NULL DEFAULT 'MikroTik',
      logo_path TEXT NOT NULL DEFAULT '',
      portal_banner TEXT NOT NULL DEFAULT '',
      -- Support responder policy. Off until the operator turns it on, because a
      -- shop that starts answering customers with a bot should be a decision,
      -- not a side effect of an upgrade. The model API key is pasted on this
      -- same screen, so it is stored here; GEMINI_API_KEY in .env still wins,
      -- which keeps a deployment-only key possible and lets a shop rotate the
      -- key from the panel without a shell. Either way it is write-only over
      -- the API and is never placed in a prompt or a chat message.
      ai_support_enabled INTEGER NOT NULL DEFAULT 0,
      ai_support_model TEXT NOT NULL DEFAULT 'gemini-2.5-flash',
      ai_support_language TEXT NOT NULL DEFAULT 'auto',
      ai_support_autofix INTEGER NOT NULL DEFAULT 1,
      ai_support_max_fixes_per_hour INTEGER NOT NULL DEFAULT 3,
      gemini_api_key TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Panel-tracked free trial (the portal TRIAL button). The router's own
    -- trial login bypasses RADIUS entirely (ghost "connected" devices with no
    -- tracked time), so the panel strips it and hands the trial out as real
    -- MAC-account time instead. One claim per device per day.
    CREATE TABLE IF NOT EXISTS trial_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      mac_address TEXT NOT NULL,
      claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(router_id, mac_address)
    );

    -- Second key for the same daily trial: a phone can present a fresh random
    -- MAC at every connection, but it keeps its DHCP address for the visit, so
    -- one claim per line closes the "free trial on demand" loop.
    CREATE TABLE IF NOT EXISTS trial_ip_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      ip_address TEXT NOT NULL,
      claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(router_id, ip_address)
    );

    CREATE TABLE IF NOT EXISTS chat_threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mac TEXT NOT NULL,
      router_id INTEGER NOT NULL DEFAULT 0,
      -- The lease the portal last reported for this browser. A MAC says who the
      -- customer is, not where in the shop they are: the lease is what maps the
      -- chat onto the sub-vendo (VLAN / DHCP network) that serves them.
      client_ip TEXT NOT NULL DEFAULT '',
      client_ip_at TEXT,
      last_message_at TEXT,
      last_preview TEXT NOT NULL DEFAULT '',
      unread_admin INTEGER NOT NULL DEFAULT 0,
      -- Who is answering this conversation right now: 'bot' while the support
      -- responder owns it, 'human' once an admin replies, 'paused' after a
      -- handover (the pause has a deadline so a stale thread can recover).
      ai_state TEXT NOT NULL DEFAULT 'bot',
      -- The operator can switch the responder off per conversation without
      -- taking the thread over themselves.
      ai_enabled INTEGER NOT NULL DEFAULT 1,
      ai_paused_until TEXT,
      ai_turns INTEGER NOT NULL DEFAULT 0,
      ai_summary TEXT NOT NULL DEFAULT '',
      ai_last_at TEXT,
      -- Bumped when the responder asks the customer to look at the coin slot:
      -- the open portal page polls this and re-checks the slot right away.
      coin_refresh INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(mac, router_id)
    );

    CREATE INDEX IF NOT EXISTS idx_chat_threads_last ON chat_threads(last_message_at DESC);

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id INTEGER NOT NULL,
      -- 'user' (customer portal), 'admin' (staff) or 'bot' (support responder).
      sender TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      image_path TEXT NOT NULL DEFAULT '',
      read_by_admin INTEGER NOT NULL DEFAULT 0,
      read_by_user INTEGER NOT NULL DEFAULT 0,
      -- JSON kept beside the message: which self-service fix the responder ran
      -- (or why its answer was withheld). Admin tooling only.
      meta TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (thread_id) REFERENCES chat_threads(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_chat_messages_thread ON chat_messages(thread_id, id);

    -- A REPORT TICKET: the unit of work behind a hand-over.
    --
    -- A hand-off used to pause the thread for 30 minutes with nothing written
    -- down, so nobody could say what was asked, what was done or whether it was
    -- ever answered. A ticket is that record: it is opened by the responder (or
    -- by an admin taking a phone call), it is what the customer is answered
    -- with, and every status change is spoken back into the thread.
    --
    -- A conversation may carry more than one active report: the responder
    -- asks the customer first, and only a confirmed NEW problem opens a
    -- second one. The responder itself still keeps the automatic hand-off on
    -- the report that is already open.
    CREATE TABLE IF NOT EXISTS support_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id INTEGER NOT NULL,
      router_id INTEGER NOT NULL DEFAULT 0,
      mac TEXT NOT NULL DEFAULT '',
      client_ip TEXT NOT NULL DEFAULT '',
      vendo_device_id INTEGER NOT NULL DEFAULT 0,
      vendo_name TEXT NOT NULL DEFAULT '',
      -- Short reason, admin-facing.
      subject TEXT NOT NULL DEFAULT '',
      -- What the customer asked, plus every later message they sent while the
      -- report was open (the admin reads this instead of scrolling the chat).
      summary TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'other',
      priority TEXT NOT NULL DEFAULT 'normal',
      -- open | working | waiting_customer | resolved | closed
      status TEXT NOT NULL DEFAULT 'open',
      resolution TEXT NOT NULL DEFAULT '',
      opened_by TEXT NOT NULL DEFAULT 'bot',
      assigned_to TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT,
      -- The report this one continues, when a customer writes again after a
      -- resolution: the same conversation, a new piece of work.
      reopened_from INTEGER NOT NULL DEFAULT 0,
      -- While the responder has asked "is this still report #N, or a new
      -- problem?" the customer's message waits here instead of being added to
      -- the report by itself. It is filed only when they answer.
      awaiting_link INTEGER NOT NULL DEFAULT 0,
      pending_text TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (thread_id) REFERENCES chat_threads(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS support_ticket_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      from_status TEXT NOT NULL DEFAULT '',
      to_status TEXT NOT NULL DEFAULT '',
      -- bot | admin:<username> | system
      actor TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (ticket_id) REFERENCES support_tickets(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON support_tickets(status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_support_tickets_thread ON support_tickets(thread_id, status);

    -- The old rule was "one open report per conversation", enforced by a
    -- partial unique index. The customer is now asked whether a new message
    -- belongs to the open report or is a separate problem, and answering "new"
    -- opens a second report - so the index has to go. The responder still
    -- keeps the automatic path on a single report, and the cap in
    -- openTicketForThread() stops one conversation from piling them up.
    DROP INDEX IF EXISTS idx_support_tickets_open;

    -- Audit trail of every action the support responder took on a device. It is
    -- also the rate-limit ledger: the hourly caps are counted from here, so a
    -- restart cannot hand a customer a fresh allowance.
    CREATE TABLE IF NOT EXISTS support_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id INTEGER NOT NULL,
      router_id INTEGER NOT NULL DEFAULT 0,
      mac TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      ok INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_support_actions_thread ON support_actions(thread_id, created_at DESC);

    -- The shop's own answers, edited in Panel Settings. The responder is given
    -- the few articles that match the customer's words and told to answer from
    -- them, so replies match this shop instead of generic internet advice.
    CREATE TABLE IF NOT EXISTS support_kb (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL UNIQUE,
      keywords TEXT NOT NULL DEFAULT '',
      answer TEXT NOT NULL DEFAULT '',
      lang TEXT NOT NULL DEFAULT 'auto',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    /*
     * ---- Customer wallet -----------------------------------------------------
     * Money is stored as INTEGER centavos (1 peso = 100) everywhere in the
     * database: REAL pesos drift once they are added and subtracted, and a
     * wallet holds real money. Only the API speaks pesos.
     */
    CREATE TABLE IF NOT EXISTS wallet_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      pin_hash TEXT NOT NULL DEFAULT '',
      full_name TEXT NOT NULL DEFAULT '',
      mobile TEXT NOT NULL DEFAULT '',
      balance_centavos INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      verified INTEGER NOT NULL DEFAULT 1,
      token_epoch INTEGER NOT NULL DEFAULT 0,
      registered_mac TEXT NOT NULL DEFAULT '',
      registered_router_id INTEGER NOT NULL DEFAULT 0,
      last_mac TEXT NOT NULL DEFAULT '',
      failed_logins INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_login_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Append-only ledger: a row is never edited or deleted, corrections are new
    -- rows, so balance_centavos can always be re-derived by summing the ledger.
    -- reference is UNIQUE, which is what makes a retried coin claim idempotent.
    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      amount_centavos INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      minutes INTEGER NOT NULL DEFAULT 0,
      mac_address TEXT NOT NULL DEFAULT '',
      device_id INTEGER,
      device_name TEXT NOT NULL DEFAULT '',
      reference TEXT NOT NULL UNIQUE,
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT 'portal',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (account_id) REFERENCES wallet_accounts(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_wallet_tx_account ON wallet_transactions(account_id, id DESC);

    -- A coin top-up in flight. The code doubles as the coin machine's active
    -- voucher key, so the machine itself only ever settles a session once.
    -- open -> settled (coins read from the machine) -> credited (ledger row).
    -- A crash between settled and credited is recovered by re-reading the
    -- stored coins instead of asking the machine again (its counter is gone).
    CREATE TABLE IF NOT EXISTS wallet_topup_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      account_id INTEGER NOT NULL,
      device_id INTEGER NOT NULL,
      device_ip TEXT NOT NULL,
      device_name TEXT NOT NULL DEFAULT '',
      router_id INTEGER NOT NULL DEFAULT 0,
      client_mac TEXT NOT NULL DEFAULT '',
      coins INTEGER NOT NULL DEFAULT 0,
      -- How the coins are collected: 'machine' posts to the vendo's own web
      -- server (JuanFi), 'panel' polls the panel-held AirCoins session. The
      -- panel session id is what the two records are matched by later.
      mode TEXT NOT NULL DEFAULT 'machine',
      panel_session_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      cleanup_needed INTEGER NOT NULL DEFAULT 0,
      cleanup_error TEXT NOT NULL DEFAULT '',
      tx_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      settled_at TEXT,
      FOREIGN KEY (account_id) REFERENCES wallet_accounts(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_wallet_topup_account ON wallet_topup_sessions(account_id, status);

    -- Devices an account has signed in on. Password restore is only honoured
    -- from one of these, because the code is delivered into that device's own
    -- portal chat - a stranger typing someone's email gets nothing.
    CREATE TABLE IF NOT EXISTS wallet_devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL,
      mac TEXT NOT NULL,
      router_id INTEGER NOT NULL DEFAULT 0,
      hostname TEXT NOT NULL DEFAULT '',
      first_seen TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(account_id, mac),
      FOREIGN KEY (account_id) REFERENCES wallet_accounts(id) ON DELETE CASCADE
    );

    -- One-shot restore codes. Only the SHA-256 is stored, so a database dump
    -- cannot be used to take over an account.
    CREATE TABLE IF NOT EXISTS wallet_auth_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'reset',
      code_hash TEXT NOT NULL,
      device_mac TEXT NOT NULL DEFAULT '',
      used_at TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (account_id) REFERENCES wallet_accounts(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_wallet_codes_account ON wallet_auth_codes(account_id, purpose);

    CREATE TABLE IF NOT EXISTS wallet_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 1,
      -- A coin machine counts pulses; its rate table is priced in pesos, so the
      -- number it reports as totalCoin is a peso figure. Kept configurable for
      -- machines wired to a different denomination.
      coin_value_centavos INTEGER NOT NULL DEFAULT 100,
      min_topup_centavos INTEGER NOT NULL DEFAULT 100,
      max_topup_centavos INTEGER NOT NULL DEFAULT 500000,
      min_convert_centavos INTEGER NOT NULL DEFAULT 100,
      daily_convert_centavos INTEGER NOT NULL DEFAULT 0,
      require_verification INTEGER NOT NULL DEFAULT 0,
      topup_validity_min INTEGER NOT NULL DEFAULT 15,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- ============================================================
    -- PPPoE subscription billing
    -- ============================================================

    -- One row per RouterOS '/interface pppoe-server server' entry. The panel
    -- keeps the definition locally so the list still renders when the router is
    -- unreachable, and mikrotik_id holds the RouterOS .id of the last sync.
    CREATE TABLE IF NOT EXISTS pppoe_servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      interface TEXT NOT NULL,
      service_name TEXT NOT NULL DEFAULT '',
      default_profile TEXT NOT NULL DEFAULT 'default',
      authentication TEXT NOT NULL DEFAULT 'pap,chap,mschap1,mschap2',
      one_session_per_host INTEGER NOT NULL DEFAULT 1,
      max_sessions INTEGER NOT NULL DEFAULT 0,
      max_mtu INTEGER NOT NULL DEFAULT 1480,
      max_mru INTEGER NOT NULL DEFAULT 1480,
      keepalive_timeout TEXT NOT NULL DEFAULT '10',
      disabled INTEGER NOT NULL DEFAULT 0,
      comment TEXT,
      mikrotik_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(router_id, name),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    -- A monthly plan IS a PPP profile plus a price: paying moves the subscriber
    -- onto pppoe_profile, not paying moves them to the cut-off profile.
    -- What a plan deliberately does NOT carry is the billing model: whether an
    -- account is postpaid or prepaid belongs to the subscriber, not to the price.
    CREATE TABLE IF NOT EXISTS billing_plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      price REAL NOT NULL DEFAULT 0,
      cycle_days INTEGER NOT NULL DEFAULT 30,
      currency TEXT NOT NULL DEFAULT 'PHP',
      pppoe_profile TEXT NOT NULL,
      description TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(router_id, name),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    -- Per router because profiles are router objects. cutoff_day is the day of
    -- the month every bill on this router is due, so the whole book is collected
    -- on one date instead of scattered per install date.
    CREATE TABLE IF NOT EXISTS billing_settings (
      router_id INTEGER PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      cutoff_day INTEGER NOT NULL DEFAULT 1,
      grace_days INTEGER NOT NULL DEFAULT 3,
      expiry_time TEXT NOT NULL DEFAULT '00:00',
      non_payment_profile TEXT NOT NULL DEFAULT 'non-payment',
      default_plan_id INTEGER,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Append-only money record. due_before/due_after make a collection audit
    -- possible without trusting the customer row's current state.
    CREATE TABLE IF NOT EXISTS ppp_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      customer_id INTEGER NOT NULL,
      plan_id INTEGER,
      amount REAL NOT NULL DEFAULT 0,
      cycle_days INTEGER NOT NULL DEFAULT 30,
      payment_method TEXT NOT NULL DEFAULT 'cash',
      reference TEXT,
      due_before TEXT,
      due_after TEXT NOT NULL,
      recorded_by TEXT NOT NULL DEFAULT '',
      note TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_ppp_payments_customer ON ppp_payments(customer_id, created_at);

    -- Pisonet: a Windows desktop is sold minutes at a time, so the panel, not the
    -- hotspot session, owns the countdown. The machine is left bypassed on the
    -- router (it never has to log in) and the agent on the PC is what locks it.
    CREATE TABLE IF NOT EXISTS cafe_settings (
      router_id INTEGER PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'PHP',
      rate_list TEXT NOT NULL DEFAULT '',
      default_minutes INTEGER NOT NULL DEFAULT 60,
      admin_password_hash TEXT NOT NULL DEFAULT '',
      pause_on_admin INTEGER NOT NULL DEFAULT 1,
      -- A coin acceptor on the PC drops pulses into the agent, which forwards
      -- them here. coin_value is what one pulse is worth; coin_minutes is the
      -- minutes bought per peso and 0 means "derive it from rate_list", so a shop
      -- that never touches these still gets the linear rate off its price list.
      coin_value REAL NOT NULL DEFAULT 1,
      coin_minutes INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS cafe_machines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      mac_address TEXT NOT NULL DEFAULT '',
      ip_address TEXT NOT NULL DEFAULT '',
      hostname TEXT NOT NULL DEFAULT '',
      device_id INTEGER,
      token TEXT NOT NULL DEFAULT '',
      -- 'client' is a paying customer sitting in front of the lock screen, 'admin'
      -- is the shop owner who unlocked the machine to service it.
      mode TEXT NOT NULL DEFAULT 'client',
      -- expires_at is the whole truth about the paid time: a deadline in UTC.
      -- Extending a running session pushes it out, and while an admin has the
      -- machine unlocked paused_at holds the instant the meter stopped so the
      -- remaining time survives being handed to the shop owner and back.
      expires_at TEXT,
      paused_at TEXT,
      running INTEGER NOT NULL DEFAULT 0,
      agent_version TEXT NOT NULL DEFAULT '',
      boot_id TEXT NOT NULL DEFAULT '',
      -- The highest coin sequence the panel has counted for this machine, so an
      -- agent that kept the pulses through a network outage can replay them and a
      -- retry of an already-counted coin is a no-op.
      last_coin_seq INTEGER NOT NULL DEFAULT 0,
      last_seen TEXT,
      unlocked_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_cafe_machines_mac ON cafe_machines(router_id, mac_address) WHERE mac_address <> '';
    CREATE INDEX IF NOT EXISTS idx_cafe_machines_token ON cafe_machines(token);

    -- Beacons from an agent that is installed but has not been added to the shop
    -- yet. This is how the Add dialog can say "the app is already on this PC".
    CREATE TABLE IF NOT EXISTS cafe_candidates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hostname TEXT NOT NULL,
      ip_address TEXT NOT NULL DEFAULT '',
      mac_address TEXT NOT NULL DEFAULT '',
      agent_version TEXT NOT NULL DEFAULT '',
      first_seen TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen TEXT NOT NULL DEFAULT (datetime('now')),
      added INTEGER NOT NULL DEFAULT 0
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_cafe_candidates_host ON cafe_candidates(hostname, ip_address);

    -- One row per sold minute block: what started it, what extended it, what
    -- locked it. The sales report reads this.
    CREATE TABLE IF NOT EXISTS cafe_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      machine_id INTEGER NOT NULL,
      event TEXT NOT NULL,
      minutes INTEGER NOT NULL DEFAULT 0,
      amount REAL NOT NULL DEFAULT 0,
      detail TEXT,
      operator TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_cafe_sessions_machine ON cafe_sessions(machine_id, created_at);
  `);

  // The coin slot arrived after the pisonet page did, so an existing box has the
  // columns added instead of its tables recreated.
  const cafeSettingsColumns = db.prepare("PRAGMA table_info('cafe_settings')").all() as any[];
  if (!cafeSettingsColumns.some((c: any) => c.name === 'coin_value')) {
    db.exec('ALTER TABLE cafe_settings ADD COLUMN coin_value REAL NOT NULL DEFAULT 1');
  }
  if (!cafeSettingsColumns.some((c: any) => c.name === 'coin_minutes')) {
    db.exec('ALTER TABLE cafe_settings ADD COLUMN coin_minutes INTEGER NOT NULL DEFAULT 0');
  }
  const cafeMachineColumns = db.prepare("PRAGMA table_info('cafe_machines')").all() as any[];
  if (!cafeMachineColumns.some((c: any) => c.name === 'last_coin_seq')) {
    db.exec('ALTER TABLE cafe_machines ADD COLUMN last_coin_seq INTEGER NOT NULL DEFAULT 0');
  }

  const columns = db.prepare("PRAGMA table_info('routers')").all() as any[];
  if (!columns.some((c: any) => c.name === 'use_rest_api')) {
    db.exec("ALTER TABLE routers ADD COLUMN use_rest_api INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.some((c: any) => c.name === 'auth_mode')) {
    db.exec("ALTER TABLE routers ADD COLUMN auth_mode TEXT NOT NULL DEFAULT 'api'");
  }
  if (!columns.some((c: any) => c.name === 'portal_mode')) {
    db.exec("ALTER TABLE routers ADD COLUMN portal_mode TEXT NOT NULL DEFAULT 'mikrotik'");
  }
  if (!columns.some((c: any) => c.name === 'radius_local_users')) {
    // 0 = PURE RADIUS (never touch the router's local user list),
    // 1 = HYBRID (reuse/refresh an existing local user as a fallback).
    db.exec("ALTER TABLE routers ADD COLUMN radius_local_users INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.some((c: any) => c.name === 'panel_url')) {
    db.exec("ALTER TABLE routers ADD COLUMN panel_url TEXT NOT NULL DEFAULT ''");
  }
  // Migrate old portal_mode values to new values
  db.exec("UPDATE routers SET portal_mode = 'mikrotik' WHERE portal_mode IN ('local', 'radius')");

  // A wallet top-up can be collected two ways, and older rows are all the
  // first: the phone posts to the vendo's own web server (JuanFi), or it polls
  // a panel-held AirCoins session (that board serves no page at all).
  const topupCols = db.prepare("PRAGMA table_info('wallet_topup_sessions')").all() as any[];
  if (topupCols.length && !topupCols.some((c: any) => c.name === 'mode')) {
    db.exec("ALTER TABLE wallet_topup_sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'machine'");
  }
  if (topupCols.length && !topupCols.some((c: any) => c.name === 'panel_session_id')) {
    db.exec("ALTER TABLE wallet_topup_sessions ADD COLUMN panel_session_id TEXT NOT NULL DEFAULT ''");
  }

  // A coin slot pays a customer's feed batch by batch. An earlier build wrote
  // one row per batch; the slot now keeps one row per transaction, moved forward
  // to the feed's totals. Everything below brings an existing ledger in line: it
  // gains the transaction id, and the batches still sitting in it are folded into
  // the single sale they always were.
  const saleCols = db.prepare("PRAGMA table_info('aircoins_sales')").all() as any[];
  if (saleCols.length && !saleCols.some((c: any) => c.name === 'session_id')) {
    db.exec("ALTER TABLE aircoins_sales ADD COLUMN session_id TEXT NOT NULL DEFAULT ''");
  }
  if (saleCols.length && !saleCols.some((c: any) => c.name === 'batch_coins')) {
    db.exec("ALTER TABLE aircoins_sales ADD COLUMN batch_coins INTEGER NOT NULL DEFAULT 0");
  }
  if (saleCols.length && !saleCols.some((c: any) => c.name === 'batch_minutes')) {
    db.exec("ALTER TABLE aircoins_sales ADD COLUMN batch_minutes INTEGER NOT NULL DEFAULT 0");
  }
  if (saleCols.length && !saleCols.some((c: any) => c.name === 'txn_id')) {
    db.exec("ALTER TABLE aircoins_sales ADD COLUMN txn_id TEXT NOT NULL DEFAULT ''");
  }
  if (saleCols.length && !saleCols.some((c: any) => c.name === 'claimed_at')) {
    db.exec("ALTER TABLE aircoins_sales ADD COLUMN claimed_at TEXT NOT NULL DEFAULT ''");
  }
  if (saleCols.length && !saleCols.some((c: any) => c.name === 'claimed_mac')) {
    db.exec("ALTER TABLE aircoins_sales ADD COLUMN claimed_mac TEXT NOT NULL DEFAULT ''");
  }
  if (saleCols.length && !saleCols.some((c: any) => c.name === 'claim_thread_id')) {
    db.exec('ALTER TABLE aircoins_sales ADD COLUMN claim_thread_id INTEGER NOT NULL DEFAULT 0');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_aircoins_sales_session ON aircoins_sales(session_id)');
  mergeBatchedCoinSales(db);

  // The responder now asks "same report or a new problem?" before it files a
  // customer's message, so a report carries that pending question and the text
  // it is about. Existing boxes gain the columns instead of being recreated.
  const ticketCols = db.prepare("PRAGMA table_info('support_tickets')").all() as any[];
  if (ticketCols.length && !ticketCols.some((c: any) => c.name === 'awaiting_link')) {
    db.exec('ALTER TABLE support_tickets ADD COLUMN awaiting_link INTEGER NOT NULL DEFAULT 0');
  }
  if (ticketCols.length && !ticketCols.some((c: any) => c.name === 'pending_text')) {
    db.exec("ALTER TABLE support_tickets ADD COLUMN pending_text TEXT NOT NULL DEFAULT ''");
  }

  // The coin checklist nudges the customer's own portal page to re-check the
  // slot (see services/coinTroubleshooting.ts). Existing boxes gain the counter.
  const threadCols = db.prepare("PRAGMA table_info('chat_threads')").all() as any[];
  if (threadCols.length && !threadCols.some((c: any) => c.name === 'coin_refresh')) {
    db.exec('ALTER TABLE chat_threads ADD COLUMN coin_refresh INTEGER NOT NULL DEFAULT 0');
  }

  const payCols = db.prepare("PRAGMA table_info('payment_settings')").all() as any[];
  if (payCols.length && !payCols.some((c: any) => c.name === 'methods')) {
    db.exec("ALTER TABLE payment_settings ADD COLUMN methods TEXT NOT NULL DEFAULT 'qrph'");
  }
  if (payCols.length && !payCols.some((c: any) => c.name === 'button_label')) {
    db.exec("ALTER TABLE payment_settings ADD COLUMN button_label TEXT NOT NULL DEFAULT 'PAY GCASH'");
  }

  const sysCols = db.prepare("PRAGMA table_info('system_settings')").all() as any[];
  if (!sysCols.some((c: any) => c.name === 'company_name')) {
    db.exec("ALTER TABLE system_settings ADD COLUMN company_name TEXT NOT NULL DEFAULT 'MikroTik'");
  }
  if (!sysCols.some((c: any) => c.name === 'logo_path')) {
    db.exec("ALTER TABLE system_settings ADD COLUMN logo_path TEXT NOT NULL DEFAULT ''");
  }
  // The picture at the top of the customer portal, uploaded on Portal > Banner
  // Uploader. Empty means "use the artwork shipped in public/assets/MainPic.PNG".
  if (!sysCols.some((c: any) => c.name === 'portal_banner')) {
    db.exec("ALTER TABLE system_settings ADD COLUMN portal_banner TEXT NOT NULL DEFAULT ''");
  }
  // Coin sounds for the customer portal, uploaded on Portal > Sounds. Empty
  // means "use the sound shipped in hotspot/assets", never "play nothing".
  if (!sysCols.some((c: any) => c.name === 'insert_coin_sound')) {
    db.exec("ALTER TABLE system_settings ADD COLUMN insert_coin_sound TEXT NOT NULL DEFAULT ''");
  }
  if (!sysCols.some((c: any) => c.name === 'coin_drop_sound')) {
    db.exec("ALTER TABLE system_settings ADD COLUMN coin_drop_sound TEXT NOT NULL DEFAULT ''");
  }
  // Free-trial offer shown as the portal TRIAL button (tracked via RADIUS/coin
  // account path). On by default: the operator can turn it off per shop.
  if (!sysCols.some((c: any) => c.name === 'trial_enabled')) {
    db.exec("ALTER TABLE system_settings ADD COLUMN trial_enabled INTEGER NOT NULL DEFAULT 1");
  }
  if (!sysCols.some((c: any) => c.name === 'trial_minutes')) {
    db.exec("ALTER TABLE system_settings ADD COLUMN trial_minutes INTEGER NOT NULL DEFAULT 15");
  }
  // Freeze a customer's paid time when their device drops off the hotspot
  // (RADIUS > Session Settings). Off by default: pausing on every brief Wi-Fi
  // drop changes how billing behaves, so the operator opts in.
  if (!sysCols.some((c: any) => c.name === 'auto_pause_offline')) {
    db.exec("ALTER TABLE system_settings ADD COLUMN auto_pause_offline INTEGER NOT NULL DEFAULT 0");
  }
  // The trial length is the operator's call (Panel Settings). Only absurd
  // values are healed here: one day is the most the field accepts
  // (MAX_TRIAL_MINUTES in services/trial.ts), so a typo cannot hand out a week
  // of free internet.
  db.exec('UPDATE system_settings SET trial_minutes = 1440 WHERE trial_minutes > 1440');
  db.exec('UPDATE system_settings SET trial_minutes = 15 WHERE trial_minutes IS NULL OR trial_minutes < 1');

  // Support responder policy columns, for databases created before it existed.
  if (!sysCols.some((c: any) => c.name === 'ai_support_enabled')) {
    db.exec('ALTER TABLE system_settings ADD COLUMN ai_support_enabled INTEGER NOT NULL DEFAULT 0');
  }
  if (!sysCols.some((c: any) => c.name === 'ai_support_model')) {
    db.exec("ALTER TABLE system_settings ADD COLUMN ai_support_model TEXT NOT NULL DEFAULT 'gemini-2.5-flash'");
  }
  if (!sysCols.some((c: any) => c.name === 'ai_support_language')) {
    db.exec("ALTER TABLE system_settings ADD COLUMN ai_support_language TEXT NOT NULL DEFAULT 'auto'");
  }
  if (!sysCols.some((c: any) => c.name === 'ai_support_autofix')) {
    db.exec('ALTER TABLE system_settings ADD COLUMN ai_support_autofix INTEGER NOT NULL DEFAULT 1');
  }
  if (!sysCols.some((c: any) => c.name === 'ai_support_max_fixes_per_hour')) {
    db.exec('ALTER TABLE system_settings ADD COLUMN ai_support_max_fixes_per_hour INTEGER NOT NULL DEFAULT 3');
  }
  if (!sysCols.some((c: any) => c.name === 'gemini_api_key')) {
    db.exec("ALTER TABLE system_settings ADD COLUMN gemini_api_key TEXT NOT NULL DEFAULT ''");
  }

  const deviceCols = db.prepare("PRAGMA table_info('active_devices')").all() as any[];
  if (!deviceCols.some((c: any) => c.name === 'custom_hostname')) {
    db.exec("ALTER TABLE active_devices ADD COLUMN custom_hostname TEXT NOT NULL DEFAULT ''");
  }

  if (!deviceCols.some((c: any) => c.name === 'access_mode')) {
    db.exec("ALTER TABLE active_devices ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'normal'");
  }

  // PPP subscribers gained a monthly billing book: the plan they pay for, when
  // the next cycle is due, and what they were moved off. original_profile keeps
  // the paid plan profile while a subscriber is cut off so a payment restores
  // exactly what they had instead of guessing from the plan list.
  const pppCols = db.prepare("PRAGMA table_info('ppp_customers')").all() as any[];
  if (!pppCols.some((c: any) => c.name === 'plan_id')) {
    db.exec("ALTER TABLE ppp_customers ADD COLUMN plan_id INTEGER");
  }
  if (!pppCols.some((c: any) => c.name === 'due_date')) {
    db.exec("ALTER TABLE ppp_customers ADD COLUMN due_date TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS idx_ppp_customers_due ON ppp_customers(router_id, due_date)");
  }
  if (!pppCols.some((c: any) => c.name === 'billing_status')) {
    db.exec("ALTER TABLE ppp_customers ADD COLUMN billing_status TEXT NOT NULL DEFAULT 'unbilled'");
  }
  if (!pppCols.some((c: any) => c.name === 'original_profile')) {
    db.exec("ALTER TABLE ppp_customers ADD COLUMN original_profile TEXT");
  }
  if (!pppCols.some((c: any) => c.name === 'last_paid_at')) {
    db.exec("ALTER TABLE ppp_customers ADD COLUMN last_paid_at TEXT");
  }
  // The API has always tagged a subscriber with the side that created it, but
  // the column was only ever added to hotspot_users, so creating a PPP customer
  // through the panel died on "no column named source".
  if (!pppCols.some((c: any) => c.name === 'source')) {
    db.exec("ALTER TABLE ppp_customers ADD COLUMN source TEXT NOT NULL DEFAULT 'api'");
  }
  // A subscriber now carries the day the line went in and the exact instant
  // their paid period ends, so the panel can arm a RouterOS scheduler job per
  // account instead of only relying on the panel-side sweep.
  if (!pppCols.some((c: any) => c.name === 'install_date')) {
    db.exec("ALTER TABLE ppp_customers ADD COLUMN install_date TEXT");
  }
  if (!pppCols.some((c: any) => c.name === 'scheduled_at')) {
    db.exec("ALTER TABLE ppp_customers ADD COLUMN scheduled_at TEXT");
  }
  // How this particular account is billed, chosen when the line is sold and
  // changeable per subscriber: postpaid owes on the shared cut-off day and gets
  // the grace period, prepaid runs a real cycle from the day it paid and is cut
  // off on the due date itself. Every account that existed before this is
  // postpaid, which is exactly how it has always been billed.
  if (!pppCols.some((c: any) => c.name === 'billing_type')) {
    db.exec("ALTER TABLE ppp_customers ADD COLUMN billing_type TEXT NOT NULL DEFAULT 'postpaid'");
  }

  // The billing model briefly lived on billing_plans. It never belonged there -
  // two subscribers on the same price can be billed differently - so databases
  // created while it was there lose the column. Older SQLite builds without
  // DROP COLUMN simply leave it unused.
  const planCols = db.prepare("PRAGMA table_info('billing_plans')").all() as any[];
  if (planCols.length && planCols.some((c: any) => c.name === 'plan_type')) {
    try {
      db.exec('ALTER TABLE billing_plans DROP COLUMN plan_type');
    } catch (err) {
      console.warn('[db] could not drop billing_plans.plan_type (harmless, the column is unused):', (err as Error).message);
    }
  }

  const sessCols = db.prepare("PRAGMA table_info('radius_sessions')").all() as any[];
  if (!sessCols.some((c: any) => c.name === 'mac_address')) {
    db.exec("ALTER TABLE radius_sessions ADD COLUMN mac_address TEXT NOT NULL DEFAULT ''");
    db.exec("CREATE INDEX IF NOT EXISTS idx_radius_sessions_mac ON radius_sessions(router_id, mac_address) WHERE mac_address <> ''");
  }
  if (!sessCols.some((c: any) => c.name === 'binding_id')) {
    db.exec("ALTER TABLE radius_sessions ADD COLUMN binding_id TEXT");
  }

  const portalCols = db.prepare("PRAGMA table_info('portal_files')").all() as any[];
  if (portalCols.some((c: any) => c.name === 'name') && !portalCols.some((c: any) => c.name === 'path')) {
    db.exec("ALTER TABLE portal_files RENAME COLUMN name TO path");
  }

  const voucherCols = db.prepare("PRAGMA table_info('vouchers')").all() as any[];
  const passwordCol = voucherCols.find((c: any) => c.name === 'password');
  if (passwordCol && passwordCol.notnull === 1) {
    db.exec(`
      CREATE TABLE vouchers_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        router_id INTEGER NOT NULL,
        code TEXT NOT NULL UNIQUE,
        username TEXT NOT NULL,
        password TEXT,
        profile TEXT NOT NULL,
        duration_minutes INTEGER,
        data_limit_mb INTEGER,
        is_used INTEGER NOT NULL DEFAULT 0,
        used_at TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
      );
      INSERT INTO vouchers_new SELECT * FROM vouchers;
      DROP TABLE vouchers;
      ALTER TABLE vouchers_new RENAME TO vouchers;
      CREATE INDEX idx_vouchers_router ON vouchers(router_id);
      CREATE INDEX idx_vouchers_code ON vouchers(code);
    `);
  }

  const hotspotUserCols = db.prepare("PRAGMA table_info('hotspot_users')").all() as any[];
  if (!hotspotUserCols.some((c: any) => c.name === 'source')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN source TEXT NOT NULL DEFAULT 'api'");
    db.exec("UPDATE hotspot_users SET source = 'api' WHERE source = ''");
  }
  if (!hotspotUserCols.some((c: any) => c.name === 'radius_profile_id')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN radius_profile_id INTEGER");
  }
  if (!hotspotUserCols.some((c: any) => c.name === 'total_bytes_in')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN total_bytes_in INTEGER NOT NULL DEFAULT 0");
  }
  if (!hotspotUserCols.some((c: any) => c.name === 'total_bytes_out')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN total_bytes_out INTEGER NOT NULL DEFAULT 0");
  }
  if (!hotspotUserCols.some((c: any) => c.name === 'total_session_time')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN total_session_time INTEGER NOT NULL DEFAULT 0");
  }
  if (!hotspotUserCols.some((c: any) => c.name === 'last_login_at')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN last_login_at TEXT");
  }
  if (!hotspotUserCols.some((c: any) => c.name === 'last_logout_at')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN last_logout_at TEXT");
  }
  if (!hotspotUserCols.some((c: any) => c.name === 'first_login_at')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN first_login_at TEXT");
  }
  if (!hotspotUserCols.some((c: any) => c.name === 'expiry_at')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN expiry_at TEXT");
  }
  if (!hotspotUserCols.some((c: any) => c.name === 'price')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN price REAL NOT NULL DEFAULT 0");
  }
  if (!hotspotUserCols.some((c: any) => c.name === 'shared_users')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN shared_users INTEGER NOT NULL DEFAULT 1");
  }
  // Portal "Pause Time": the account is disabled while paused so RADIUS rejects
  // re-auth (time cannot drain), but it must stay distinguishable from a logout
  // (which also disables). The frozen balance lives in device_sessions.
  if (!hotspotUserCols.some((c: any) => c.name === 'paused')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN paused INTEGER NOT NULL DEFAULT 0");
  }
  // Distinguishes a freeze the BACKGROUND sync applied (the device simply
  // dropped off the router) from one the customer asked for. Only an
  // auto-pause is resumed automatically when the same device comes back, so a
  // customer who walked away never lands on a "paused" panel asking them to
  // tap RESUME before their time runs again.
  if (!hotspotUserCols.some((c: any) => c.name === 'paused_auto')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN paused_auto INTEGER NOT NULL DEFAULT 0");
  }
  // One-shot expired grace: marks when the 60s "reach the portal" grace was
  // granted for the CURRENT expiry cycle, so re-auth/refresh cannot farm free
  // time. A top-up pushes expiry_at past this stamp, re-arming the next cycle.
  if (!hotspotUserCols.some((c: any) => c.name === 'grace_used_at')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN grace_used_at TEXT");
  }
  // Purchase stamp for the profile's Validity Period: unused paid minutes may
  // not outlive `paid_started_at + validity_period`, and every top-up rewrites
  // the stamp so the window restarts. Absent on older accounts, which then keep
  // their unlimited window (nothing is retroactively deleted).
  if (!hotspotUserCols.some((c: any) => c.name === 'paid_started_at')) {
    db.exec("ALTER TABLE hotspot_users ADD COLUMN paid_started_at TEXT");
  }

  const voucherCols2 = db.prepare("PRAGMA table_info('vouchers')").all() as any[];
  if (!voucherCols2.some((c: any) => c.name === 'radius_profile_id')) {
    db.exec("ALTER TABLE vouchers ADD COLUMN radius_profile_id INTEGER");
  }
  if (!voucherCols2.some((c: any) => c.name === 'price')) {
    db.exec("ALTER TABLE vouchers ADD COLUMN price REAL NOT NULL DEFAULT 0");
  }
  // Old databases have used codes with no idea which phone burned them; the
  // columns are added empty and the panel falls back to the device mirror.
  if (!voucherCols2.some((c: any) => c.name === 'used_mac')) {
    db.exec("ALTER TABLE vouchers ADD COLUMN used_mac TEXT NOT NULL DEFAULT ''");
  }
  if (!voucherCols2.some((c: any) => c.name === 'used_hostname')) {
    db.exec("ALTER TABLE vouchers ADD COLUMN used_hostname TEXT NOT NULL DEFAULT ''");
  }
  // Voucher rule: pausable codes may be frozen by the customer, so their time
  // carries the deadline below; consumable codes cannot be paused and simply
  // burn until spent. Existing codes stay pausable (the behaviour they had).
  if (!voucherCols2.some((c: any) => c.name === 'voucher_rule')) {
    db.exec("ALTER TABLE vouchers ADD COLUMN voucher_rule TEXT NOT NULL DEFAULT 'pausable'");
  }
  if (!voucherCols2.some((c: any) => c.name === 'validity_minutes')) {
    db.exec("ALTER TABLE vouchers ADD COLUMN validity_minutes INTEGER NOT NULL DEFAULT 0");
  }

  // Which purchase is allowed to be frozen. Lots written before the column
  // existed are pausable, which is what every coin insert was until now.
  const timeLotCols = db.prepare("PRAGMA table_info('time_lots')").all() as any[];
  if (timeLotCols.length && !timeLotCols.some((c: any) => c.name === 'rule')) {
    db.exec("ALTER TABLE time_lots ADD COLUMN rule TEXT NOT NULL DEFAULT 'pausable'");
  }

  // Chat threads created before the panel could see WHERE a customer is have no
  // lease: older databases get the columns, their rows stay empty until the
  // portal polls again or the device mirror supplies the address.
  const chatThreadCols = db.prepare("PRAGMA table_info('chat_threads')").all() as any[];
  if (!chatThreadCols.some((c: any) => c.name === 'client_ip')) {
    db.exec("ALTER TABLE chat_threads ADD COLUMN client_ip TEXT NOT NULL DEFAULT ''");
  }
  if (!chatThreadCols.some((c: any) => c.name === 'client_ip_at')) {
    db.exec('ALTER TABLE chat_threads ADD COLUMN client_ip_at TEXT');
  }

  // Support responder state. Existing conversations start owned by the bot
  // (everything before this build was answered by an admin, so nothing changes
  // for a thread the admin is already inside: their next reply flips it to
  // 'human').
  if (!chatThreadCols.some((c: any) => c.name === 'ai_state')) {
    db.exec("ALTER TABLE chat_threads ADD COLUMN ai_state TEXT NOT NULL DEFAULT 'bot'");
  }
  if (!chatThreadCols.some((c: any) => c.name === 'ai_enabled')) {
    db.exec('ALTER TABLE chat_threads ADD COLUMN ai_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!chatThreadCols.some((c: any) => c.name === 'ai_paused_until')) {
    db.exec('ALTER TABLE chat_threads ADD COLUMN ai_paused_until TEXT');
  }
  if (!chatThreadCols.some((c: any) => c.name === 'ai_turns')) {
    db.exec('ALTER TABLE chat_threads ADD COLUMN ai_turns INTEGER NOT NULL DEFAULT 0');
  }
  if (!chatThreadCols.some((c: any) => c.name === 'ai_summary')) {
    db.exec("ALTER TABLE chat_threads ADD COLUMN ai_summary TEXT NOT NULL DEFAULT ''");
  }
  if (!chatThreadCols.some((c: any) => c.name === 'ai_last_at')) {
    db.exec('ALTER TABLE chat_threads ADD COLUMN ai_last_at TEXT');
  }

  const chatMessageCols = db.prepare("PRAGMA table_info('chat_messages')").all() as any[];
  if (chatMessageCols.length && !chatMessageCols.some((c: any) => c.name === 'meta')) {
    db.exec("ALTER TABLE chat_messages ADD COLUMN meta TEXT NOT NULL DEFAULT ''");
  }

  // Seeded once per title; an edited article keeps the operator's wording.
  const seedArticle = db.prepare(
    'INSERT OR IGNORE INTO support_kb (title, keywords, answer, lang) VALUES (?, ?, ?, ?)',
  );
  for (const article of SUPPORT_KB_SEED) {
    seedArticle.run(article.title, article.keywords, article.answer, article.lang);
  }

  const allFiles = listHotspotFiles();
  const seedStmt = db.prepare('INSERT OR IGNORE INTO portal_files (path, content) VALUES (?, ?)');
  for (const f of allFiles) {
    if (!f.editable) continue;
    const content = getPortalDefaultContent(f.path);
    if (content !== null) {
      seedStmt.run(f.path, content);
    }
  }
}

export const EDITABLE_EXTENSIONS = new Set(['.html', '.htm', '.txt', '.css', '.js', '.svg']);

export interface HotspotFile {
  path: string;
  editable: boolean;
  size: number;
}

export function listHotspotFiles(folder?: string): HotspotFile[] {
  const root = path.join(__dirname, '..', folder === 'stub' ? 'stub' : 'hotspot');
  const files: HotspotFile[] = [];
  if (!fs.existsSync(root)) return files;
  const walk = (dir: string, prefix: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        walk(path.join(dir, e.name), rel);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        const editable = EDITABLE_EXTENSIONS.has(ext);
        const stat = fs.statSync(path.join(dir, e.name));
        files.push({ path: rel, editable, size: stat.size });
      }
    }
  };
  walk(root, '');
  return files;
}

export function getPortalDefaultContent(filePath: string, folder?: string): string | null {
  const root = path.join(__dirname, '..', folder === 'stub' ? 'stub' : 'hotspot');
  const fullPath = path.join(root, filePath);
  const realRoot = path.resolve(root);
  const realFull = path.resolve(fullPath);
  if (!realFull.startsWith(realRoot + path.sep) && realFull !== realRoot) return null;
  try {
    return fs.readFileSync(realFull, 'utf8');
  } catch {
    return null;
  }
}

export function getDb(): Database.Database {
  return db;
}

export function closeDb(): void {
  db.close();
}
