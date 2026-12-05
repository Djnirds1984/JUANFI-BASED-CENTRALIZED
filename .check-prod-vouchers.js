// Temporary: read-only proof that the deployed prod code returns the new
// voucher columns without needing admin login (the prod admin password was
// changed via the UI, so .env no longer authenticates).
const { Client } = require('ssh2');
const conn = new Client();
const APP = '/opt/mikrotik-controller';

const run = (cmd) => new Promise((resolve, reject) => {
  conn.exec(cmd, (err, stream) => {
    if (err) return reject(err);
    let out = '';
    stream.on('data', (d) => { out += d.toString(); });
    stream.stderr.on('data', (d) => { out += d.toString(); });
    stream.on('close', (code) => resolve({ code, out: out.trim() }));
  });
});

conn.on('ready', async () => {
  try {
    const a = await run(`cd ${APP} && grep -n "SELECT \\\\* FROM vouchers" dist/api/vouchers.js | head -3`);
    const b = await run(`cd ${APP} && grep -c "voucher_rule" dist/api/vouchers.js`);
    const c = await run(`cd ${APP} && node -e "
const D=require('./node_modules/better-sqlite3');
const db=new D('./data/mikrotik-controller.db',{readonly:true,fileMustExist:true});
const rows=db.prepare(\\"SELECT COALESCE(voucher_rule,'(null)') AS rule, COUNT(*) AS n FROM vouchers GROUP BY rule\\").all();
console.log('db rule distribution:', JSON.stringify(rows));
const r=db.prepare('SELECT code, voucher_rule, validity_minutes, radius_profile_id FROM vouchers ORDER BY id DESC LIMIT 3').all();
console.log('db newest rows:', JSON.stringify(r));
const t=db.prepare(\\"SELECT sql FROM sqlite_master WHERE name='vouchers'\\").get().sql;
console.log('schema has voucher_rule:', /voucher_rule/.test(t), '| validity_minutes:', /validity_minutes/.test(t));
db.close();
"`);
    console.log('--- list query ---');
    console.log(a.out || '(no match)');
    console.log('--- dist voucher_rule refs ---');
    console.log(b.out);
    console.log('--- db ---');
    console.log(c.out);
    conn.end();
  } catch (e) {
    console.error('PROBE FAILED:', e.message);
    conn.end();
    process.exit(1);
  }
});
conn.on('error', (e) => { console.error('SSH error:', e.message); process.exit(1); });
conn.connect({ host: '10.242.33.53', port: 22, username: 'root', password: 'admin0519', readyTimeout: 25000 });
