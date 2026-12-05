// Temporary: confirm the lot ledger is being written on the DEV SBC.
const { Client } = require('ssh2');

const HOST = process.env.DEV_HOST || '10.0.0.254';
const PASSWORD = process.env.DEV_PASSWORD || 'admin0519';
const APP = '/opt/mikrotik-controller';

const PROBE = `
const D = require('${APP}/node_modules/better-sqlite3');
const db = new D('${APP}/data/mikrotik-controller.db', { readonly: true, fileMustExist: true });
const n = db.prepare('SELECT COUNT(*) AS n FROM time_lots').get().n;
console.log('time_lots rows:', n);
if (n > 0) {
  const rows = db.prepare("SELECT id, username, txn_id, source, minutes, seconds_left, validity_seconds, state, starts_at, expires_at FROM time_lots ORDER BY id DESC LIMIT 8").all();
  for (const r of rows) console.log(JSON.stringify(r));
  const accts = db.prepare("SELECT username, expiry_at, paused FROM hotspot_users WHERE UPPER(username) IN (SELECT UPPER(username) FROM time_lots) ORDER BY updated_at DESC LIMIT 5").all();
  console.log('accounts:');
  for (const a of accts) console.log(JSON.stringify(a));
} else {
  const sales = db.prepare("SELECT id, mac, coins, minutes, status, txn_id, created_at FROM aircoins_sales ORDER BY id DESC LIMIT 5").all();
  console.log('recent sales:', JSON.stringify(sales, null, 1));
}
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
    if (err) { console.error('SFTP error:', err.message); process.exit(1); }
    try {
      await new Promise((resolve, reject) => {
        sftp.writeFile('/tmp/dev-lots-probe.js', PROBE, (e) => (e ? reject(e) : resolve()));
      });
      const res = await run(`node /tmp/dev-lots-probe.js; rm -f /tmp/dev-lots-probe.js`);
      console.log(res.out);
      const log = await run(`journalctl -u mikrotik-controller --since '5 minutes ago' --no-pager | grep -E '\\[lots\\]|mac-credit|\\[validity\\]|aircoins: vendo' | tail -20`);
      console.log('--- journal (lots/credit/validity) ---');
      console.log(log.out || '(nothing yet)');
      conn.end();
    } catch (e) {
      console.error('PROBE FAILED:', e.message);
      conn.end();
      process.exit(1);
    }
  });
});
conn.on('error', (e) => { console.error('SSH error:', e.message); process.exit(1); });
conn.connect({ host: HOST, port: 22, username: 'root', password: PASSWORD, readyTimeout: 20000 });
