// Temporary: what the portal API itself answers for the device in the screenshot.
const { Client } = require('ssh2');
const HOST = process.env.DEV_HOST || '10.0.0.254';
const PASSWORD = process.env.DEV_PASSWORD || 'admin0519';
const url = 'http://127.0.0.1:3000/api/portal/check-session?routerId=1&mac=4C%3A34%3A88%3AA4%3A31%3AED';

const conn = new Client();
conn.on('ready', () => {
  conn.exec("curl -s '" + url + "'", (err, stream) => {
    if (err) { console.error(err.message); process.exit(1); }
    let out = '';
    stream.on('data', (d) => { out += d.toString(); });
    stream.stderr.on('data', (d) => { out += d.toString(); });
    stream.on('close', () => {
      try {
        const body = JSON.parse(out);
        console.log('hasSession:', body.hasSession, 'paused:', body.paused, 'online:', body.online);
        console.log('remainingSeconds:', body.remainingSeconds, '=', Math.floor(body.remainingSeconds / 3600) + 'h' +
          Math.floor((body.remainingSeconds % 3600) / 60) + 'm');
        console.log('expiresAt:', body.expiresAt);
        console.log('username:', body.username, 'canPause:', body.canPause);
        (body.lots || []).forEach((l, i) => console.log(
          '  lot', i + 1, '|', l.source, '|', l.state, '|', l.minutes, 'min | left', l.leftSeconds, 's | txn', l.txnId || '-'));
      } catch (e) {
        console.log('RAW:', out.slice(0, 2000));
      }
      conn.end();
    });
  });
});
conn.on('error', (e) => { console.error('SSH error:', e.message); process.exit(1); });
conn.connect({ host: HOST, port: 22, username: 'root', password: PASSWORD, readyTimeout: 20000 });
