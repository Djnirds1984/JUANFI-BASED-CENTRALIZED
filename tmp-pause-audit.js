// Temporary: read-only audit of paused balances + pause/resume journal trail on prod.
const { Client } = require('ssh2');
const HOST = '10.242.33.53';

const PROBE = `
const path = require('path');
const Database = require('/opt/mikrotik-controller/node_modules/better-sqlite3');
const file = process.env.DB_PATH || path.join(process.cwd(), 'data', 'mikrotik-controller.db');
const db = new Database(file, { readonly: true, fileMustExist: true });
const all = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const out = {};

out.pausedAccounts = one('SELECT COUNT(*) AS n FROM hotspot_users WHERE paused = 1');
out.pausedAuto = one('SELECT COUNT(*) AS n FROM hotspot_users WHERE paused = 1 AND paused_auto = 1');

// For every paused account: does its frozen balance still exist?
const rows = all(\`
  SELECT u.id, u.username, u.paused_auto, u.disabled, u.expiry_at, u.updated_at,
         (SELECT COUNT(*) FROM device_sessions s
           WHERE s.router_id = u.router_id
             AND (s.mac_address = LOWER(SUBSTR(u.username,1,2) || ':' || SUBSTR(u.username,3,2) || ':' || SUBSTR(u.username,5,2) || ':' || SUBSTR(u.username,7,2) || ':' || SUBSTR(u.username,9,2) || ':' || SUBSTR(u.username,11,2))
                  OR UPPER(s.username) = UPPER(u.username))) AS sessRows,
         (SELECT COALESCE(MAX(s.remaining_seconds), -1) FROM device_sessions s
           WHERE s.router_id = u.router_id
             AND (s.mac_address = LOWER(SUBSTR(u.username,1,2) || ':' || SUBSTR(u.username,3,2) || ':' || SUBSTR(u.username,5,2) || ':' || SUBSTR(u.username,7,2) || ':' || SUBSTR(u.username,9,2) || ':' || SUBSTR(u.username,11,2))
                  OR UPPER(s.username) = UPPER(u.username))) AS bestRemaining,
         (SELECT s.status FROM device_sessions s
           WHERE s.router_id = u.router_id
             AND (s.mac_address = LOWER(SUBSTR(u.username,1,2) || ':' || SUBSTR(u.username,3,2) || ':' || SUBSTR(u.username,5,2) || ':' || SUBSTR(u.username,7,2) || ':' || SUBSTR(u.username,9,2) || ':' || SUBSTR(u.username,11,2))
                  OR UPPER(s.username) = UPPER(u.username))
           ORDER BY s.last_seen DESC LIMIT 1) AS newestStatus,
         (SELECT s.last_seen FROM device_sessions s
           WHERE s.router_id = u.router_id
             AND (s.mac_address = LOWER(SUBSTR(u.username,1,2) || ':' || SUBSTR(u.username,3,2) || ':' || SUBSTR(u.username,5,2) || ':' || SUBSTR(u.username,7,2) || ':' || SUBSTR(u.username,9,2) || ':' || SUBSTR(u.username,11,2))
                  OR UPPER(s.username) = UPPER(u.username))
           ORDER BY s.last_seen DESC LIMIT 1) AS newestSeen
    FROM hotspot_users u WHERE u.paused = 1
\`);

out.pausedWithBalance = rows.filter(r => r.bestRemaining > 0).length;
out.pausedZeroBalance = rows.filter(r => r.bestRemaining === 0).length;
out.pausedNoSession = rows.filter(r => r.sessRows === 0).length;
out.pausedNoPausedRow = rows.filter(r => r.newestStatus !== 'paused').length;
out.sampleLost = rows.filter(r => r.bestRemaining <= 0).slice(0, 12);
out.sampleHeld = rows.filter(r => r.bestRemaining > 0).slice(0, 8);

// Duplicate account rows for one identity (same MAC-normalized username).
out.duplicateIdentities = all(\`
  SELECT UPPER(REPLACE(REPLACE(username, ':', ''), '-', '')) AS k, COUNT(*) AS n,
         SUM(paused) AS pausedRows
  FROM hotspot_users
  WHERE LENGTH(REPLACE(REPLACE(username, ':', ''), '-', '')) = 12
  GROUP BY k HAVING n > 1 ORDER BY n DESC LIMIT 10
\`);

// Sessions flipped to expired in the last 3 days that still had a paused account.
out.expiredRowsRecent = one("SELECT COUNT(*) AS n FROM device_sessions WHERE status = 'expired' AND remaining_seconds = 0 AND last_seen >= datetime('now','-3 days')");

console.log(JSON.stringify(out, null, 2));
db.close();
`;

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
    if (err) throw err;
    try {
      await new Promise((resolve, reject) => {
        sftp.writeFile('/tmp/tmp-pause-probe.js', PROBE, (e) => (e ? reject(e) : resolve()));
      });
      const res = await run('cd /opt/mikrotik-controller && node /tmp/tmp-pause-probe.js; rm -f /tmp/tmp-pause-probe.js');
      console.log(res.out);
      const log = await run("journalctl -u mikrotik-controller --since '3 days ago' --no-pager -o short-iso | grep -iE 'portal pause:|portal resume:|auto-pause|ai-resume|restoreSession:' | tail -60");
      console.log('---- journal ----');
      console.log(log.out || '(no pause/resume lines)');
      const counts = await run("journalctl -u mikrotik-controller --since '3 days ago' --no-pager | grep -cE 'portal pause:|auto-pause \\(offline\\)|portal resume:|ai-resume:'");
      console.log('---- journal counts ----');
      console.log(counts.out);
      conn.end();
    } catch (e) {
      console.error('AUDIT FAILED:', e.message);
      conn.end();
      process.exit(1);
    }
  });
});
conn.on('error', (e) => { console.error('SSH error:', e.message); process.exit(1); });
conn.connect({ host: HOST, port: 22, username: 'root', password: 'admin0519', readyTimeout: 20000 });
