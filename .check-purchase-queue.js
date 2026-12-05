// Temporary: prove "one purchase at a time" on the DEV SBC against the real
// deployed modules and the real database, then clean up after itself.
//
// A test identity buys 5 minutes, then buys 10 more while the first is running:
//   * the router-facing expiry must stay at the RUNNING 5 minutes (10m is queued)
//   * the second purchase must not burn the first (the queued reconcile bug)
//   * the portal must report the running time only, listing both purchases
//   * when the running purchase is about to end, the queue takes over with the
//     unspent tail carried over
const path = require('path');
const { Client } = require('ssh2');

const HOST = process.env.DEV_HOST || '10.0.0.254';
const PASSWORD = process.env.DEV_PASSWORD || 'admin0519';
const APP = '/opt/mikrotik-controller';
const MAC = 'AABBCCDDEE77';

const PROBE = `
const path = require('path');
const assert = require('assert');
const APP = '${APP}';
const Database = require(path.join(APP, 'node_modules/better-sqlite3'));
const db = new Database(path.join(APP, 'data', 'mikrotik-controller.db'));
const lots = require(path.join(APP, 'dist/services/timeLots.js'));
const { creditMacAccount } = require(path.join(APP, 'dist/services/timeCredit.js'));

const R = 1;
const MAC = '${MAC}';
const ID = \`UPPER(REPLACE(REPLACE(username, ':', ''), '-', '')) = ?\`;
const cleanup = () => {
  db.prepare(\`DELETE FROM time_lots WHERE router_id = ? AND \${ID}\`).run(R, MAC);
  db.prepare(\`DELETE FROM hotspot_users WHERE router_id = ? AND \${ID}\`).run(R, MAC);
  db.prepare(\`DELETE FROM device_sessions WHERE router_id = ? AND \${ID}\`).run(R, MAC);
};
const lotsOf = () => db.prepare(
  \`SELECT state, seconds_left, minutes, txn_id FROM time_lots
    WHERE router_id = ? AND \${ID} ORDER BY id\`).all(R, MAC);
const account = () => db.prepare(
  \`SELECT expiry_at FROM hotspot_users WHERE router_id = ? AND \${ID}\`).get(R, MAC);
const secsTo = (stamp) => Math.round(
  (new Date(String(stamp).replace(' ', 'T') + 'Z').getTime() - Date.now()) / 1000);
const portal = async () => {
  const url = 'http://127.0.0.1:3000/api/portal/check-session?routerId=1&mac=' +
    encodeURIComponent(MAC.match(/.{2}/g).join(':'));
  const res = await fetch(url);
  return { status: res.status, body: await res.json() };
};

(async () => {
  cleanup();
  try {
    // 1) First purchase: 5 minutes, nothing else owned.
    creditMacAccount(db, R, MAC, 5, 'radius', { txnId: 'PROBE-A', source: 'coin' });
    let rows = lotsOf();
    assert.equal(rows.length, 1, 'first purchase is one lot: ' + JSON.stringify(rows));
    assert.equal(rows[0].state, 'active');
    const firstExpiry = secsTo(account().expiry_at);
    assert.ok(Math.abs(firstExpiry - 300) <= 5, 'router gets the 5 minutes: ' + firstExpiry);

    // 2) Second purchase while the first runs: 10 minutes must QUEUE.
    creditMacAccount(db, R, MAC, 10, 'radius', { txnId: 'PROBE-B', source: 'coin' });
    rows = lotsOf();
    assert.equal(rows.length, 2, 'second purchase is its own lot');
    assert.deepEqual(rows.map((r) => r.state), ['active', 'queued'], JSON.stringify(rows));
    const queuedExpiry = secsTo(account().expiry_at);
    assert.ok(Math.abs(queuedExpiry - 300) <= 5,
      'router still gets only the running purchase: ' + queuedExpiry);
    const owned = lots.liveSeconds(db, R, MAC);
    assert.ok(Math.abs(owned - 900) <= 5, 'nothing was burned, 15m owned: ' + owned);
    assert.ok(Math.abs(rows[1].seconds_left - 600) <= 5,
      'the 10 paid minutes are intact: ' + rows[1].seconds_left);

    // 3) The portal shows the running purchase and lists both.
    const before = await portal();
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.ok(Math.abs(before.body.remainingSeconds - 300) <= 6,
      'portal counts down the running purchase: ' + before.body.remainingSeconds);
    assert.equal((before.body.lots || []).length, 2, 'both purchases are listed');
    assert.deepEqual((before.body.lots || []).map((l) => l.state), ['active', 'queued']);

    // 4) Router says 4s left of the running purchase: the queue takes over.
    const adv = lots.advanceQueuedLots(db, R, MAC, 4, Date.now(), 20);
    assert.equal(adv.promoted, true, 'the queued purchase took over');
    assert.ok(Math.abs(adv.activeSeconds - 604) <= 6,
      'carried the 4s tail into the 10 minutes: ' + adv.activeSeconds);
    assert.ok(Math.abs(secsTo(account().expiry_at) - 604) <= 6, 'expiry follows the new purchase');
    rows = lotsOf();
    assert.equal(rows[0].state, 'consumed', 'finished purchase is closed');
    assert.equal(rows[1].state, 'active', 'second purchase is running');

    const after = await portal();
    assert.ok(Math.abs(after.body.remainingSeconds - 604) <= 8,
      'portal follows the hand-over: ' + after.body.remainingSeconds);
    assert.equal((after.body.lots || []).length, 1, 'only the running purchase is left');

    console.log('PURCHASE QUEUE OK: running', firstExpiry + 's,',
      'queued kept', rows[1].seconds_left + 's,', 'hand-over', adv.activeSeconds + 's');
  } finally {
    cleanup();
    db.close();
  }
})().catch((err) => { console.error('PROBE FAILED:', err.message); process.exit(1); });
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
        sftp.writeFile('/tmp/purchase-queue-probe.js', PROBE, (e) => (e ? reject(e) : resolve()));
      });
      const probe = await run('node /tmp/purchase-queue-probe.js; echo "probe-exit=$?"; rm -f /tmp/purchase-queue-probe.js');
      console.log(probe.out);
      const log = await run('journalctl -u mikrotik-controller -n 20 --no-pager -o cat | grep -i "\\[lots\\]" | tail -10');
      console.log('--- lots log ---');
      console.log(log.out || '(none)');
      conn.end();
      if (probe.code !== 0) process.exit(1);
    } catch (e) {
      console.error('CHECK FAILED:', e.message);
      conn.end();
      process.exit(1);
    }
  });
});
conn.on('error', (e) => { console.error('SSH error:', e.message); process.exit(1); });
conn.connect({ host: HOST, port: 22, username: 'root', password: PASSWORD, readyTimeout: 20000 });
