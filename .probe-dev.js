// Temporary: read-only layout probe of the DEV SBC before deploying.
const { Client } = require('ssh2');

const HOST = process.env.DEV_HOST || '10.0.0.254';
const PASSWORD = process.env.DEV_PASSWORD || 'admin0519';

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

conn.on('ready', async () => {
  try {
    const cmds = [
      'hostname; uname -a',
      'systemctl is-active mikrotik-controller; systemctl show -p WorkingDirectory --value mikrotik-controller',
      'ls -la /opt/mikrotik-controller | head -30',
      'node -v; ls /opt/mikrotik-controller/dist | head',
      'ls -la /opt/mikrotik-controller/public | head',
      'curl -s -o /dev/null -w "%{http_code}\\n" http://127.0.0.1:3000/portal',
      "node -e \"const D=require('/opt/mikrotik-controller/node_modules/better-sqlite3');const db=new D('/opt/mikrotik-controller/data/mikrotik-controller.db',{readonly:true});console.log('time_lots:',!!db.prepare(\\\"SELECT name FROM sqlite_master WHERE type='table' AND name='time_lots'\\\").get());console.log('paid_started_at:',!!db.prepare(\\\"SELECT 1 FROM pragma_table_info('hotspot_users') WHERE name='paid_started_at'\\\").get());\"",
    ];
    for (const cmd of cmds) {
      const res = await run(cmd);
      console.log('$ ' + cmd);
      console.log(res.out || '(no output)');
      console.log('---');
    }
    conn.end();
  } catch (e) {
    console.error('PROBE FAILED:', e.message);
    conn.end();
    process.exit(1);
  }
});
conn.on('error', (e) => { console.error('SSH error:', e.message); process.exit(1); });
conn.connect({ host: HOST, port: 22, username: 'root', password: PASSWORD, readyTimeout: 20000 });
