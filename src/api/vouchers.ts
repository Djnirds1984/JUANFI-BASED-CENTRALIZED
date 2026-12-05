import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { getDb } from '../database';
import { mikroTikService } from '../services/mikrotik';
import { authMiddleware } from '../middleware/auth';
import {
  creditMacAccount, bindMacToken, propagateTimeToRouter, secondsToUptimeLimit,
} from '../services/timeCredit';
import { rebuildAccountTime } from '../services/timeLots';
import { stampUtc } from '../services/validityWindow';
import { attachVoucherUsedBy, recordVoucherUse } from '../services/voucherUsage';

const router = Router();

// Time crediting lives in services/timeCredit so a coin insert, a voucher
// redemption and a wallet purchase all stack time identically.

// Public endpoint for coin-insert flow — MAC-AS-VOUCHER ONLY.
// Creates/extends the hotspot_user whose username is the device MAC
// (no colons, UPPERCASE) so the upcoming auto-login authenticates the
// same identity. Random NodeMCU vouchers are never used for auth here.
router.post('/coin-auth', async (req: Request, res: Response) => {
  const { mac, durationMinutes, serverAddress, routerId: bodyRouterId, extend } = req.body;

  // Normalize: accept AA:BB:.. / AA-BB-.. / AABB.. in any case, store AABB.. UPPER.
  const macNoColon = String(mac || '').replace(/:/g, '').replace(/-/g, '').toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(macNoColon) || !durationMinutes) {
    res.status(400).json({ error: 'mac (12 hex chars) and durationMinutes are required' });
    return;
  }

  const db = getDb();
  let routerId: number;
  let authMode = 'api';
  let hybridLocalUsers = false; // router.radius_local_users: 1 = hybrid fallback

  if (bodyRouterId) {
    routerId = parseInt(bodyRouterId, 10);
    const routerRow = db.prepare(
      'SELECT id, auth_mode, radius_local_users FROM routers WHERE id = ? AND is_active = 1'
    ).get(routerId) as any;
    if (!routerRow) {
      res.status(404).json({ error: 'Router not found or not active' });
      return;
    }
    authMode = routerRow.auth_mode || 'api';
    hybridLocalUsers = Number(routerRow.radius_local_users) === 1;
  } else if (serverAddress) {
    const hostOnly = serverAddress.split(':')[0];
    const routerRow = db.prepare(
      "SELECT id, auth_mode, radius_local_users FROM routers WHERE host = ? AND is_active = 1"
    ).get(hostOnly) as any;
    if (!routerRow) {
      res.status(404).json({ error: 'Router not found or not active' });
      return;
    }
    routerId = routerRow.id;
    authMode = routerRow.auth_mode || 'api';
    hybridLocalUsers = Number(routerRow.radius_local_users) === 1;
  } else {
    res.status(400).json({ error: 'routerId or serverAddress is required' });
    return;
  }
  const isExtend = extend === true;
  const duration = parseInt(durationMinutes) || 0;
  console.log(`coin-auth: request mac=${macNoColon} routerId=${routerId} authMode=${authMode} extend=${isExtend} duration=${duration}min`);

  try {
    const { expiryAt, hadRemaining, accountUsername } = db.transaction(() =>
      creditMacAccount(db, routerId, macNoColon, duration, authMode, { source: 'coin' }))();

    bindMacToken(routerId, macNoColon, accountUsername, expiryAt);

    // CoA the live session, refresh the router's local user, purge leftovers.
    // Lives in services/timeCredit because the wallet buys time the exact same
    // way and must not drift from the coin path.
    await propagateTimeToRouter({
      db,
      routerId,
      macNoColon,
      authMode,
      hybridLocalUsers,
      isExtend,
      expiryAt,
      hadRemaining,
      accountUsername,
      logTag: 'coin-auth',
    });

    const remainingSeconds = Math.max(
      0,
      Math.floor((new Date(expiryAt.replace(' ', 'T') + 'Z').getTime() - Date.now()) / 1000)
    );
    res.json({ success: true, remainingSeconds, extended: isExtend || hadRemaining });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Public endpoint: redeem a GENERATED voucher code from the panel portal
// while MAC-as-voucher mode is on. The voucher's minutes are credited to the
// device's MAC identity (exactly like a coin insert) and the voucher is marked
// used in the SAME transaction; the portal then logs in as the MAC. One
// account per device keeps pause/resume, roam and later top-ups working.
router.post('/redeem', async (req: Request, res: Response) => {
  const { mac, code, routerId: bodyRouterId } = req.body;
  const macNoColon = String(mac || '').replace(/:/g, '').replace(/-/g, '').toUpperCase();
  const codeClean = String(code || '').trim().toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(macNoColon) || !codeClean || !bodyRouterId) {
    res.status(400).json({ error: 'mac (12 hex chars), code and routerId are required' });
    return;
  }
  const routerId = parseInt(bodyRouterId, 10);
  const db = getDb();
  const routerRow = db.prepare(
    'SELECT id, auth_mode, radius_local_users FROM routers WHERE id = ? AND is_active = 1'
  ).get(routerId) as any;
  if (!routerRow) {
    res.status(404).json({ error: 'Router not found or not active' });
    return;
  }
  const authMode = routerRow.auth_mode || 'api';
  const hybridLocalUsers = Number(routerRow.radius_local_users) === 1;

  const voucher = db.prepare('SELECT * FROM vouchers WHERE router_id = ? AND UPPER(code) = ?')
    .get(routerId, codeClean) as any;
  if (!voucher) {
    res.status(404).json({ error: 'Invalid voucher code' });
    return;
  }
  if (Number(voucher.is_used) === 1) {
    res.status(409).json({ error: 'Voucher already used' });
    return;
  }
  if (voucher.expires_at && new Date(String(voucher.expires_at).replace(' ', 'T') + 'Z').getTime() <= Date.now()) {
    res.status(410).json({ error: 'Voucher expired' });
    return;
  }
  const minutes = parseInt(voucher.duration_minutes) || 0;
  if (minutes <= 0) {
    res.status(400).json({ error: 'Voucher has no time value' });
    return;
  }

  // The code decides how the time behaves once it lands on the device:
  //   consumable - no pause; the clock burns until the time is spent, so it
  //                carries no validity deadline.
  //   pausable   - the customer may freeze it, so the granted time expires
  //                after the operator's window (0 = the profile's Validity).
  const voucherRule = String(voucher.voucher_rule || 'pausable') === 'consumable'
    ? 'consumable'
    : 'pausable';
  const validitySec = voucherRule === 'consumable'
    ? 0
    : Math.max(0, Math.round(Number(voucher.validity_minutes) || 0) * 60);

  try {
    // Mark-used + credit in ONE transaction: any failure rolls back both, so
    // the voucher is never lost nor double-spent.
    const { expiryAt, hadRemaining, accountUsername } = db.transaction(() => {
      const marked = db.prepare(
        `UPDATE vouchers SET is_used = 1, used_at = datetime('now') WHERE id = ? AND is_used = 0`
      ).run(voucher.id);
      if (marked.changes !== 1) {
        const e: any = new Error('Voucher already used');
        e.status = 409;
        throw e;
      }
      // The portal knows the phone: this is the one redemption path that can
      // record the MAC itself, so the shop can find the customer afterwards.
      recordVoucherUse(db, voucher.id, macNoColon);
      return creditMacAccount(db, routerId, macNoColon, minutes, authMode, {
        txnId: `VOUCHER-${voucher.id}`,
        source: 'voucher',
        rule: voucherRule,
        validitySeconds: validitySec > 0 ? validitySec : undefined,
      });
    })();

    // The voucher's own account must not stay usable after redemption.
    db.prepare('UPDATE hotspot_users SET disabled = 1 WHERE router_id = ? AND username = ?')
      .run(routerId, voucher.username);

    bindMacToken(routerId, macNoColon, accountUsername, expiryAt);

    // Same propagation as a coin insert / wallet purchase. A device that is
    // ALREADY online when it redeems must see the added minutes on its running
    // session (CoA in RADIUS mode, refreshed local user in API mode), otherwise
    // the router cuts it off at the old deadline while the panel shows the new
    // one. Redeeming with time left is exactly a top-up, so it propagates the
    // same way instead of keeping a second, poorer copy of this logic here.
    await propagateTimeToRouter({
      db,
      routerId,
      macNoColon,
      authMode,
      hybridLocalUsers,
      isExtend: hadRemaining,
      expiryAt,
      hadRemaining,
      accountUsername,
      logTag: 'voucher-redeem',
    });

    // API / hybrid mode only: the voucher's own local user must not stay
    // usable now that its minutes belong to the MAC account. (Pure RADIUS
    // mode never writes local users - propagate auto-purges them instead.)
    if (authMode !== 'radius' && mikroTikService.isConnected(routerId)) {
      try {
        const routerUsers = await mikroTikService.getHotspotUsers(routerId);
        const voucherOnRouter = routerUsers.find((u: any) => u.name === voucher.username);
        if (voucherOnRouter && voucherOnRouter['.id']) {
          try { await mikroTikService.removeHotspotUser(routerId, voucherOnRouter['.id']); } catch {}
        }
      } catch (mtErr: any) {
        console.error(`redeem: voucher user cleanup failed for ${macNoColon}:`, mtErr.message);
      }
    }

    const remainingSeconds = Math.max(
      0,
      Math.floor((new Date(expiryAt.replace(' ', 'T') + 'Z').getTime() - Date.now()) / 1000)
    );
    console.log(`redeem: voucher ${codeClean} (${voucherRule}) -> ${accountUsername} (+${minutes}min, remaining ${remainingSeconds}s) router=${routerId}`);
    // `minutes` lets the portal tell the customer what was just added on top
    // of the time they already had.
    res.json({
      success: true,
      remainingSeconds,
      minutes,
      extended: hadRemaining,
      rule: voucherRule,
      username: accountUsername,
    });
  } catch (err: any) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.use(authMiddleware);

function generateCode(length: number = 8): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < length; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

/** The DB stores bare UTC `YYYY-MM-DD HH:MM:SS`. */
function dbTimeMs(value: any): number {
  if (!value) return 0;
  const ms = new Date(String(value).replace(' ', 'T') + 'Z').getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Can this voucher still be edited, and how much of the time it granted is
 * still alive? An unused code always can. A used code stays editable while
 * the time it handed out is still there: the ledger lot(s) its redemption
 * created, or - for a code burned straight at the router login, which has no
 * ledger - the operator's own window (validity, else duration) from used_at.
 */
function voucherEditState(
  db: any,
  routerId: number,
  voucher: any,
  now: number = Date.now(),
): { editable: boolean; liveSeconds: number; tracked: boolean } {
  if (Number(voucher?.is_used) !== 1) return { editable: true, liveSeconds: 0, tracked: false };

  let lots: any[] = [];
  try {
    lots = db.prepare(
      'SELECT state, seconds_left, expires_at FROM time_lots WHERE router_id = ? AND txn_id = ?'
    ).all(routerId, `VOUCHER-${voucher.id}`) as any[];
  } catch {
    lots = [];
  }
  if (lots.length) {
    const liveSeconds = lots.reduce((sum, lot) => {
      const state = String(lot.state || '');
      if (state !== 'active' && state !== 'queued') return sum;
      if (Number(lot.seconds_left) <= 0) return sum;
      if (lot.expires_at && dbTimeMs(lot.expires_at) <= now) return sum;
      return sum + Math.max(0, Number(lot.seconds_left) || 0);
    }, 0);
    return { editable: liveSeconds > 0, liveSeconds, tracked: true };
  }

  const usedMs = dbTimeMs(voucher.used_at);
  if (!usedMs) return { editable: false, liveSeconds: 0, tracked: false };
  const durationMs = Math.max(0, Number(voucher.duration_minutes) || 0) * 60000;
  const validityMs = Math.max(0, Number(voucher.validity_minutes) || 0) * 60000;
  // The validity window is a hard deadline; without one, the granted duration
  // is the only bound (approximate once pauses are involved - deliberately
  // generous, because dropping a real customer's time is the worse mistake).
  const deadline = usedMs + (validityMs > 0 ? validityMs : durationMs);
  const liveSeconds = deadline > now ? Math.floor((deadline - now) / 1000) : 0;
  if (validityMs > 0 || durationMs > 0) return { editable: liveSeconds > 0, liveSeconds, tracked: false };
  return { editable: true, liveSeconds: 0, tracked: false };
}

const normUser = (value: any) =>
  String(value || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();

/**
 * Push an edit onto the time a redeemed code still owns.
 *
 * A portal redemption creates ONE ledger lot (`VOUCHER-<id>`), and the portal
 * total, the expiry RADIUS hands out and the pause decision all derive from it,
 * so the edit has to land there: the rule and the expiry window are re-tagged,
 * and a changed duration moves the balance by the difference. Nothing is
 * invented - shrinking a lot to zero closes it exactly like a spent purchase.
 */
function applyVoucherEditToLots(
  db: any,
  routerId: number,
  voucherId: number,
  edit: { rule: string; validitySeconds: number; deltaSeconds: number; now?: number },
): { liveSeconds: number; username: string; paused: boolean; touched: boolean } {
  const now = edit.now ?? Date.now();
  const lots = db.prepare(
    `SELECT * FROM time_lots
      WHERE router_id = ? AND txn_id = ?
        AND state IN ('active', 'queued') AND seconds_left > 0
      ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, id`,
  ).all(routerId, `VOUCHER-${voucherId}`) as any[];
  if (!lots.length) return { liveSeconds: 0, username: '', paused: false, touched: false };

  const validitySec = Math.max(0, Math.floor(Number(edit.validitySeconds) || 0));
  let delta = Math.floor(Number(edit.deltaSeconds) || 0);
  for (const lot of lots) {
    const isActive = String(lot.state) === 'active';
    let seconds = Math.max(0, Math.floor(Number(lot.seconds_left) || 0));
    if (delta !== 0) {
      if (delta > 0) {
        seconds += delta;
        delta = 0;
      } else {
        const take = Math.min(seconds, -delta);
        seconds -= take;
        delta += take;
      }
    }
    // A queued lot must not keep a wall clock (its window starts when it is
    // promoted); an active lot restarts its window from this edit.
    const expiresAt = isActive && validitySec > 0 ? stampUtc(now + validitySec * 1000) : null;
    db.prepare(
      `UPDATE time_lots
          SET rule = ?, validity_seconds = ?, seconds_left = ?, minutes = ?,
              state = ?, expires_at = ?, updated_at = datetime('now')
        WHERE id = ?`,
    ).run(
      edit.rule === 'consumable' ? 'consumable' : 'pausable',
      validitySec,
      seconds,
      Math.ceil(seconds / 60),
      seconds > 0 ? (isActive ? 'active' : 'queued') : 'consumed',
      seconds > 0 ? expiresAt : null,
      lot.id,
    );
  }

  const username = String(lots[0].username || '');
  const acct = db.prepare(
    `SELECT COALESCE(paused, 0) AS paused FROM hotspot_users
      WHERE router_id = ?
        AND UPPER(REPLACE(REPLACE(REPLACE(username, ':', ''), '-', ''), '.', '')) = ?
      LIMIT 1`,
  ).get(routerId, String(username).replace(/[^0-9a-fA-F]/g, '').toUpperCase()) as any;
  const live = db.prepare(
    `SELECT COALESCE(SUM(seconds_left), 0) AS s FROM time_lots
      WHERE router_id = ? AND txn_id = ? AND state IN ('active', 'queued')`,
  ).get(routerId, `VOUCHER-${voucherId}`) as any;

  return {
    liveSeconds: Math.max(0, Math.floor(Number(live?.s) || 0)),
    username,
    paused: Number(acct?.paused) === 1,
    touched: true,
  };
}

router.get('/router/:routerId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const db = getDb();

    const { status, limit, offset, type } = req.query;

    const routerRow = db.prepare('SELECT auth_mode FROM routers WHERE id = ?').get(routerId) as any;
    const isRadius = routerRow?.auth_mode === 'radius';

    let routerUsers: any[] = [];
    if (!isRadius && mikroTikService.isConnected(routerId)) {
      try {
        routerUsers = await mikroTikService.getHotspotUsers(routerId);
      } catch (err) {
        console.error('Failed to fetch router users:', (err as Error).message);
      }
    }

    const activeUsernames = new Set(
      routerUsers
        .filter((u: any) => u.disabled !== 'true')
        .map((u: any) => u.name)
    );

    if (!isRadius) {
      if (activeUsernames.size > 0) {
        const placeholders = Array.from(activeUsernames).map(() => '?').join(',');
        const syncStmt = db.prepare(
          `UPDATE vouchers SET is_used = 1, used_at = datetime('now')
           WHERE router_id = ? AND username IN (${placeholders}) AND is_used = 0`
        );
        syncStmt.run(routerId, ...Array.from(activeUsernames));

        const deleteStmt = db.prepare(
          `DELETE FROM vouchers WHERE router_id = ? AND is_used = 1 AND username NOT IN (${placeholders})`
        );
        deleteStmt.run(routerId, ...Array.from(activeUsernames));
      } else {
        db.prepare('DELETE FROM vouchers WHERE router_id = ? AND is_used = 1').run(routerId);
      }
    }

    let query = 'SELECT * FROM vouchers WHERE router_id = ?';
    const params: any[] = [routerId];

    if (type === 'radius') {
      query += ' AND radius_profile_id IS NOT NULL';
    } else if (type === 'api') {
      query += ' AND (radius_profile_id IS NULL OR radius_profile_id = 0)';
    }

    if (status === 'used') {
      query += ' AND is_used = 1';
    } else if (status === 'unused') {
      query += ' AND is_used = 0';
    }

    query += ' ORDER BY created_at DESC';

    if (limit) {
      query += ' LIMIT ?';
      params.push(parseInt(limit as string));
    }
    if (offset) {
      query += ' OFFSET ?';
      params.push(parseInt(offset as string));
    }

    const vouchers = db.prepare(query).all(...params);

    const totalQuery = type === 'radius'
      ? 'SELECT COUNT(*) as count FROM vouchers WHERE router_id = ? AND radius_profile_id IS NOT NULL'
      : type === 'api'
        ? 'SELECT COUNT(*) as count FROM vouchers WHERE router_id = ? AND (radius_profile_id IS NULL OR radius_profile_id = 0)'
        : 'SELECT COUNT(*) as count FROM vouchers WHERE router_id = ?';

    const total = (db.prepare(totalQuery).get(routerId) as any).count;

    if (isRadius) {
      const profiles = db.prepare('SELECT id, name FROM radius_profiles').all() as any[];
      const profileMap: Record<number, string> = {};
      for (const p of profiles) profileMap[p.id] = p.name;
      for (const v of vouchers as any[]) {
        v.radius_profile_name = v.radius_profile_id ? (profileMap[v.radius_profile_id] || null) : null;
      }
    }

    // Each used row carries who burned it: the MAC stamped at redemption, or the
    // device the mirror still knows under that login.
    attachVoucherUsedBy(db, vouchers as any[]);

    // Used codes stay editable while the time they granted is still alive, so
    // the panel can grey out (and explain) the ones that really are done.
    const editNow = Date.now();
    for (const v of vouchers as any[]) {
      const state = voucherEditState(db, routerId, v, editNow);
      v.editable = state.editable;
      v.time_left_seconds = state.liveSeconds;
    }

    res.json({ vouchers, total, routerUsers });
  } catch (error) {
    console.error('Get vouchers error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/router/:routerId/generate', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const {
      count, profile, durationMinutes, dataLimitMb, prefix, codeLength, radiusProfileId,
      usePassword, price, voucherRule, validityMinutes,
    } = req.body;

    const quantity = Math.min(count || 1, 100);
    const codeLen = Math.min(Math.max(parseInt(codeLength) || 8, 4), 20);
    // The rule travels with the code: pausable (the customer may freeze the
    // clock, so the time must be used within validityMinutes) or consumable
    // (no pause - it burns until spent, so no deadline is stored).
    const rule = String(voucherRule || 'pausable') === 'consumable' ? 'consumable' : 'pausable';
    const validityValue = rule === 'consumable'
      ? 0
      : Math.min(Math.max(parseInt(validityMinutes) || 0, 0), 525600); // <= 1 year
    // Selling price per voucher (optional, for sales tracking / display).
    const priceValue = price === undefined || price === null || price === '' ? 0 : Number(price);
    if (!Number.isFinite(priceValue) || priceValue < 0 || priceValue > 1000000) {
      res.status(400).json({ error: 'price must be a number from 0 to 1000000' });
      return;
    }
    const db = getDb();

    const routerRow = db.prepare('SELECT * FROM routers WHERE id = ?').get(routerId) as any;
    if (!routerRow) {
      res.status(404).json({ error: 'Router not found' });
      return;
    }

    const isRadius = routerRow.auth_mode === 'radius';
    const rProfileId = radiusProfileId ? parseInt(radiusProfileId) : null;

    let radiusProfileName = 'default';
    if (isRadius && rProfileId) {
      const rp = db.prepare('SELECT name FROM radius_profiles WHERE id = ?').get(rProfileId) as any;
      if (rp) radiusProfileName = rp.name;
    }

    const vouchers: any[] = [];
    const insertStmt = db.prepare(
      `INSERT INTO vouchers (router_id, code, username, password, profile, duration_minutes, data_limit_mb, expires_at, radius_profile_id, price, voucher_rule, validity_minutes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const insertHotspotUserStmt = db.prepare(
      `INSERT INTO hotspot_users (router_id, username, password, comment, radius_profile_id, disabled)
       VALUES (?, ?, ?, ?, ?, 0)`
    );

    const insertMany = db.transaction(() => {
      for (let i = 0; i < quantity; i++) {
        const code = prefix ? `${prefix}-${generateCode(codeLen)}` : generateCode(codeLen);
        const username = code;

        // Voucher validity is NOT the session length: a 60-min voucher must
        // stay redeemable until it is used, not expire 60 min after it was
        // generated (expires_at = created + duration made every voucher
        // "expired" before a customer could ever enter it).
        insertStmt.run(
          routerId,
          code,
          username,
          null,
          isRadius ? radiusProfileName : (profile || 'default'),
          durationMinutes || null,
          dataLimitMb || null,
          null,
          isRadius ? rProfileId : null,
          priceValue,
          rule,
          validityValue
        );

        if (isRadius) {
          const password = usePassword ? generateCode(8) : '';
          insertHotspotUserStmt.run(
            routerId,
            username,
            password,
            `Voucher: ${code}`,
            rProfileId
          );
        }

        vouchers.push({
          code,
          username,
          password: null,
          profile: isRadius ? radiusProfileName : (profile || 'default'),
          durationMinutes,
          dataLimitMb,
          radiusProfileId: isRadius ? rProfileId : null,
          price: priceValue,
          voucherRule: rule,
          validityMinutes: validityValue,
        });
      }
    });

    insertMany();

    let mikrotikSuccess = 0;
    let mikrotikFailed = 0;

    if (mikroTikService.isConnected(routerId) && !isRadius) {
      for (const v of vouchers) {
        try {
          const hours = v.durationMinutes ? Math.floor(v.durationMinutes / 60) : 0;
          const mins = v.durationMinutes ? v.durationMinutes % 60 : 0;
          await mikroTikService.createHotspotUser(routerId, {
            username: v.username,
            profile: v.profile,
            uptimeLimit: v.durationMinutes ? `${hours}:${String(mins).padStart(2, '0')}:00` : undefined,
            comment: `Voucher: ${v.code}`,
          });
          mikrotikSuccess++;
        } catch (err) {
          mikrotikFailed++;
          console.error(`Failed to create hotspot user ${v.username}:`, (err as Error).message);
        }
      }
    }

    res.status(201).json({
      message: `Generated ${quantity} voucher(s)`,
      vouchers,
      mikrotik: {
        connected: mikroTikService.isConnected(routerId),
        success: mikrotikSuccess,
        failed: mikrotikFailed,
      },
    });
  } catch (error: any) {
    console.error('Generate vouchers error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.post('/router/:routerId/:voucherId/use', (req: Request, res: Response) => {
  try {
    const db = getDb();
    db.prepare(
      `UPDATE vouchers SET is_used = 1, used_at = datetime('now') WHERE id = ? AND is_used = 0`
    ).run(req.params.voucherId);

    res.json({ message: 'Voucher marked as used' });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/router/:routerId/:voucherId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const voucherId = req.params.voucherId;
    const db = getDb();

    const voucher = db
      .prepare('SELECT * FROM vouchers WHERE id = ? AND router_id = ?')
      .get(voucherId, routerId) as any;

    if (!voucher) {
      res.status(404).json({ error: 'Voucher not found' });
      return;
    }

    const routerRow = db.prepare('SELECT auth_mode FROM routers WHERE id = ?').get(routerId) as any;

    if (mikroTikService.isConnected(routerId) && routerRow?.auth_mode !== 'radius') {
      try {
        const routerUsers = await mikroTikService.getHotspotUsers(routerId);
        const routerUser = routerUsers.find((u: any) => u.name === voucher.username);
        if (routerUser && routerUser['.id']) {
          await mikroTikService.removeHotspotUser(routerId, routerUser['.id']);
        }
      } catch (err) {
        console.error('Failed to delete user from router:', (err as Error).message);
      }
    }

    if (routerRow?.auth_mode === 'radius') {
      db.prepare('DELETE FROM hotspot_users WHERE router_id = ? AND username = ?').run(routerId, voucher.username);
    }

    db.prepare('DELETE FROM vouchers WHERE id = ?').run(voucherId);
    res.json({ message: 'Voucher deleted' });
  } catch (error) {
    console.error('Delete voucher error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Editing an issued voucher: the code is the account identity, so it never
// changes - only what the code is worth (time, price, rule, profile).
//
// A code that was already redeemed still edits the time it handed out, as long
// as some of that time is alive (the customer's own remaining balance, not the
// calendar): the redemption's ledger lot is what the portal total, the CoA and
// `expiry_at` are derived from, so the edit is applied to that lot and the
// account is rebuilt from it. Once the granted time is spent (or its window
// passed) the code is history and stays locked.
router.put('/router/:routerId/:voucherId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const voucherId = parseInt(req.params.voucherId);
    const db = getDb();

    const voucher = db
      .prepare('SELECT * FROM vouchers WHERE id = ? AND router_id = ?')
      .get(voucherId, routerId) as any;

    if (!voucher) {
      res.status(404).json({ error: 'Voucher not found' });
      return;
    }

    const isUsed = Number(voucher.is_used) === 1;
    const editState = voucherEditState(db, routerId, voucher);
    if (!editState.editable) {
      res.status(400).json({
        error: isUsed
          ? 'The time this voucher granted has already run out, so it can no longer be edited'
          : 'This voucher can no longer be edited',
      });
      return;
    }

    const routerRow = db.prepare('SELECT auth_mode, radius_local_users FROM routers WHERE id = ?').get(routerId) as any;
    const isRadius = routerRow?.auth_mode === 'radius';
    const authMode = routerRow?.auth_mode || 'api';
    const hybridLocalUsers = Number(routerRow?.radius_local_users) === 1;
    const body = req.body || {};
    // What the code was worth before the edit: a used code's live lot only
    // moves by the DIFFERENCE, never to the new absolute value.
    const previousMinutes = Math.max(0, Number(voucher.duration_minutes) || 0);

    // Time: absent = keep, null/'' = unlimited, otherwise minutes.
    let durationMinutes: number | null = voucher.duration_minutes ?? null;
    if ('durationMinutes' in body) {
      if (body.durationMinutes === null || body.durationMinutes === '') {
        durationMinutes = null;
      } else {
        const mins = Math.floor(Number(body.durationMinutes));
        if (!Number.isFinite(mins) || mins < 0 || mins > 525600) {
          res.status(400).json({ error: 'durationMinutes must be a number from 0 to 525600' });
          return;
        }
        durationMinutes = mins > 0 ? mins : null;
      }
    }

    let price = Number(voucher.price) || 0;
    if ('price' in body) {
      price = body.price === null || body.price === '' ? 0 : Number(body.price);
      if (!Number.isFinite(price) || price < 0 || price > 1000000) {
        res.status(400).json({ error: 'price must be a number from 0 to 1000000' });
        return;
      }
    }

    // The rule decides whether the granted minutes may be paused. Consumable
    // time never expires, so it never stores a validity window.
    let rule = String(voucher.voucher_rule || 'pausable') === 'consumable' ? 'consumable' : 'pausable';
    if ('voucherRule' in body) {
      rule = String(body.voucherRule) === 'consumable' ? 'consumable' : 'pausable';
    }
    let validityMinutes = Number(voucher.validity_minutes) || 0;
    if ('validityMinutes' in body) {
      validityMinutes = Math.min(Math.max(parseInt(body.validityMinutes) || 0, 0), 525600);
    }
    if (rule === 'consumable') validityMinutes = 0;

    // A RADIUS voucher must keep a radius profile: that column is what puts it
    // on the RADIUS tab and what RADIUS auth reads when the code is entered.
    let radiusProfileId = voucher.radius_profile_id ?? null;
    let profileName = voucher.profile;
    if (isRadius && body.radiusProfileId !== undefined && body.radiusProfileId !== null && body.radiusProfileId !== '') {
      const requested = parseInt(body.radiusProfileId);
      if (!Number.isFinite(requested)) {
        res.status(400).json({ error: 'radiusProfileId must be a number' });
        return;
      }
      const prof = db
        .prepare('SELECT id, name FROM radius_profiles WHERE id = ? AND router_id = ?')
        .get(requested, routerId) as any;
      if (!prof) {
        res.status(400).json({ error: 'RADIUS profile not found for this router' });
        return;
      }
      radiusProfileId = prof.id;
      profileName = prof.name;
    }

    // API mode keeps the limit on the router. A code can already be online
    // before the list noticed (is_used is synced when the list is opened), and
    // recreating its router user would drop that customer - refuse first.
    // (A used code's local user is not recreated at all below.)
    if (!isUsed && authMode !== 'radius' && mikroTikService.isConnected(routerId)) {
      try {
        const sessions = await mikroTikService.getActiveSessions(routerId, { maxAgeMs: 0 });
        const wanted = String(voucher.username).toLowerCase();
        if (sessions.some((s: any) => String(s.user || '').toLowerCase() === wanted)) {
          res.status(409).json({ error: 'This code is online right now - edit it after the customer logs out' });
          return;
        }
      } catch {
        // A router that cannot list sessions must not block a panel edit.
      }
    }

    db.prepare(
      `UPDATE vouchers
          SET duration_minutes = ?, price = ?, voucher_rule = ?, validity_minutes = ?,
              radius_profile_id = ?, profile = ?
        WHERE id = ? AND router_id = ?`
    ).run(durationMinutes, price, rule, validityMinutes, radiusProfileId, profileName, voucherId, routerId);

    // RADIUS mode: the code's own login row carries the profile used to build
    // the reply attributes, so it must follow the edit.
    if (isRadius) {
      db.prepare('UPDATE hotspot_users SET radius_profile_id = ? WHERE router_id = ? AND username = ?')
        .run(radiusProfileId, routerId, voucher.username);
    }

    let routerSynced = false;
    let warning: string | undefined;

    if (isUsed) {
      // The code is already spent, but the time it granted is not: take the
      // edit onto the redemption's own lot and republish the account from it.
      const deltaSeconds = (Number(durationMinutes) || 0) * 60 - previousMinutes * 60;
      const applied = editState.tracked
        ? applyVoucherEditToLots(db, routerId, voucherId, {
            rule,
            validitySeconds: rule === 'consumable' ? 0 : validityMinutes * 60,
            deltaSeconds,
          })
        : { liveSeconds: 0, username: '', paused: false, touched: false };

      if (applied.touched) {
        const rebuilt = rebuildAccountTime(db, routerId, applied.username);
        // A paused account keeps its frozen balance in device_sessions and has
        // no wall clock to push; everyone else gets the new remaining time on
        // the live session (CoA in RADIUS, refreshed local user in API mode).
        if (!applied.paused) {
          await propagateTimeToRouter({
            db,
            routerId,
            macNoColon: normUser(applied.username),
            authMode,
            hybridLocalUsers,
            isExtend: deltaSeconds > 0,
            expiryAt: rebuilt.expiryAt,
            hadRemaining: true,
            accountUsername: applied.username,
            logTag: 'voucher-edit',
          });
        }
        routerSynced = true;
      } else {
        // Burned straight at the router login: RADIUS handed the minutes out
        // as a Session-Timeout and the panel keeps no ledger entry to move.
        warning = 'Saved - but this code was used directly at the router login, ' +
          'so the session that is already running keeps its own time';
      }
    } else if (authMode !== 'radius' && mikroTikService.isConnected(routerId)) {
      // API mode: the router holds the limit-uptime, so refresh the local login.
      // Unused guarantees nothing is online under it (the list handler marks
      // active logins used), so recreating the user cannot cut a session.
      try {
        const users = await mikroTikService.getHotspotUsers(routerId);
        const existing = users.find((u: any) => u.name === voucher.username);
        if (existing && existing['.id']) {
          await mikroTikService.removeHotspotUser(routerId, existing['.id']);
        }
        await mikroTikService.createHotspotUser(routerId, {
          username: voucher.username,
          profile: profileName,
          uptimeLimit: durationMinutes ? secondsToUptimeLimit(durationMinutes * 60) : undefined,
          comment: `Voucher: ${voucher.code}`,
        });
        routerSynced = true;
      } catch (err) {
        warning = 'Saved in the panel, but the router user could not be updated: ' + (err as Error).message;
        console.error('Voucher edit router sync failed:', (err as Error).message);
      }
    } else if (!isRadius) {
      warning = 'Saved in the panel only - the router is offline, so its hotspot user limit was not changed';
    }

    const updated = db.prepare('SELECT * FROM vouchers WHERE id = ?').get(voucherId);
    const after = voucherEditState(db, routerId, updated);
    res.json({
      message: 'Voucher updated',
      voucher: updated ? { ...(updated as any), editable: after.editable, time_left_seconds: after.liveSeconds } : updated,
      routerSynced,
      warning,
    });
  } catch (error) {
    console.error('Update voucher error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/router/:routerId/:code/lookup', (req: Request, res: Response) => {
  try {
    const db = getDb();
    const voucher = db
      .prepare('SELECT * FROM vouchers WHERE router_id = ? AND code = ?')
      .get(parseInt(req.params.routerId), req.params.code);

    if (!voucher) {
      res.status(404).json({ error: 'Voucher not found' });
      return;
    }

    res.json(voucher);
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/router/:routerId/print', (req: Request, res: Response) => {
  try {
    const rid = parseInt(req.params.routerId);
    const { voucherIds } = req.body;

    const db = getDb();
    let vouchers: any[];

    if (voucherIds && voucherIds.length > 0) {
      const placeholders = voucherIds.map(() => '?').join(',');
      vouchers = db
        .prepare(`SELECT * FROM vouchers WHERE router_id = ? AND id IN (${placeholders})`)
        .all(rid, ...voucherIds);
    } else {
      vouchers = db
        .prepare('SELECT * FROM vouchers WHERE router_id = ? AND is_used = 0 ORDER BY created_at DESC LIMIT 50')
        .all(rid);
    }

    res.json({ vouchers });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
