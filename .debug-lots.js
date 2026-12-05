process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = 'x'.repeat(64);
const { DatabaseSync } = require('node:sqlite');
class TestDatabase extends DatabaseSync {
  pragma(sql) { this.exec('PRAGMA ' + sql); }
  transaction(action) { return (...a) => { this.exec('BEGIN'); try { const r = action(...a); this.exec('COMMIT'); return r; } catch (e) { this.exec('ROLLBACK'); throw e; } }; }
}
require.cache[require.resolve('better-sqlite3')] = { exports: TestDatabase, loaded: true, id: require.resolve('better-sqlite3') };
const { initializeDatabase, getDb } = require('./src/database');
const { creditMacAccount } = require('./src/services/timeCredit');
initializeDatabase();
const db = getDb();
db.prepare("INSERT INTO routers (name, host, port, username, password) VALUES ('r','127.0.0.1',8728,'a','x')").run();
db.prepare("INSERT INTO radius_profiles (router_id, name, validity_period, is_default) VALUES (1,'p',259200,1)").run();
creditMacAccount(db, 1, 'AABBCCDD9999', 10, 'radius', { txnId: 'TX-1' });
const a1 = db.prepare('SELECT expiry_at FROM hotspot_users WHERE username = ?').get('AABBCCDD9999');
console.log('after 1:', a1.expiry_at, db.prepare('SELECT id,state,seconds_left,expires_at FROM time_lots').all());
creditMacAccount(db, 1, 'AABBCCDD9999', 5, 'radius', { txnId: 'TX-2' });
console.log('after 2:', db.prepare('SELECT expiry_at FROM hotspot_users WHERE username = ?').get('AABBCCDD9999').expiry_at, db.prepare('SELECT id,state,seconds_left,expires_at FROM time_lots').all());
