import { Router, Request, Response } from 'express';
import { getDb } from '../database';
import { mikroTikService, HotspotTeardownKey, HOTSPOT_TEARDOWN_ORDER } from '../services/mikrotik';
import { syncActiveDevices, listActiveDevices, deleteActiveDevice, updateActiveDevice,
  createActiveDevice, setActiveDeviceAccess, addActiveDeviceTime, DeviceError } from '../services/activeDevices';
import { syncSessionsWithDevices, listSessions, deleteSession } from '../services/deviceSessions';
import { listRadiusDevices, getRadiusDeviceDetail } from '../services/radiusDevices';
import { purgeOldSessions } from '../services/sessionCleanup';
import { authMiddleware } from '../middleware/auth';

const router = Router();

router.use(authMiddleware);

router.get('/router/:routerId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const db = getDb();

    const routerRow = db.prepare('SELECT * FROM routers WHERE id = ?').get(routerId) as any;
    if (!routerRow) {
      res.status(404).json({ error: 'Router not found' });
      return;
    }

    if (routerRow.auth_mode === 'radius') {
      const users = db
        .prepare('SELECT * FROM hotspot_users WHERE router_id = ? AND source = ? ORDER BY created_at DESC')
        .all(routerId, 'radius');
      res.json(users);
      return;
    }

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const users = await mikroTikService.getHotspotUsers(routerId);
    res.json(users);
  } catch (error: any) {
    console.error('Get hotspot users error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/local', (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const db = getDb();

    const users = db
      .prepare('SELECT * FROM hotspot_users WHERE router_id = ? ORDER BY created_at DESC')
      .all(routerId);
    res.json(users);
  } catch (error) {
    console.error('Get local hotspot users error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/router/:routerId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const { username, password, profile, uptimeLimit, bytesInQuota, bytesOutQuota, comment, radiusProfileId } = req.body;

    if (!username || !password || !profile) {
      res.status(400).json({ error: 'Username, password, and profile are required' });
      return;
    }

    const db = getDb();
    const routerRow = db.prepare('SELECT * FROM routers WHERE id = ?').get(routerId) as any;
    if (!routerRow) {
      res.status(404).json({ error: 'Router not found' });
      return;
    }

    if (mikroTikService.isConnected(routerId) && routerRow.auth_mode !== 'radius') {
      await mikroTikService.createHotspotUser(routerId, {
        username,
        password,
        profile,
        uptimeLimit,
        bytesInQuota,
        bytesOutQuota,
        comment,
      });
    }

    const source = routerRow.auth_mode === 'radius' ? 'radius' : 'api';

    db.prepare(
      `INSERT INTO hotspot_users (router_id, username, password, profile, uptime_limit, bytes_in_quota, bytes_out_quota, comment, source, radius_profile_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(routerId, username, password, profile, uptimeLimit || '00:00:00', bytesInQuota || 0, bytesOutQuota || 0, comment || null, source, radiusProfileId || null);

    res.status(201).json({ message: 'Hotspot user created successfully' });
  } catch (error: any) {
    console.error('Create hotspot user error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Numeric ids on purpose. A generic '/router/:routerId/:userId' declared here
// also matches every two-segment literal route below it, so PUT
// /router/1/anti-tethering arrived here with userId = NaN and answered
// 404 "User not found" before its own handler was ever reached. Both ids are
// database row ids, so digits are the only thing this route may claim.
router.put('/router/:routerId(\\d+)/:userId(\\d+)', (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const userId = parseInt(req.params.userId);
    const db = getDb();

    const user = db.prepare('SELECT * FROM hotspot_users WHERE id = ? AND router_id = ?').get(userId, routerId) as any;
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const { radiusProfileId, disabled, comment, bytesInQuota, bytesOutQuota } = req.body;

    const updates: string[] = [];
    const params: any[] = [];

    if (radiusProfileId !== undefined) {
      updates.push('radius_profile_id = ?');
      params.push(radiusProfileId || null);
    }
    if (disabled !== undefined) {
      updates.push('disabled = ?');
      params.push(disabled ? 1 : 0);
    }
    if (comment !== undefined) {
      updates.push('comment = ?');
      params.push(comment);
    }
    if (bytesInQuota !== undefined) {
      updates.push('bytes_in_quota = ?');
      params.push(bytesInQuota);
    }
    if (bytesOutQuota !== undefined) {
      updates.push('bytes_out_quota = ?');
      params.push(bytesOutQuota);
    }

    if (updates.length === 0) {
      res.status(400).json({ error: 'No fields to update' });
      return;
    }

    params.push(userId, routerId);
    db.prepare(`UPDATE hotspot_users SET ${updates.join(', ')} WHERE id = ? AND router_id = ?`).run(...params);

    res.json({ message: 'User updated' });
  } catch (error: any) {
    console.error('Update hotspot user error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.delete('/router/:routerId/:mikrotikUserId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const mikrotikUserId = req.params.mikrotikUserId;
    const db = getDb();

    const routerRow = db.prepare('SELECT * FROM routers WHERE id = ?').get(routerId) as any;

    if (routerRow?.auth_mode === 'radius') {
      // Read the username first: deleting the row must also drop the live
      // session, otherwise RADIUS keeps honouring the Session-Timeout it
      // already granted and the device stays online with no account.
      const doomed = db
        .prepare('SELECT username FROM hotspot_users WHERE id = ? AND router_id = ?')
        .get(mikrotikUserId, routerId) as any;
      db.prepare('DELETE FROM hotspot_users WHERE id = ? AND router_id = ?').run(mikrotikUserId, routerId);
      if (doomed?.username) {
        mikroTikService
          .kickActiveSession(routerId, { username: String(doomed.username) })
          .catch((err: Error) => console.error('Delete hotspot user: kick failed:', err.message));
      }
      res.json({ message: 'Hotspot user removed successfully' });
      return;
    }

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    await mikroTikService.removeHotspotUser(routerId, mikrotikUserId);
    res.json({ message: 'Hotspot user removed successfully' });
  } catch (error: any) {
    console.error('Delete hotspot user error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.post('/router/:routerId/:mikrotikUserId/disable', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const mikrotikUserId = req.params.mikrotikUserId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    await mikroTikService.disableHotspotUser(routerId, mikrotikUserId);
    res.json({ message: 'User disabled' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/router/:routerId/:mikrotikUserId/enable', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const mikrotikUserId = req.params.mikrotikUserId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    await mikroTikService.enableHotspotUser(routerId, mikrotikUserId);
    res.json({ message: 'User enabled' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Remove local hotspot users whose name looks like a MAC (12 hex). Used when a
// router runs in RADIUS mode so devices authenticate via RADIUS ONLY and can't
// be shadowed by leftover local users.
router.post('/router/:routerId/purge-local-mac-users', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const users = await mikroTikService.getHotspotUsers(routerId);
    // Device users are MAC-named or named like a rate/voucher (`240m,10,1,TEST1`).
    const isDeviceUserName = (name: any) => {
      const s = String(name || '').trim();
      if (!s) return false;
      const isMacLike = /^[0-9a-fA-F]{2}([:-]?[0-9a-fA-F]{2}){5}$/.test(s) || /^[0-9a-fA-F]{12}$/.test(s);
      return isMacLike || s.includes(',');
    };
    const macUsers = (Array.isArray(users) ? users : []).filter((u: any) => u['.id'] && isDeviceUserName(u.name));

    let removed = 0;
    for (const u of macUsers) {
      try {
        await mikroTikService.removeHotspotUser(routerId, u['.id']);
        removed++;
      } catch (e: any) {
        console.error(`purge-local-mac-users: failed to remove ${u.name}:`, e.message);
      }
    }

    res.json({ message: `Removed ${removed} local device user(s) from the router`, removed, total: macUsers.length });
  } catch (error: any) {
    console.error('Purge local MAC users error:', error);
    res.status(500).json({ error: error.message });
  }
});

// RADIUS > Clean old sessions: drops finished accounting rows and stale device
// mirror rows so the Devices tab stops loading a growing pile of history.
// Without `confirm: true` the call only reports what it would remove (the purge
// runs inside a transaction and is rolled back), so the UI can show real counts
// in its confirmation prompt.
router.post('/router/:routerId/purge-old-sessions', (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId, 10);
    const report = purgeOldSessions(routerId, {
      days: req.body?.days,
      confirm: req.body?.confirm === true,
    });
    const counted = `${report.total} old record${report.total === 1 ? '' : 's'} ` +
      `(${report.radiusSessions} finished sessions, ${report.deviceSessions} idle tokens, ` +
      `${report.devices} stale devices) older than ${report.days} day${report.days === 1 ? '' : 's'}`;
    res.json({
      ...report,
      message: report.dryRun ? `Would remove ${counted}` : `Removed ${counted}`,
    });
  } catch (error: any) {
    console.error('Purge old sessions error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/active', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const connections = await mikroTikService.getActiveConnections(routerId);
    res.json(connections);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/router/:routerId/active/:activeId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const activeId = req.params.activeId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    await mikroTikService.removeActiveConnection(routerId, activeId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Permanent active-device list: syncs the live MikroTik sessions (hostname/MAC
// enriched from /ip/dhcp/server/lease) into the local database and returns every
// device ever seen, so rows survive after a session ends.
router.get('/router/:routerId/devices', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (mikroTikService.isConnected(routerId)) {
      try {
        const live = await mikroTikService.getActiveConnections(routerId);
        syncActiveDevices(routerId, live);
        syncSessionsWithDevices(routerId, live);
      } catch (syncError: any) {
        console.error('Active devices sync error:', syncError.message);
      }
    } else {
      // Router offline: keep stored rows as-is instead of marking everyone offline.
      syncActiveDevices(routerId, null);
    }

    res.json(listActiveDevices(routerId));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// RADIUS > Devices: the same device table folded into one row per physical
// device, grouped by the permanent portal token (RADIUS page).
router.get('/router/:routerId/radius-devices', (req: Request, res: Response) => {
  try {
    res.json(listRadiusDevices(parseInt(req.params.routerId, 10) || 1));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// One device screen: live row, session chain (including the MACs left behind
// by a randomised MAC), MAC history, account flags and RADIUS accounting.
router.get('/router/:routerId/radius-devices/:key', (req: Request, res: Response) => {
  try {
    const detail = getRadiusDeviceDetail(parseInt(req.params.routerId, 10) || 1, req.params.key);
    if (!detail) {
      res.status(404).json({ error: 'Device not found' });
      return;
    }
    res.json(detail);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/router/:routerId/devices', (req: Request, res: Response) => {
  try {
    const device = createActiveDevice(Number(req.params.routerId), req.body);
    res.status(201).json({ message: 'Device created', device });
  } catch (error: any) {
    res.status(error instanceof DeviceError ? error.status : 500).json({ error: error.message });
  }
});

router.put('/router/:routerId/devices/:deviceId/access', async (req: Request, res: Response) => {
  try {
    res.json(await setActiveDeviceAccess(Number(req.params.routerId), Number(req.params.deviceId), req.body?.mode));
  } catch (error: any) {
    res.status(error instanceof DeviceError ? error.status : 500).json({ error: error.message });
  }
});

router.post('/router/:routerId/devices/:deviceId/extend', async (req: Request, res: Response) => {
  try {
    res.json(await addActiveDeviceTime(Number(req.params.routerId), Number(req.params.deviceId), req.body?.minutes));
  } catch (error: any) {
    res.status(error instanceof DeviceError ? error.status : 500).json({ error: error.message });
  }
});

// Edit a stored device (currently the hostname override).
router.put('/router/:routerId/devices/:deviceId', (req: Request, res: Response) => {
  try {
    const routerId = Number(req.params.routerId);
    const deviceId = Number(req.params.deviceId);

    if (!Number.isSafeInteger(routerId) || routerId <= 0 || !Number.isSafeInteger(deviceId) || deviceId <= 0) {
      res.status(400).json({ error: 'Invalid device id' });
      return;
    }
    if (typeof req.body?.hostname !== 'string') {
      res.status(400).json({ error: 'hostname (string) is required' });
      return;
    }

    const updated = updateActiveDevice(routerId, deviceId, { hostname: req.body.hostname });
    if (!updated) {
      res.status(404).json({ error: 'Device not found' });
      return;
    }

    res.json({ message: 'Device updated', device: updated });
  } catch (error: any) {
    console.error('Update active device error:', error);
    res.status(error instanceof DeviceError ? error.status : 500).json({ error: error.message });
  }
});

router.delete('/router/:routerId/devices/:deviceId', async (req: Request, res: Response) => {
  try {
    const routerId = Number(req.params.routerId);
    const deviceId = Number(req.params.deviceId);

    if (!Number.isFinite(deviceId)) {
      res.status(400).json({ error: 'Invalid device id' });
      return;
    }

    const removed = await deleteActiveDevice(routerId, deviceId);
    if (!removed) {
      res.status(404).json({ error: 'Device not found' });
      return;
    }

    res.json({ message: 'Device record and managed access rules removed. Reconnecting devices may be discovered again.' });
  } catch (error: any) {
    res.status(error instanceof DeviceError ? error.status : 500).json({ error: error.message });
  }
});

// ---------------------------------------------------------------------------
// Device session tokens (roaming)
// ---------------------------------------------------------------------------

// Admin listing of every issued session token for a router.
router.get('/router/:routerId/sessions', (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    res.json(listSessions(routerId));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Revoke a token so the device gets a fresh session on its next visit.
router.delete('/router/:routerId/sessions/:sessionId', (req: Request, res: Response) => {
  try {
    const sessionId = parseInt(req.params.sessionId);
    if (!Number.isFinite(sessionId)) {
      res.status(400).json({ error: 'Invalid session id' });
      return;
    }
    if (!deleteSession(sessionId)) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json({ message: 'Session token revoked' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/profiles', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const profiles = await mikroTikService.getHotspotProfiles(routerId);
    res.json(profiles);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/pools', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const pools = await mikroTikService.getAddressPools(routerId);
    res.json(pools);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/router/:routerId/profiles', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const result = await mikroTikService.createHotspotProfile(routerId, req.body);
    res.status(201).json({ message: 'Server profile created successfully', data: result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/router/:routerId/profile/:profileId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const profileId = req.params.profileId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const result = await mikroTikService.updateHotspotProfile(routerId, profileId, req.body);
    res.json({ message: 'Server profile updated successfully', data: result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/router/:routerId/profile/:profileId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const profileId = req.params.profileId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    await mikroTikService.deleteHotspotProfile(routerId, profileId);
    res.json({ message: 'Server profile deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/hosts', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const [hosts, leases] = await Promise.all([
      mikroTikService.getHotspotHosts(routerId),
      mikroTikService.getDhcpLeases(routerId),
    ]);

    const leaseMap = new Map<string, string>();
    for (const lease of leases) {
      if (lease['mac-address'] && lease['host-name']) {
        leaseMap.set(lease['mac-address'].toLowerCase(), lease['host-name']);
      }
    }

    const enrichedHosts = hosts.map((host: any) => ({
      ...host,
      'host-name': leaseMap.get(host['mac-address']?.toLowerCase() || '') || host['host-name'] || '',
    }));

    res.json(enrichedHosts);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/servers', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const servers = await mikroTikService.getHotspotServers(routerId);
    res.json(servers);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/router/:routerId/servers', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const result = await mikroTikService.createHotspotServer(routerId, req.body);
    res.status(201).json({ message: 'Hotspot server created successfully', data: result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/router/:routerId/server/:serverId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const serverId = req.params.serverId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const result = await mikroTikService.updateHotspotServer(routerId, serverId, req.body);
    res.json({ message: 'Hotspot server updated successfully', data: result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// What the Hotspot Setup wizard left on the router for this server, so the
// delete dialog can offer each part separately.
router.get('/router/:routerId/server/:serverId/teardown', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const serverId = req.params.serverId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const plan = await mikroTikService.getHotspotTeardown(routerId, serverId);
    res.json(plan);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/router/:routerId/server/:serverId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const serverId = req.params.serverId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    // ?purge=pool,dhcpServer,... - only the groups the operator ticked.
    const allowed = new Set<string>(HOTSPOT_TEARDOWN_ORDER);
    const purge = String(req.query.purge || '')
      .split(',')
      .map((key) => key.trim())
      .filter((key) => allowed.has(key)) as HotspotTeardownKey[];

    const result = await mikroTikService.deleteHotspotServer(routerId, serverId, purge);
    res.json({ message: 'Hotspot server deleted successfully', data: result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/walled-garden', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const entries = await mikroTikService.getWalledGarden(routerId);
    res.json(entries);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/router/:routerId/walled-garden', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const result = await mikroTikService.createWalledGarden(routerId, req.body);
    res.status(201).json({ message: 'Walled garden entry created successfully', data: result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/router/:routerId/walled-garden/:entryId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const entryId = req.params.entryId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const result = await mikroTikService.updateWalledGarden(routerId, entryId, req.body);
    res.json({ message: 'Walled garden entry updated successfully', data: result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/router/:routerId/walled-garden/:entryId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const entryId = req.params.entryId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    await mikroTikService.deleteWalledGarden(routerId, entryId);
    res.json({ message: 'Walled garden entry deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Anti-tethering: forwarded traffic reaches the hotspot clients with TTL 1
// (IPv6: hop limit 1), so a shared/tethered link dies one hop past the paying
// device while that device itself keeps working. The state is read back from
// the router's tagged mangle rules, never from a panel-side flag.
router.get('/router/:routerId/anti-tethering', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    res.json(await mikroTikService.getAntiTethering(routerId));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/router/:routerId/anti-tethering', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ error: 'Send { "enabled": true } or { "enabled": false }' });
      return;
    }

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const state = await mikroTikService.setAntiTethering(routerId, req.body.enabled);
    res.json(state);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/cookie', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const cookie = await mikroTikService.getHotspotCookie(routerId);
    res.json(cookie || {});
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/router/:routerId/cookie', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const result = await mikroTikService.setHotspotCookie(routerId, req.body);
    res.json({ message: 'Cookie settings updated successfully', data: result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/cookies', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const cookies = await mikroTikService.getHotspotCookies(routerId);
    res.json(cookies);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/router/:routerId/cookie/:cookieId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const cookieId = req.params.cookieId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    await mikroTikService.deleteHotspotCookie(routerId, cookieId);
    res.json({ message: 'Cookie deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/user-profiles', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const profiles = await mikroTikService.getUserProfiles(routerId);
    res.json(profiles);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/router/:routerId/user-profiles', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const result = await mikroTikService.createUserProfile(routerId, req.body);
    res.status(201).json({ message: 'User profile created successfully', data: result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/router/:routerId/user-profile/:profileId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const profileId = req.params.profileId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const result = await mikroTikService.updateUserProfile(routerId, profileId, req.body);
    res.json({ message: 'User profile updated successfully', data: result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/router/:routerId/user-profile/:profileId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const profileId = req.params.profileId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    await mikroTikService.deleteUserProfile(routerId, profileId);
    res.json({ message: 'User profile deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/ip-bindings', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const bindings = await mikroTikService.getIpBindings(routerId);
    res.json(bindings);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/router/:routerId/ip-bindings', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const result = await mikroTikService.createIpBinding(routerId, req.body);
    res.status(201).json({ message: 'IP binding created successfully', data: result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/router/:routerId/ip-binding/:bindingId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const bindingId = req.params.bindingId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const result = await mikroTikService.updateIpBinding(routerId, bindingId, req.body);
    res.json({ message: 'IP binding updated successfully', data: result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/router/:routerId/ip-binding/:bindingId', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const bindingId = req.params.bindingId;

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    await mikroTikService.deleteIpBinding(routerId, bindingId);
    res.json({ message: 'IP binding deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/router/:routerId/setup', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const {
      interface: interfaceName,
      address,
      poolStart,
      poolEnd,
      dnsServers,
      dnsName,
      adminUsername,
      adminPassword,
    } = req.body;

    if (!interfaceName || !address || !poolStart || !poolEnd || !dnsName || !adminUsername || !adminPassword) {
      res.status(400).json({ error: 'Missing required fields' });
      return;
    }

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const result = await mikroTikService.setupHotspot(routerId, {
      interface: interfaceName,
      address,
      poolStart,
      poolEnd,
      dnsServers: dnsServers || '8.8.8.8,8.8.4.4',
      dnsName,
      adminUsername,
      adminPassword,
    });

    res.json({ message: 'Hotspot setup completed successfully', data: result });
  } catch (error: any) {
    console.error('Hotspot setup error:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
