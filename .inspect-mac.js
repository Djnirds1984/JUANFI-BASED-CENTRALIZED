// Temporary, read-only: what the portal is looking at for one device on dev.
const { Client } = require('ssh2');
const HOST = process.env.DEV_HOST || '10.0.0.254';
const PASSWORD = process.env.DEV_PASSWORD || 'admin0519';
const APP = '/opt/mikrotik-controller';
const MAC = process.argv[2] || '4C3488A431ED';

const PROBE = [
  "const path = require('path');",
  "const Database = require(path.join('" + APP + "', 'node_modules', 'better-sqlite3'));",
  "const db = new Database(path.join('" + APP + "', 'data', 'mikrotik-controller.db'), { readonly: true });",
  "const MAC = '" + MAC + "';",
  'const ID = "UPPER(REPLACE(REPLACE(username, \':\', \'\'), \'-\', \'\')) = ?";',
  'const R = 1;',
  "const show = (title, rows) => { console.log('--- ' + title + ' ---'); console.table(rows); };",
  "show('hotspot_users', db.prepare(",
  '  "SELECT id, username, expiry_at, paused, disabled, paid_started_at, source " +',
  '  "FROM hotspot_users WHERE router_id = ? AND " + ID).all(R, MAC));',
  "show('time_lots', db.prepare(",
  '  "SELECT id, username, txn_id, source, COALESCE(rule,\'pausable\') AS rule, minutes, seconds_left, " +',
  '  "validity_seconds, state, starts_at, expires_at, created_at " +',
  '  "FROM time_lots WHERE router_id = ? AND " + ID + " ORDER BY id").all(R, MAC));',
  "show('device_sessions', db.prepare(",
  '  "SELECT id, mac_address, username, status, total_seconds, remaining_seconds, is_online, last_seen " +',
  '  "FROM device_sessions WHERE router_id = ? AND " + ID + " ORDER BY id").all(R, MAC));',
  "show('device_macs', db.prepare(",
  '  "SELECT * FROM device_macs WHERE REPLACE(REPLACE(UPPER(mac_address), \':\', \'\'), \'-\', \'\') = ?").all(MAC));',
  "show('active_devices', db.prepare(",
  '  "SELECT mac_address, user, uptime, session_time_left, status, last_seen FROM active_devices " +',
  '  "WHERE router_id = ? AND REPLACE(REPLACE(LOWER(mac_address), \':\', \'\'), \'-\', \'\') = ?").all(R, MAC.toLowerCase()));',
  'db.close();',
].join('\n');

const conn = new Client();
const run = (cmd) => new Promise((resolve, reject) => {
  conn.exec(cmd, (err, stream) => {
    if (err) return reject(err);
    let out = '';
    stream.on('data', (d) => { out += d.toString(); });
    stream.stderr.on('data', (d) => { out += d.toString(); });
    stream.on('close', (code) => resolve({ code, out: out.trim() }));
  });
});

conn.on('ready', () => {
  conn.sftp(async (err, sftp) => {
    if (err) { console.error('SFTP error:', err.message); process.exit(1); }
    try {
      await new Promise((resolve, reject) => {
        sftp.writeFile('/tmp/inspect-mac.js', PROBE, (e) => (e ? reject(e) : resolve()));
      });
      const out = await run('node /tmp/inspect-mac.js; rm -f /tmp/inspect-mac.js');
      console.log(out.out);
      conn.end();
    } catch (e) {
      console.error('INSPECT FAILED:', e.message);
      conn.end();
      process.exit(1);
    }
  });
});
conn.on('error', (e) => { console.error('SSH error:', e.message); process.exit(1); });
conn.connect({ host: HOST, port: 22, username: 'root', password: PASSWORD, readyTimeout: 20000 });
