// Temporary: deploy the current dist + panel assets to PRODUCTION (10.242.33.53).
// Backs up dist, the touched public files AND the database (schema migrations
// run on boot), restarts the service and verifies the schema + served files.
const fs = require('fs');
const path = require('path');
const { Client } = require('ssh2');

const HOST = process.env.PROD_HOST || '10.242.33.53';
const PASSWORD = process.env.PROD_PASSWORD || 'admin0519';
const APP = '/opt/mikrotik-controller';
const TARBALL = path.join(__dirname, '.deploy-dev.tar.gz');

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

const SCHEMA_PROBE = `
const path = require('path');
const D = require('${APP}/node_modules/better-sqlite3');
const db = new D(path.join('${APP}', 'data', 'mikrotik-controller.db'), { readonly: true, fileMustExist: true });
const vcols = db.prepare("SELECT name FROM pragma_table_info('vouchers')").all().map(c => c.name);
const lcols = db.prepare("SELECT name FROM pragma_table_info('time_lots')").all().map(c => c.name);
console.log('vouchers.voucher_rule:', vcols.includes('voucher_rule'));
console.log('vouchers.validity_minutes:', vcols.includes('validity_minutes'));
console.log('time_lots.rule:', lcols.includes('rule'));
console.log('vouchers rows:', db.prepare('SELECT COUNT(*) AS n FROM vouchers').get().n);
console.log('time_lots rows:', db.prepare('SELECT COUNT(*) AS n FROM time_lots').get().n);
db.close();
`;

conn.on('ready', () => {
  conn.sftp(async (err, sftp) => {
    if (err) { console.error('SFTP error:', err.message); process.exit(1); }
    try {
      await new Promise((resolve, reject) => {
        sftp.writeFile('/tmp/deploy-prod.tar.gz', fs.readFileSync(TARBALL), (e) => (e ? reject(e) : resolve()));
      });
      await new Promise((resolve, reject) => {
        sftp.writeFile('/tmp/prod-schema-probe.js', SCHEMA_PROBE, (e) => (e ? reject(e) : resolve()));
      });

      const deploy = await run(`
set -e
cd ${APP}
TS=$(date +%Y%m%d-%H%M%S)
BK=/opt/backup-prod-$TS
mkdir -p "$BK" "$BK/public/assets/js" "$BK/public/js" "$BK/public/css" "$BK/data"
cp -a dist "$BK/dist"
cp -a public/portal.html "$BK/public/portal.html" 2>/dev/null || true
cp -a public/assets/js/portal.js "$BK/public/assets/js/portal.js" 2>/dev/null || true
cp -a public/js/app.js "$BK/public/js/app.js" 2>/dev/null || true
cp -a public/css/style.css "$BK/public/css/style.css" 2>/dev/null || true
# Schema migrations run on boot: keep the database (and its WAL) restorable.
cp -a data/mikrotik-controller.db "$BK/data/" 2>/dev/null || true
cp -a data/mikrotik-controller.db-wal "$BK/data/" 2>/dev/null || true
cp -a data/mikrotik-controller.db-shm "$BK/data/" 2>/dev/null || true
tar -xzf /tmp/deploy-prod.tar.gz -C ${APP}
chown -R mikrotik-controller:mikrotik-controller dist public/portal.html public/assets/js/portal.js public/js/app.js public/css/style.css
systemctl restart mikrotik-controller
sleep 6
echo "service=$(systemctl is-active mikrotik-controller)"
echo "http=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/)"
echo "backup=$BK"
rm -f /tmp/deploy-prod.tar.gz
`);

      const schema = await run(`node /tmp/prod-schema-probe.js; rm -f /tmp/prod-schema-probe.js`);
      const served = await run(`
echo -n "admin voucherRule select: "; curl -s http://127.0.0.1:3000/js/app.js | grep -c 'name="voucherRule"'
echo -n "admin Rule column: "; curl -s http://127.0.0.1:3000/js/app.js | grep -c '<th>Rule</th>'
echo -n "css rule badges: "; curl -s http://127.0.0.1:3000/css/style.css | grep -c 'voucher-consumable'
echo -n "portal canPause: "; curl -s http://127.0.0.1:3000/assets/js/portal.js | grep -c 'canPauseSession'
echo -n "dist has hasConsumableTime: "; grep -c 'hasConsumableTime' ${APP}/dist/services/timeLots.js
echo -n "dist vouchers rule: "; grep -c 'voucher_rule' ${APP}/dist/api/vouchers.js
`);
      const log = await run(`journalctl -u mikrotik-controller -n 14 --no-pager -o short-iso`);

      console.log(deploy.out);
      console.log('--- schema ---');
      console.log(schema.out);
      console.log('--- served ---');
      console.log(served.out);
      console.log('--- journal (tail) ---');
      console.log(log.out);

      if (!/service=active/.test(deploy.out) || !/http=200/.test(deploy.out)) {
        console.error('PROD NOT HEALTHY');
        conn.end();
        process.exit(1);
      }
      conn.end();
    } catch (e) {
      console.error('DEPLOY FAILED:', e.message);
      conn.end();
      process.exit(1);
    }
  });
});
conn.on('error', (e) => { console.error('SSH error:', e.message); process.exit(1); });
conn.connect({ host: HOST, port: 22, username: 'root', password: PASSWORD, readyTimeout: 25000 });
