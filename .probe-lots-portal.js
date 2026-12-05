// Temporary: why does the dev portal not show the per-purchase lot list?
const { Client } = require('ssh2');

const HOST = process.env.DEV_HOST || '10.0.0.254';
const PASSWORD = process.env.DEV_PASSWORD || 'admin0519';
const APP = '/opt/mikrotik-controller';

const DB_PROBE = `
const D = require('${APP}/node_modules/better-sqlite3');
const db = new D('${APP}/data/mikrotik-controller.db', { readonly: true, fileMustExist: true });
console.log('lots total:', db.prepare('SELECT COUNT(*) AS n FROM time_lots').get().n);
for (const r of db.prepare("SELECT id, username, txn_id, source, minutes, seconds_left, state, starts_at, expires_at, created_at FROM time_lots ORDER BY id DESC LIMIT 10").all()) console.log('LOT', JSON.stringify(r));
console.log('--- hotspot_users (recent) ---');
for (const r of db.prepare("SELECT id, username, expiry_at, paused, paused_auto, disabled, updated_at FROM hotspot_users ORDER BY updated_at DESC LIMIT 8").all()) console.log('USR', JSON.stringify(r));
console.log('--- device_sessions (recent) ---');
for (const r of db.prepare("SELECT id, mac_address, username, remaining_seconds, status, last_seen FROM device_sessions ORDER BY last_seen DESC LIMIT 8").all()) console.log('SES', JSON.stringify(r));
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
        sftp.writeFile('/tmp/db-probe.js', DB_PROBE, (e) => (e ? reject(e) : resolve()));
      });
      const dbRes = await run(`node /tmp/db-probe.js; rm -f /tmp/db-probe.js`);
      console.log('=== DB ===');
      console.log(dbRes.out);

      const files = await run(`
echo '--- deployed files ---'
ls -l --time-style=+%F_%T ${APP}/public/portal.html ${APP}/public/assets/js/portal.js
echo -n 'portal.html lotsPanel: '; grep -c 'lotsPanel' ${APP}/public/portal.html || true
echo -n 'portal.js renderLots: '; grep -c 'renderLots' ${APP}/public/assets/js/portal.js || true
echo '--- served over http ---'
echo -n 'GET / lotsPanel: '; curl -s http://127.0.0.1:3000/ | grep -c 'lotsPanel' || true
echo -n 'GET /assets/js/portal.js renderLots: '; curl -s http://127.0.0.1:3000/assets/js/portal.js | grep -c 'renderLots' || true
`);
      console.log('=== FILES ===');
      console.log(files.out);

      const session = await run(`
echo '--- /api/portal/check-session 4C:34:88:A4:31:ED ---'
curl -s 'http://127.0.0.1:3000/api/portal/check-session?mac=4C%3A34%3A88%3AA4%3A31%3AED&ip=10.0.0.10&routerId=1' | head -c 2500
echo
echo '--- portal.js: which script tag does portal.html load? ---'
grep -o 'src="[^"]*portal[^"]*"' ${APP}/public/portal.html
echo '--- deployed portal.js mtime + size ---'
ls -l ${APP}/public/assets/js/portal.js
`);
      console.log('=== CHECK-SESSION ===');
      console.log(session.out);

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
