// Temporary: deploy the current dist + portal assets to the DEV SBC.
// Backs up what it replaces, restarts the service and verifies the schema.
const fs = require('fs');
const path = require('path');
const { Client } = require('ssh2');

const HOST = process.env.DEV_HOST || '10.0.0.254';
const PASSWORD = process.env.DEV_PASSWORD || 'admin0519';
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
const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='time_lots'").get();
const cols = db.prepare("SELECT name FROM pragma_table_info('hotspot_users')").all().map(c => c.name);
const vcols = db.prepare("SELECT name FROM pragma_table_info('vouchers')").all().map(c => c.name);
const lcols = db.prepare("SELECT name FROM pragma_table_info('time_lots')").all().map(c => c.name);
console.log('time_lots table:', !!table);
console.log('paid_started_at column:', cols.includes('paid_started_at'));
console.log('vouchers.voucher_rule:', vcols.includes('voucher_rule'));
console.log('vouchers.validity_minutes:', vcols.includes('validity_minutes'));
console.log('time_lots.rule:', lcols.includes('rule'));
if (table) console.log('time_lots rows:', db.prepare('SELECT COUNT(*) AS n FROM time_lots').get().n);
db.close();
`;

conn.on('ready', () => {
  conn.sftp(async (err, sftp) => {
    if (err) { console.error('SFTP error:', err.message); process.exit(1); }
    try {
      await new Promise((resolve, reject) => {
        sftp.writeFile('/tmp/deploy-dev.tar.gz', fs.readFileSync(TARBALL), (e) => (e ? reject(e) : resolve()));
      });
      await new Promise((resolve, reject) => {
        sftp.writeFile('/tmp/dev-schema-probe.js', SCHEMA_PROBE, (e) => (e ? reject(e) : resolve()));
      });

      const deploy = await run(`
set -e
cd ${APP}
TS=$(date +%Y%m%d-%H%M%S)
BK=/opt/backup-dev-$TS
mkdir -p "$BK"
cp -a dist "$BK/dist"
mkdir -p "$BK/public/assets/js" "$BK/public/assets" "$BK/public/js" "$BK/public/css"
cp -a public/portal.html "$BK/public/portal.html"
cp -a public/assets/js/portal.js "$BK/public/assets/js/portal.js"
cp -a public/js/app.js "$BK/public/js/app.js"
cp -a public/js/api.js "$BK/public/js/api.js"
cp -a public/css/style.css "$BK/public/css/style.css"
tar -xzf /tmp/deploy-dev.tar.gz -C ${APP}
chown -R mikrotik-controller:mikrotik-controller dist public/portal.html public/assets/js/portal.js public/js/app.js public/js/api.js public/css/style.css
systemctl restart mikrotik-controller
sleep 5
echo "service=$(systemctl is-active mikrotik-controller)"
echo "http=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/)"
echo "backup=$BK"
rm -f /tmp/deploy-dev.tar.gz
`);
      console.log(deploy.out);

      const schema = await run(`node /tmp/dev-schema-probe.js; rm -f /tmp/dev-schema-probe.js`);
      console.log('--- schema ---');
      console.log(schema.out);

      const served = await run(`
echo -n "admin edit radius modal: "; curl -s http://127.0.0.1:3000/js/app.js | grep -c 'showEditRadiusVoucherModal'
echo -n "admin edit api modal: "; curl -s http://127.0.0.1:3000/js/app.js | grep -c 'showEditApiVoucherModal'
echo -n "admin edit save button: "; curl -s http://127.0.0.1:3000/js/app.js | grep -c 'Save Changes'
echo -n "admin edit used banner: "; curl -s http://127.0.0.1:3000/js/app.js | grep -c 'of its time is still running'
echo -n "admin edit locked note: "; curl -s http://127.0.0.1:3000/js/app.js | grep -c 'has already run out'
echo -n "client updateVoucher: "; curl -s http://127.0.0.1:3000/js/api.js | grep -c 'updateVoucher'
echo -n "dist used-voucher lot edit: "; grep -c 'applyVoucherEditToLots' ${APP}/dist/api/vouchers.js
echo -n "dist direct-login warning: "; grep -c 'directly at the router login' ${APP}/dist/api/vouchers.js
echo -n "dist sync advances queue: "; grep -c 'advancePurchaseQueues' ${APP}/dist/services/activeDevices.js
echo -n "dist queue module: "; grep -c 'purchase-queue' ${APP}/dist/services/purchaseQueue.js
echo -n "dist credit keeps queued: "; grep -c 'queuedSeconds' ${APP}/dist/services/timeCredit.js
echo -n "dist radius login rebuild: "; grep -c 'hasLots)(db, routerId, user.username)' ${APP}/dist/services/radiusServer.js
echo -n "dist portal queued fallback: "; grep -c 'liveSeconds)(db, routerId, effectiveUsername)' ${APP}/dist/api/portal.js
echo -n "dist per-session pause rule: "; grep -c 'hasConsumableRunning' ${APP}/dist/services/timeLots.js
echo -n "dist portal pause follows purchase: "; grep -c 'hasConsumableRunning' ${APP}/dist/api/portal.js
echo -n "dist auto-pause follows purchase: "; grep -c 'hasConsumableRunning' ${APP}/dist/services/deviceSessions.js
echo -n "portal pause note html: "; curl -s http://127.0.0.1:3000/portal.html | grep -c 'pauseNote'
echo -n "portal pause note js: "; curl -s http://127.0.0.1:3000/assets/js/portal.js | grep -c 'pauseNote'
`);
      console.log('--- served ---');
      console.log(served.out);

      const log = await run(`journalctl -u mikrotik-controller -n 25 --no-pager -o short-iso`);
      console.log('--- journal (tail) ---');
      console.log(log.out);

      conn.end();
    } catch (e) {
      console.error('DEPLOY FAILED:', e.message);
      conn.end();
      process.exit(1);
    }
  });
});
conn.on('error', (e) => { console.error('SSH error:', e.message); process.exit(1); });
conn.connect({ host: HOST, port: 22, username: 'root', password: PASSWORD, readyTimeout: 20000 });
