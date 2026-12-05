// Temporary: live verification of voucher editing on the DEV SBC.
// Covers both an unused code and an ALREADY USED one whose granted time is
// still running (the ledger lot is the thing the edit must move).
const { Client } = require('ssh2');
const conn = new Client();

const PROBE = `
const http = require('http');
const Database = require('/opt/mikrotik-controller/node_modules/better-sqlite3');
const req = (method, p, body, token) => new Promise((resolve, reject) => {
  const data = body ? JSON.stringify(body) : null;
  const r = http.request({ host: '127.0.0.1', port: 3000, path: p, method,
    headers: Object.assign({ 'Content-Type': 'application/json' },
      data ? { 'Content-Length': Buffer.byteLength(data) } : {},
      token ? { Authorization: 'Bearer ' + token } : {}) },
    (res) => { let s = ''; res.on('data', d => s += d).on('end', () => resolve({ code: res.statusCode, body: s })); });
  r.on('error', reject);
  if (data) r.write(data);
  r.end();
});
const j = (r) => { try { return JSON.parse(r.body); } catch (e) { return {}; } };
const MAC = 'AABBCCDDEEFF';

(async () => {
  const login = await req('POST', '/api/auth/login', { username: 'admin', password: 'admin123' });
  const token = j(login).token || '';
  console.log('login:', login.code, token ? 'ok' : 'FAILED');
  if (!token) { console.log(login.body.slice(0, 120)); return; }

  const routers = j(await req('GET', '/api/routers', null, token));
  const list = routers.routers || routers || [];
  const radiusRouter = (Array.isArray(list) ? list : []).find(r => r.auth_mode === 'radius');
  if (!radiusRouter) { console.log('no RADIUS router on dev - skipped'); return; }
  const rid = radiusRouter.id;
  console.log('radius router:', rid, radiusRouter.name);

  const profiles = j(await req('GET', '/api/radius-profiles/router/' + rid, null, token));
  const plist = profiles.profiles || profiles || [];
  const profile = Array.isArray(plist) ? (plist.find(p => p.is_default) || plist[0]) : null;
  if (!profile) { console.log('no radius profile - skipped'); return; }

  const gen = await req('POST', '/api/vouchers/router/' + rid + '/generate', {
    count: 1, codeLength: 8, radiusProfileId: profile.id,
    durationMinutes: 60, price: 5, voucherRule: 'pausable', validityMinutes: 240,
  }, token);
  const made = (j(gen).vouchers || [])[0];
  console.log('generated:', gen.code, made && made.code);
  if (!made) { console.log(gen.body.slice(0, 200)); return; }

  const before = (j(await req('GET', '/api/vouchers/router/' + rid + '?type=radius', null, token)).vouchers || [])
    .find(v => v.code === made.code);

  const edit = await req('PUT', '/api/vouchers/router/' + rid + '/' + before.id, {
    durationMinutes: 90, price: 12.34, voucherRule: 'consumable', validityMinutes: 600,
  }, token);
  const edited = j(edit);
  console.log('unused edit http:', edit.code, '| warning:', edited.warning || '(none)');

  // ---- the part that used to be refused: a redeemed code with live time ----
  await req('POST', '/api/vouchers/router/' + rid + '/' + before.id + '/use', null, token);

  const DB = '/opt/mikrotik-controller/data/mikrotik-controller.db';
  const db = new Database(DB);
  db.pragma('journal_mode = WAL');
  db.prepare("DELETE FROM time_lots WHERE router_id = ? AND txn_id = ?").run(rid, 'VOUCHER-' + before.id);
  db.prepare("DELETE FROM hotspot_users WHERE router_id = ? AND username = ?").run(rid, MAC);
  db.prepare("INSERT INTO hotspot_users (router_id, username, password, profile, disabled) VALUES (?, ?, '', 'default', 0)").run(rid, MAC);
  db.prepare(\`INSERT INTO time_lots (router_id, username, txn_id, source, rule, minutes, seconds_left,
                  validity_seconds, state, created_at, updated_at)
              VALUES (?, ?, ?, 'voucher', 'pausable', 60, 1800, 0, 'active', datetime('now'), datetime('now'))\`)
    .run(rid, MAC, 'VOUCHER-' + before.id);

  const usedEdit = await req('PUT', '/api/vouchers/router/' + rid + '/' + before.id, {
    durationMinutes: 90, voucherRule: 'pausable', validityMinutes: 120,
  }, token);
  const used = j(usedEdit);
  console.log('used edit http:', usedEdit.code, '| warning:', used.warning || '(none)',
    '| editable:', used.voucher && used.voucher.editable,
    '| left:', used.voucher && used.voucher.time_left_seconds);

  const lot = db.prepare('SELECT rule, validity_seconds, seconds_left, minutes, state, expires_at FROM time_lots WHERE router_id = ? AND txn_id = ?')
    .get(rid, 'VOUCHER-' + before.id);
  const acct = db.prepare('SELECT expiry_at FROM hotspot_users WHERE router_id = ? AND username = ?').get(rid, MAC);
  console.log('lot after edit:', JSON.stringify(lot));
  console.log('account expiry_at:', acct && acct.expiry_at);

  const shrink = await req('PUT', '/api/vouchers/router/' + rid + '/' + before.id, { durationMinutes: 30 }, token);
  const lot2 = db.prepare('SELECT seconds_left, state FROM time_lots WHERE router_id = ? AND txn_id = ?')
    .get(rid, 'VOUCHER-' + before.id);
  console.log('shrink http:', shrink.code, '| editable:', j(shrink).voucher && j(shrink).voucher.editable,
    '| lot:', JSON.stringify(lot2));

  const locked = await req('PUT', '/api/vouchers/router/' + rid + '/' + before.id, { durationMinutes: 600 }, token);
  console.log('spent voucher edit http:', locked.code, '|', j(locked).error);

  db.prepare("DELETE FROM time_lots WHERE router_id = ? AND txn_id = ?").run(rid, 'VOUCHER-' + before.id);
  db.prepare("DELETE FROM hotspot_users WHERE router_id = ? AND username = ?").run(rid, MAC);
  db.close();

  const del = await req('DELETE', '/api/vouchers/router/' + rid + '/' + before.id, null, token);
  console.log('cleanup delete:', del.code, j(del).message || '');
})();
`;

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
        sftp.writeFile('/tmp/dev-voucher-edit-probe.js', PROBE, (e) => (e ? reject(e) : resolve()));
      });
      const res = await run('node /tmp/dev-voucher-edit-probe.js; rm -f /tmp/dev-voucher-edit-probe.js');
      console.log(res.out);
      conn.end();
    } catch (e) {
      console.error('PROBE FAILED:', e.message);
      conn.end();
      process.exit(1);
    }
  });
});
conn.on('error', (e) => { console.error('SSH error:', e.message); process.exit(1); });
conn.connect({ host: '10.0.0.254', port: 22, username: 'root', password: 'admin0519', readyTimeout: 25000 });
