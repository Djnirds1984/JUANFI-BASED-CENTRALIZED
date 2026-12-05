// Temporary: verify the voucher-rule feature on the DEV SBC.
// 1) served admin bundle carries the rule selector + list badge
// 2) served portal script carries the canPause gate
// 3) the live API generates a consumable code and stores the rule
const { Client } = require('ssh2');
const conn = new Client();

const CMD = String.raw`
echo -n "served voucherRule select: "; curl -s http://127.0.0.1:3000/js/app.js | grep -c 'name="voucherRule"'
echo -n "served Rule column: "; curl -s http://127.0.0.1:3000/js/app.js | grep -c '<th>Rule</th>'
echo -n "served toggleVoucherValidity: "; curl -s http://127.0.0.1:3000/js/app.js | grep -c 'toggleVoucherValidity'
echo -n "served rule badges css: "; curl -s http://127.0.0.1:3000/css/style.css | grep -c 'voucher-consumable'
echo -n "served portal canPauseSession: "; curl -s http://127.0.0.1:3000/assets/js/portal.js | grep -c 'canPauseSession'
TOKEN=$(curl -s -X POST http://127.0.0.1:3000/api/auth/login -H 'Content-Type: application/json' -d '{"username":"admin","password":"admin123"}' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).token||'')}catch(e){console.log('')}})")
echo "token_len=\${#TOKEN}"
if [ -n "$TOKEN" ]; then
  PROF=$(curl -s http://127.0.0.1:3000/api/vouchers/router/1 -H "Authorization: Bearer $TOKEN" -o /dev/null -w '%{http_code}')
  echo "list_http=$PROF"
  GEN=$(curl -s -X POST http://127.0.0.1:3000/api/vouchers/router/1/generate -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"count":1,"codeLength":8,"durationMinutes":45,"price":5,"voucherRule":"consumable","validityMinutes":0,"prefix":"PROBE"}')
  echo "generate=$GEN"
  VID=$(echo "$GEN" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);console.log(j.vouchers&&j.vouchers[0]?j.vouchers[0].code:'')}catch(e){console.log('')}})")
  echo "probe_code=$VID"
  ROW=$(node -e "const D=require('/opt/mikrotik-controller/node_modules/better-sqlite3');const db=new D('/opt/mikrotik-controller/data/mikrotik-controller.db',{readonly:true});const r=db.prepare(\"SELECT code,voucher_rule,validity_minutes,duration_minutes FROM vouchers WHERE code LIKE 'PROBE-%' ORDER BY id DESC LIMIT 1\").get();console.log(JSON.stringify(r||null));db.close();")
  echo "stored=$ROW"
fi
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
