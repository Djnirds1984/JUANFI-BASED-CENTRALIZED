// Temporary: verify the PAUSABLE path (expiry stored) on DEV, then clean up.
const { Client } = require('ssh2');
const conn = new Client();

const CMD = String.raw`
TOKEN=$(curl -s -X POST http://127.0.0.1:3000/api/auth/login -H 'Content-Type: application/json' -d '{"username":"admin","password":"admin123"}' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).token||'')}catch(e){console.log('')}})")
curl -s -X POST http://127.0.0.1:3000/api/vouchers/router/1/generate -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"count":1,"codeLength":8,"durationMinutes":60,"price":10,"voucherRule":"pausable","validityMinutes":2160,"prefix":"PROBEP"}' -o /dev/null -w 'pausable_generate_http=%{http_code}\n'
node -e "const D=require('/opt/mikrotik-controller/node_modules/better-sqlite3');const db=new D('/opt/mikrotik-controller/data/mikrotik-controller.db',{readonly:true});for(const r of db.prepare(\"SELECT code,voucher_rule,validity_minutes,duration_minutes FROM vouchers WHERE code LIKE 'PROBE%' ORDER BY id\").all())console.log('row',JSON.stringify(r));db.close();"
IDS=$(node -e "const D=require('/opt/mikrotik-controller/node_modules/better-sqlite3');const db=new D('/opt/mikrotik-controller/data/mikrotik-controller.db',{readonly:true});console.log(db.prepare(\"SELECT id FROM vouchers WHERE code LIKE 'PROBE%'\").all().map(r=>r.id).join(' '));db.close();")
for id in $IDS; do curl -s -X DELETE "http://127.0.0.1:3000/api/vouchers/router/1/$id" -H "Authorization: Bearer $TOKEN" -o /dev/null -w "delete_$id=%{http_code}\n"; done
node -e "const D=require('/opt/mikrotik-controller/node_modules/better-sqlite3');const db=new D('/opt/mikrotik-controller/data/mikrotik-controller.db',{readonly:true});console.log('probe_rows_left',db.prepare(\"SELECT COUNT(*) AS n FROM vouchers WHERE code LIKE 'PROBE%'\").get().n);db.close();"
`;

conn.on('ready', () => {
  conn.exec(CMD, (err, stream) => {
    if (err) { console.error(err.message); process.exit(1); }
    let out = '';
    stream.on('data', (d) => { out += d.toString(); });
    stream.stderr.on('data', (d) => { out += d.toString(); });
    stream.on('close', () => { console.log(out.trim()); conn.end(); });
  });
});
conn.on('error', (e) => { console.error('SSH error:', e.message); process.exit(1); });
conn.connect({ host: '10.0.0.254', port: 22, username: 'root', password: 'admin0519', readyTimeout: 20000 });
