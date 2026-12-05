// Temporary: dev health one-liner after the lot-lookup fix.
const { Client } = require('ssh2');
const conn = new Client();
conn.on('ready', () => {
  conn.exec('ls -dt /opt/backup-dev-* | head -2; systemctl is-active mikrotik-controller; curl -s -o /dev/null -w "http=%{http_code}\\n" http://127.0.0.1:3000/; echo -n "served expirationDisplay: "; curl -s http://127.0.0.1:3000/ | grep -c "id=.expirationDisplay"; echo -n "served lotsList 112: "; curl -s http://127.0.0.1:3000/ | grep -c "lotsList.*max-height:112px"; echo -n "served shortSpan: "; curl -s http://127.0.0.1:3000/assets/js/portal.js | grep -c shortSpan', (err, stream) => {
    if (err) { console.error(err.message); process.exit(1); }
    let out = '';
    stream.on('data', (d) => { out += d.toString(); });
    stream.stderr.on('data', (d) => { out += d.toString(); });
    stream.on('close', () => { console.log(out.trim()); conn.end(); });
  });
});
conn.on('error', (e) => { console.error('SSH error:', e.message); process.exit(1); });
conn.connect({ host: '10.0.0.254', port: 22, username: 'root', password: 'admin0519', readyTimeout: 20000 });
