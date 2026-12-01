import { RouterOSAPI } from 'node-routeros';
import net from 'net';
import crypto from 'crypto';
import { Client as SSHClient } from 'ssh2';
import {
  TetherTargets, coveredNetworks, isTetherRule, missingTargets,
  targetFamily, tetherRule, tetherTargets,
} from './antiTether';

export interface RouterConnection {
  id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  password: string;
  useRestApi?: boolean;
}

export interface RouterSystemInfo {
  cpuLoad: number;
  memoryTotal: number;
  memoryUsed: number;
  uptime: number;
  version: string;
  boardName: string;
  identity: string;
}

export interface HotspotUser {
  '.id': string;
  name: string;
  password: string;
  profile: string;
  uptime?: string;
  'limit-uptime'?: string;
  'uptime-limit'?: string;
  'bytes-in-quota'?: number;
  'bytes-out-quota'?: number;
  comment?: string;
  disabled?: string;
}

export interface ActiveConnection {
  '.id': string;
  user: string;
  address: string;
  mac: string;
  hostname?: string;
  uptime: string;
  'bytes-in': number;
  'bytes-out': number;
  'session-time-left'?: string;
  'idle-time'?: string;
  'login-by'?: string;
  'rx-rate'?: string;
  'tx-rate'?: string;
}

/** Objects the Hotspot Setup wizard can leave behind for one server. */
export type HotspotTeardownKey =
  | 'users'
  | 'userProfile'
  | 'profile'
  | 'dhcpLeases'
  | 'dhcpServer'
  | 'dhcpNetwork'
  | 'pool'
  | 'address'
  | 'vlan';

export interface HotspotTeardownItem {
  id: string;
  label: string;
}

export interface HotspotTeardownGroup {
  key: HotspotTeardownKey;
  title: string;
  detail: string;
  items: HotspotTeardownItem[];
  /** false when the objects are still used elsewhere and must stay. */
  removable: boolean;
  blockedReason?: string;
}

export interface HotspotTeardownPlan {
  server: { id: string; name: string; interface: string; profile: string; pool: string };
  groups: HotspotTeardownGroup[];
}

export interface HotspotTeardownResult {
  deleted: string[];
  skipped: { group: HotspotTeardownKey; label: string; reason: string }[];
  failed: { group: HotspotTeardownKey; label: string; error: string }[];
}

/**
 * Dependants first, the interface last: RouterOS refuses to drop an object that
 * something else still points at.
 */
export const HOTSPOT_TEARDOWN_ORDER: HotspotTeardownKey[] = [
  'users',
  'userProfile',
  'profile',
  'dhcpLeases',
  'dhcpServer',
  'dhcpNetwork',
  'pool',
  'address',
  'vlan',
];

/**
 * One hotspot active entry, reduced to what identity decisions need: who it is
 * and how much time it has left. Building the full ActiveConnection (hostnames,
 * rates) for that answer meant reading the hotspot-host and DHCP-lease tables
 * on every keep-alive, which is ~160 KB and ~140 ms of router time per call.
 */
export interface ActiveSession {
  id: string;
  /** Lower-case, colon separated, as RouterOS reports it. */
  mac: string;
  user: string;
  address: string;
  server: string;
  'session-time-left'?: string;
}

export interface PppActive {
  '.id': string;
  name: string;
  service: string;
  caller: string;
  address: string;
  uptime: string;
  'bytes-in': number;
  'bytes-out': number;
  'encoding'?: string;
}

export interface PppSecret {
  '.id': string;
  name: string;
  password: string;
  profile: string;
  service: string;
  'local-address'?: string;
  'remote-address'?: string;
  comment?: string;
  disabled?: string;
}

/**
 * Everything /interface pppoe-server server needs to accept connections.
 *
 * RouterOS does NOT let you name a PPPoE server: the record is identified by its
 * `.id` and by the (interface, service-name) pair, which is also the combination
 * RouterOS enforces as unique. The panel derives a display name from that pair.
 * New servers are created `disabled` by RouterOS itself, so nothing answers a
 * PADI until the operator turns the server on.
 */
export type PppoeServerData = {
  interface?: string;
  'service-name'?: string;
  'default-profile'?: string;
  authentication?: string;
  'one-session-per-host'?: boolean | string;
  'max-sessions'?: number | string;
  'max-mtu'?: number | string;
  'max-mru'?: number | string;
  'keepalive-timeout'?: string | number;
  comment?: string;
  disabled?: boolean | string;
}

/**
 * RouterOS takes booleans as `yes`/`no`. Empty strings are kept on purpose: an
 * empty `service-name` ("match any") or `comment` has to overwrite the previous
 * value when the panel edits a server.
 */
function toRouterParams(data: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'boolean') out[key] = value ? 'yes' : 'no';
    else out[key] = value;
  }
  return out;
}

class MikroTikService {
  private connections: Map<number, RouterOSAPI> = new Map();
  private routerConfigs: Map<number, RouterConnection> = new Map();
  private reconnectTimers: Map<number, NodeJS.Timeout> = new Map();
  private reconnectAttempts: Map<number, number> = new Map();
  private hasFlashCache: Map<number, boolean> = new Map();
  private rateHistory: Map<string, { bytesIn: number; bytesOut: number; timestamp: number }> = new Map();
  private lastActiveCount: Map<number, number> = new Map();
  private readonly MAX_RECONNECT_ATTEMPTS = 5;
  private readonly RECONNECT_DELAY = 5000;

  /*
   * The router's REST/API service is the panel's scarcest resource, and it is
   * single: every read queues behind the one before it. One full device
   * inventory is three tables (~175 ms, ~175 KB - the DHCP lease table alone is
   * 98 KB), and every portal check-session used to start its own. With 100 open
   * portals polling every 5s that is ~3500 ms of router time per second: the
   * router never catches up, restore requests wait behind hundreds of reads,
   * and the Pi's CPU stays at 2% because it is only waiting.
   *
   * So readers share one read: the cache serves repeats, and `*InFlight` makes
   * concurrent callers await the same fetch instead of queueing their own.
   * Names (hotspot host + DHCP lease) change rarely, so they get a longer life
   * than the session list they decorate.
   */
  private activeCache: Map<number, { at: number; rows: ActiveConnection[] }> = new Map();
  private activeInFlight: Map<number, Promise<ActiveConnection[]>> = new Map();
  private sessionCache: Map<number, { at: number; rows: ActiveSession[] }> = new Map();
  private sessionInFlight: Map<number, Promise<ActiveSession[]>> = new Map();
  private nameCache: Map<number, { at: number; byMac: Map<string, string>; byIp: Map<string, string>; macByIp: Map<string, string> }> = new Map();
  private readonly ACTIVE_CACHE_MS = 2000;
  private readonly SESSION_CACHE_MS = 1500;
  private readonly NAME_CACHE_MS = 10000;

  private async restApiCall(
    router: RouterConnection,
    method: string,
    path: string,
    body?: any
  ): Promise<any> {
    const protocol = router.port === 443 ? 'https' : 'http';
    const url = `${protocol}://${router.host}:${router.port}/rest${path}`;
    const auth = Buffer.from(`${router.username}:${router.password}`).toString('base64');

    const options: RequestInit = {
      method,
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/json',
      },
    };

    if (body) {
      options.body = JSON.stringify(body);
    }

    const response = await fetch(url, options);

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`REST API ${method} ${path} failed: ${response.status} ${response.statusText}`, errorText);
      throw new Error(`REST API error: ${response.status} ${response.statusText} - ${errorText}`);
    }

    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  async connect(router: RouterConnection): Promise<void> {
    if (this.connections.has(router.id)) {
      await this.disconnect(router.id);
    }

    this.routerConfigs.set(router.id, router);
    this.reconnectAttempts.set(router.id, 0);

    if (router.useRestApi) {
      console.log(`REST API mode for router: ${router.name} (${router.host}:${router.port})`);
      return;
    }

    const client = new RouterOSAPI({
      host: router.host,
      port: router.port,
      user: router.username,
      password: router.password,
      timeout: 30,
      keepalive: true,
    });

    client.on('error', (err) => {
      console.error(`Router ${router.id} (${router.host}) error:`, err.message);
      if (this.connections.has(router.id)) {
        this.connections.delete(router.id);
        this.scheduleReconnect(router.id);
      }
    });

    try {
      await client.connect();
      this.connections.set(router.id, client);
      this.reconnectAttempts.set(router.id, 0);
      console.log(`Connected to router: ${router.name} (${router.host})`);
    } catch (err) {
      console.error(`Failed to connect to router ${router.id} (${router.host}):`, (err as Error).message);
      this.scheduleReconnect(router.id);
      throw err;
    }
  }

  private scheduleReconnect(routerId: number): void {
    const attempts = this.reconnectAttempts.get(routerId) || 0;
    if (attempts >= this.MAX_RECONNECT_ATTEMPTS) {
      console.warn(`Router ${routerId} reached max reconnection attempts`);
      return;
    }

    const existingTimer = this.reconnectTimers.get(routerId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const delay = this.RECONNECT_DELAY * Math.pow(2, attempts);
    console.log(`Scheduling reconnect for router ${routerId} in ${delay}ms (attempt ${attempts + 1})`);

    const timer = setTimeout(async () => {
      const config = this.routerConfigs.get(routerId);
      if (!config) return;

      this.reconnectAttempts.set(routerId, attempts + 1);
      try {
        await this.connect(config);
      } catch (err) {
        console.error(`Reconnection failed for router ${routerId}:`, (err as Error).message);
      }
    }, delay);

    this.reconnectTimers.set(routerId, timer);
  }

  async disconnect(routerId: number): Promise<void> {
    const timer = this.reconnectTimers.get(routerId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(routerId);
    }

    this.routerConfigs.delete(routerId);
    this.reconnectAttempts.delete(routerId);

    const conn = this.connections.get(routerId);
    if (conn) {
      conn.removeAllListeners('error');
      try {
        await conn.close();
      } catch {
        // Ignore close errors on already-dead connections
      }
      this.connections.delete(routerId);
    }
  }

  isConnected(routerId: number): boolean {
    const config = this.routerConfigs.get(routerId);
    if (config?.useRestApi) {
      return true;
    }
    const conn = this.connections.get(routerId);
    return conn !== undefined && conn.connected;
  }

  private getClient(routerId: number): RouterOSAPI {
    const conn = this.connections.get(routerId);
    if (!conn || !conn.connected) {
      throw new Error(`Router ${routerId} is not connected`);
    }
    return conn;
  }

  async getSystemInfo(routerId: number): Promise<RouterSystemInfo> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const [resource, identity] = await Promise.all([
        this.restApiCall(config, 'GET', '/system/resource'),
        this.restApiCall(config, 'GET', '/system/identity'),
      ]);

      const res = Array.isArray(resource) ? resource[0] : resource;
      const ident = Array.isArray(identity) ? identity[0] : identity;

      const memTotal = parseInt(res?.['total-memory'] || '0');
      const memUsed = parseInt(res?.['used-memory'] || '0');

      return {
        cpuLoad: parseInt(res?.['cpu-load'] || '0'),
        memoryTotal: memTotal,
        memoryUsed: memUsed,
        uptime: this.parseUptime(res?.uptime || '0'),
        version: res?.version || 'unknown',
        boardName: res?.['board-name'] || 'unknown',
        identity: ident?.name || 'unknown',
      };
    }

    const client = this.getClient(routerId);

    try {
      const [resource, identity] = await Promise.all([
        client.write('/system/resource/print'),
        client.write('/system/identity/print'),
      ]);

      const res = resource[0] as any;
      const ident = identity[0] as any;

      const memTotal = parseInt(res['total-memory'] || '0');
      const memUsed = parseInt(res['used-memory'] || '0');

      return {
        cpuLoad: parseInt(res['cpu-load'] || '0'),
        memoryTotal: memTotal,
        memoryUsed: memUsed,
        uptime: this.parseUptime(res['uptime'] || '0'),
        version: res['version'] || 'unknown',
        boardName: res['board-name'] || 'unknown',
        identity: ident['name'] || 'unknown',
      };
    } catch (err) {
      console.error(`getSystemInfo failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getHotspotUsers(routerId: number): Promise<HotspotUser[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const users = await this.restApiCall(config, 'GET', '/ip/hotspot/user');
      return Array.isArray(users) ? users : [];
    }

    const client = this.getClient(routerId);
    try {
      const users = await client.write('/ip/hotspot/user/print');
      return users as HotspotUser[];
    } catch (err) {
      console.error(`getHotspotUsers failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async createHotspotUser(
    routerId: number,
    user: {
      username: string;
      password?: string;
      profile: string;
      uptimeLimit?: string;
      bytesInQuota?: number;
      bytesOutQuota?: number;
      comment?: string;
    }
  ): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const body: any = {
        name: user.username,
        profile: user.profile,
      };
      if (user.password) body.password = user.password;
      if (user.uptimeLimit) body['limit-uptime'] = user.uptimeLimit;
      if (user.bytesInQuota) body['bytes-in-quota'] = user.bytesInQuota;
      if (user.bytesOutQuota) body['bytes-out-quota'] = user.bytesOutQuota;
      if (user.comment) body.comment = user.comment;

      await this.restApiCall(config, 'POST', '/ip/hotspot/user/add', body);
      return;
    }

    const client = this.getClient(routerId);

    const command: string[] = [
      `=name=${user.username}`,
      `=profile=${user.profile}`,
    ];

    if (user.password) command.push(`=password=${user.password}`);

    if (user.uptimeLimit) command.push(`=limit-uptime=${user.uptimeLimit}`);
    if (user.bytesInQuota) command.push(`=bytes-in-quota=${user.bytesInQuota}`);
    if (user.bytesOutQuota) command.push(`=bytes-out-quota=${user.bytesOutQuota}`);
    if (user.comment) command.push(`=comment=${user.comment}`);

    try {
      await client.write('/ip/hotspot/user/add', command);
    } catch (err) {
      console.error(`createHotspotUser failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async removeHotspotUser(routerId: number, userId: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `/ip/hotspot/user/${userId}`);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write('/ip/hotspot/user/remove', [`.id=${userId}`]);
    } catch (err) {
      console.error(`removeHotspotUser failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async disableHotspotUser(routerId: number, userId: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'POST', `/ip/hotspot/user/${userId}/disable`);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write('/ip/hotspot/user/disable', [`.id=${userId}`]);
    } catch (err) {
      console.error(`disableHotspotUser failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async enableHotspotUser(routerId: number, userId: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'POST', `/ip/hotspot/user/${userId}/enable`);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write('/ip/hotspot/user/enable', [`.id=${userId}`]);
    } catch (err) {
      console.error(`enableHotspotUser failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getPppActive(routerId: number): Promise<PppActive[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const result = await this.restApiCall(config, 'GET', '/ppp/active');
      return Array.isArray(result) ? result : [];
    }

    const client = this.getClient(routerId);
    try {
      const connections = await client.write('/ppp/active/print') as any[];
      return connections;
    } catch (err) {
      console.error(`getPppActive failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getPppSecrets(routerId: number): Promise<PppSecret[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const result = await this.restApiCall(config, 'GET', '/ppp/secret');
      return Array.isArray(result) ? result : [];
    }

    const client = this.getClient(routerId);
    try {
      const secrets = await client.write('/ppp/secret/print') as any[];
      return secrets;
    } catch (err) {
      console.error(`getPppSecrets failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async createPppSecret(
    routerId: number,
    data: {
      name: string;
      password: string;
      profile: string;
      service?: string;
      localAddress?: string;
      remoteAddress?: string;
      comment?: string;
    }
  ): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const body: any = {
        name: data.name,
        password: data.password,
        profile: data.profile,
        service: data.service || 'pppoe',
      };
      if (data.localAddress) body['local-address'] = data.localAddress;
      if (data.remoteAddress) body['remote-address'] = data.remoteAddress;
      if (data.comment) body.comment = data.comment;

      await this.restApiCall(config, 'POST', '/ppp/secret/add', body);
      return;
    }

    const client = this.getClient(routerId);
    const command: string[] = [
      `=name=${data.name}`,
      `=password=${data.password}`,
      `=profile=${data.profile}`,
      `=service=${data.service || 'pppoe'}`,
    ];
    if (data.localAddress) command.push(`=local-address=${data.localAddress}`);
    if (data.remoteAddress) command.push(`=remote-address=${data.remoteAddress}`);
    if (data.comment) command.push(`=comment=${data.comment}`);

    try {
      await client.write('/ppp/secret/add', command);
    } catch (err) {
      console.error(`createPppSecret failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async removePppSecret(routerId: number, id: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `/ppp/secret/${id}`);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write('/ppp/secret/remove', [`.id=${id}`]);
    } catch (err) {
      console.error(`removePppSecret failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async disablePppSecret(routerId: number, id: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'POST', `/ppp/secret/${id}/disable`);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write('/ppp/secret/disable', [`.id=${id}`]);
    } catch (err) {
      console.error(`disablePppSecret failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async enablePppSecret(routerId: number, id: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'POST', `/ppp/secret/${id}/enable`);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write('/ppp/secret/enable', [`.id=${id}`]);
    } catch (err) {
      console.error(`enablePppSecret failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  /**
   * Change the profile of an existing secret by username. RouterOS cannot
   * rename a secret and re-adding one drops the live session, so billing
   * (cut-off / restore) always edits in place. Returns false when the secret
   * is not on the router - the caller decides whether that is an error.
   */
  async setPppSecretProfile(routerId: number, name: string, profile: string): Promise<boolean> {
    const config = this.routerConfigs.get(routerId);

    try {
      if (config?.useRestApi) {
        const secrets = await this.restApiCall(config, 'GET', `/ppp/secret?name=${encodeURIComponent(name)}`);
        const secret = Array.isArray(secrets) ? secrets.find((s: any) => s.name === name) : null;
        if (!secret || !secret['.id']) return false;
        await this.restApiCall(config, 'PATCH', `/ppp/secret/${secret['.id']}`, { profile });
        return true;
      }

      const client = this.getClient(routerId);
      const secrets = await client.write('/ppp/secret/print', [`=?name=${name}`]) as any[];
      const secret = Array.isArray(secrets) && secrets.length > 0 ? secrets[0] : null;
      if (!secret || !secret['.id']) return false;
      await client.write('/ppp/secret/set', [`=.id=${secret['.id']}`, `=profile=${profile}`]);
      return true;
    } catch (err) {
      console.error(`setPppSecretProfile failed for ${name} on router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  /**
   * Set a free-form field on a secret by username (used for the due-date stamp
   * we keep in `comment`).
   */
  async setPppSecretAttribute(routerId: number, name: string, attr: string, value: string): Promise<boolean> {
    const config = this.routerConfigs.get(routerId);

    try {
      if (config?.useRestApi) {
        const secrets = await this.restApiCall(config, 'GET', `/ppp/secret?name=${encodeURIComponent(name)}`);
        const secret = Array.isArray(secrets) ? secrets.find((s: any) => s.name === name) : null;
        if (!secret || !secret['.id']) return false;
        await this.restApiCall(config, 'PATCH', `/ppp/secret/${secret['.id']}`, { [attr]: value });
        return true;
      }

      const client = this.getClient(routerId);
      const secrets = await client.write('/ppp/secret/print', [`=?name=${name}`]) as any[];
      const secret = Array.isArray(secrets) && secrets.length > 0 ? secrets[0] : null;
      if (!secret || !secret['.id']) return false;
      await client.write('/ppp/secret/set', [`=.id=${secret['.id']}`, `=${attr}=${value}`]);
      return true;
    } catch (err) {
      console.error(`setPppSecretAttribute failed for ${name} on router ${routerId}:`, (err as Error).message);
      return false;
    }
  }

  /**
   * Drop every live PPP session for a username. RouterOS reads a secret's
   * profile at connection time, so a profile change (cut-off or restore)
   * only takes effect after the session reconnects. This is the PPPoE
   * equivalent of kickActiveSession for hotspot.
   */
  async disconnectPppSession(routerId: number, username: string): Promise<boolean> {
    const sessions = await this.getPppActive(routerId);
    let removed = 0;

    for (const session of Array.isArray(sessions) ? sessions : []) {
      if (String(session.name || '') !== username) continue;
      try {
        await this.removePppActive(routerId, session['.id']);
        removed++;
        console.log(`disconnectPppSession: dropped ${username} on router ${routerId}`);
      } catch (err) {
        // A session the router refuses to remove must not abort the rest.
        console.error(`disconnectPppSession failed for ${username} on router ${routerId}:`, (err as Error).message);
      }
    }
    return removed > 0;
  }

  async removePppActive(routerId: number, id: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `/ppp/active/${id}`);
      return;
    }

    const client = this.getClient(routerId);
    await client.write('/ppp/active/remove', [`=.id=${id}`]);
  }

  async getPppProfiles(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/ppp/profile', '/ppp/profile/print');
  }

  /**
   * `data` is a flat RouterOS property set (`name`, `rate-limit`,
   * `local-address`, ...), not camelCase panel fields - the PPP profile menu
   * takes those names verbatim.
   */
  async createPppProfile(routerId: number, data: Record<string, any>): Promise<any> {
    return this.genericCreate(routerId, '/ppp/profile/add', '/ppp/profile/add', data);
  }

  /**
   * Edit a PPP profile through the `set` command. REST PUT on this build
   * replaces the whole record, and a profile edited that way comes back with an
   * empty name and its rate-limit, address pool and local address reset - so
   * only the properties the operator touched are ever sent.
   */
  async updatePppProfile(routerId: number, id: string, data: Record<string, any>): Promise<any> {
    const payload = { '.id': id, ...toRouterParams(data) };
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return this.restApiCall(config, 'POST', '/ppp/profile/set', payload);
    }

    const client = this.getClient(routerId);
    const params: string[] = [];
    for (const [key, value] of Object.entries(payload)) params.push(`=${key}=${value}`);
    return client.write('/ppp/profile/set', params);
  }

  async removePppProfile(routerId: number, id: string): Promise<any> {
    return this.genericDelete(routerId, '/ppp/profile', '/ppp/profile/remove', id);
  }

  // ---------------- per-account cut-off timers (/system/scheduler) ----------------

  async getSchedulerJobs(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/system/scheduler', '/system/scheduler/print');
  }

  /**
   * Arm (or re-arm) one named scheduler job. RouterOS runs `on-event` at
   * start-date/start-time and, with interval `0s`, never again - which is what
   * makes it the per-account cut-off timer. An existing job with the same name
   * is rescheduled through `set` so its `.id` and history survive a payment.
   */
  async setSchedulerJob(
    routerId: number,
    job: { name: string; 'start-date': string; 'start-time': string; interval?: string; 'on-event': string }
  ): Promise<{ created: boolean; id?: string }> {
    const config = this.routerConfigs.get(routerId);
    const payload = { interval: '0s', ...job };

    if (config?.useRestApi) {
      const found = await this.restApiCall(config, 'GET', `/system/scheduler?name=${encodeURIComponent(job.name)}`);
      const existing = Array.isArray(found) ? found[0] : null;
      if (existing?.['.id']) {
        await this.restApiCall(config, 'POST', '/system/scheduler/set', { '.id': existing['.id'], ...payload });
        return { created: false, id: existing['.id'] };
      }
      const ret = await this.restApiCall(config, 'POST', '/system/scheduler/add', payload);
      return { created: true, id: Array.isArray(ret) ? ret[0]?.ret : ret?.ret };
    }

    const client = this.getClient(routerId);
    const found = await client.write('/system/scheduler/print', [`=?name=${job.name}`]) as any[];
    const existing = Array.isArray(found) && found.length > 0 ? found[0] : null;
    if (existing?.['.id']) {
      await client.write('/system/scheduler/set', [
        `=.id=${existing['.id']}`,
        `=start-date=${job['start-date']}`,
        `=start-time=${job['start-time']}`,
        `=interval=${payload.interval}`,
        `=on-event=${job['on-event']}`,
      ]);
      return { created: false, id: existing['.id'] };
    }
    await client.write('/system/scheduler/add', [
      `=name=${job.name}`,
      `=start-date=${job['start-date']}`,
      `=start-time=${job['start-time']}`,
      `=interval=${payload.interval}`,
      `=on-event=${job['on-event']}`,
    ]);
    return { created: true };
  }

  /** Delete the named scheduler job. False simply means there was nothing to remove. */
  async removeSchedulerJob(routerId: number, name: string): Promise<boolean> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const found = await this.restApiCall(config, 'GET', `/system/scheduler?name=${encodeURIComponent(name)}`);
      const job = Array.isArray(found) ? found[0] : null;
      if (!job?.['.id']) return false;
      await this.restApiCall(config, 'DELETE', `/system/scheduler/${job['.id']}`);
      return true;
    }

    const client = this.getClient(routerId);
    const found = await client.write('/system/scheduler/print', [`=?name=${name}`]) as any[];
    const job = Array.isArray(found) && found.length > 0 ? found[0] : null;
    if (!job?.['.id']) return false;
    await client.write('/system/scheduler/remove', [`=.id=${job['.id']}`]);
    return true;
  }

  async createAddressPool(routerId: number, name: string, ranges: string, comment?: string): Promise<any> {
    const data: Record<string, any> = { name, ranges };
    if (comment) data.comment = comment;
    return this.genericCreate(routerId, '/ip/pool/add', '/ip/pool/add', data);
  }

  // ---------------- PPPoE server (/interface pppoe-server server) ----------------

  async getPppoeServers(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/interface/pppoe-server/server', '/interface/pppoe-server/server/print');
  }

  async createPppoeServer(routerId: number, server: PppoeServerData): Promise<any> {
    return this.genericCreate(routerId, '/interface/pppoe-server/server/add', '/interface/pppoe-server/server/add', toRouterParams(server));
  }

  /**
   * Edit through the `set` command, never through REST PUT: PUT replaces the
   * whole record, so any property the panel leaves out gets reset to its default
   * and the interface of a PPPoE server gets wiped along with it.
   */
  async updatePppoeServer(routerId: number, id: string, server: Partial<PppoeServerData>): Promise<any> {
    const data = { '.id': id, ...toRouterParams(server) };
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return this.restApiCall(config, 'POST', '/interface/pppoe-server/server/set', data);
    }

    const client = this.getClient(routerId);
    const params: string[] = [];
    for (const [key, value] of Object.entries(data)) params.push(`=${key}=${value}`);
    return client.write('/interface/pppoe-server/server/set', params);
  }

  async removePppoeServer(routerId: number, id: string): Promise<any> {
    return this.genericDelete(routerId, '/interface/pppoe-server/server', '/interface/pppoe-server/server/remove', id);
  }

  async setPppoeServerDisabled(routerId: number, id: string, disabled: boolean): Promise<void> {
    await this.updatePppoeServer(routerId, id, { disabled });
  }

  private normalizeIp(raw: string): string {
    return raw.replace(/:\d+$/, '').replace(/\/\d+$/, '');
  }

  /**
   * The full inventory (sessions + names + rates). Shared by every caller
   * within `maxAgeMs`; concurrent callers await the same read.
   *
   * `maxAgeMs: 0` forces a router read for callers that must not see a reused
   * snapshot (e.g. right after a known write); the default shares the last
   * read, which is what makes 100 polling portals cost one read instead of 100.
   */
  async getActiveConnections(
    routerId: number,
    opts: { maxAgeMs?: number } = {}
  ): Promise<ActiveConnection[]> {
    const maxAge = opts.maxAgeMs ?? this.ACTIVE_CACHE_MS;
    const cached = this.activeCache.get(routerId);
    if (maxAge > 0 && cached && Date.now() - cached.at <= maxAge) return cached.rows;

    const running = this.activeInFlight.get(routerId);
    if (running) return running;

    const task = this.fetchActiveConnections(routerId)
      .then((rows) => {
        this.activeCache.set(routerId, { at: Date.now(), rows });
        return rows;
      })
      .finally(() => this.activeInFlight.delete(routerId));
    this.activeInFlight.set(routerId, task);
    return task;
  }

  /**
   * Just the active sessions, one small table read. This is what identity
   * decisions (is this device online? kick the ghost) actually need.
   */
  async getActiveSessions(
    routerId: number,
    opts: { maxAgeMs?: number } = {}
  ): Promise<ActiveSession[]> {
    const maxAge = opts.maxAgeMs ?? this.SESSION_CACHE_MS;
    const cached = this.sessionCache.get(routerId);
    if (maxAge > 0 && cached && Date.now() - cached.at <= maxAge) return cached.rows;

    const running = this.sessionInFlight.get(routerId);
    if (running) return running;

    const task = this.fetchActiveSessions(routerId)
      .then((rows) => {
        this.sessionCache.set(routerId, { at: Date.now(), rows });
        return rows;
      })
      .finally(() => this.sessionInFlight.delete(routerId));
    this.sessionInFlight.set(routerId, task);
    return task;
  }

  /** A write just changed the tables: the next reader must not see the old. */
  invalidateActiveCache(routerId: number): void {
    this.activeCache.delete(routerId);
    this.sessionCache.delete(routerId);
  }

  private async fetchActiveSessions(routerId: number): Promise<ActiveSession[]> {
    const config = this.routerConfigs.get(routerId);
    let raw: any[];

    if (config?.useRestApi) {
      const result = await this.restApiCall(config, 'GET', '/ip/hotspot/active');
      raw = Array.isArray(result) ? result : [];
    } else {
      const client = this.getClient(routerId);
      try {
        raw = (await client.write('/ip/hotspot/active/print')) as any[];
      } catch (err) {
        console.error(`fetchActiveSessions failed for router ${routerId}:`, (err as Error).message);
        throw err;
      }
    }

    return (Array.isArray(raw) ? raw : [])
      .filter((conn) => !!conn['.id'])
      .map((conn) => ({
        id: String(conn['.id']),
        mac: String(conn.mac || conn['mac-address'] || '').toLowerCase(),
        user: String(conn.user || ''),
        address: String(conn.address || ''),
        server: String(conn.server || ''),
        'session-time-left': conn['session-time-left'] ? String(conn['session-time-left']) : undefined,
      }));
  }

  /**
   * Name tables: hotspot host + DHCP lease, keyed by MAC and by IP. Cached
   * separately and longer than the sessions they decorate, because a device
   * name does not change every couple of seconds and these are the two big
   * tables.
   */
  private async getNameMaps(routerId: number): Promise<{
    byMac: Map<string, string>;
    byIp: Map<string, string>;
    macByIp: Map<string, string>;
  }> {
    const cached = this.nameCache.get(routerId);
    if (cached && Date.now() - cached.at <= this.NAME_CACHE_MS) return cached;

    const config = this.routerConfigs.get(routerId);
    let hotspotHosts: any[] = [];
    let dhcpLeases: any[] = [];
    await Promise.all([
      (async () => {
        try {
          if (config?.useRestApi) {
            const result = await this.restApiCall(config, 'GET', '/ip/hotspot/host');
            hotspotHosts = Array.isArray(result) ? result : [];
          } else {
            const client = this.getClient(routerId);
            hotspotHosts = await client.write('/ip/hotspot/host/print') as any[];
          }
        } catch (err) {
          console.log(`Hotspot host query failed for router ${routerId}, continuing without host data`);
        }
      })(),
      (async () => {
        try {
          dhcpLeases = await this.getDhcpLeases(routerId);
        } catch (err) {
          console.log(`DHCP lease query failed for router ${routerId}, continuing without lease data`);
        }
      })(),
    ]);

    const byMac = new Map<string, string>();
    const byIp = new Map<string, string>();
    const macByIp = new Map<string, string>();
    const addSource = (rawMac: any, rawIp: any, rawName: any): void => {
      const mac = String(rawMac || '').toLowerCase();
      const ip = this.normalizeIp(String(rawIp || ''));
      const name = String(rawName || '').trim();
      if (mac && ip && !macByIp.has(ip)) macByIp.set(ip, mac);
      if (!name) return;
      if (mac && !byMac.has(mac)) byMac.set(mac, name);
      if (ip && !byIp.has(ip)) byIp.set(ip, name);
    };
    for (const host of hotspotHosts) addSource(host['mac-address'], host.address, host['host-name']);
    for (const lease of dhcpLeases) addSource(lease['mac-address'], lease.address, lease['host-name']);

    const entry = { at: Date.now(), byMac, byIp, macByIp };
    this.nameCache.set(routerId, entry);
    return entry;
  }

  private async fetchActiveConnections(routerId: number): Promise<ActiveConnection[]> {
    const config = this.routerConfigs.get(routerId);
    let connections: any[];

    if (config?.useRestApi) {
      const result = await this.restApiCall(config, 'GET', '/ip/hotspot/active');
      connections = Array.isArray(result) ? result : [];
    } else {
      const client = this.getClient(routerId);
      try {
        connections = await client.write('/ip/hotspot/active/print') as any[];
      } catch (err) {
        console.error(`getActiveConnections failed for router ${routerId}:`, (err as Error).message);
        throw err;
      }
    }

    // Log only when the active session count changes (this runs on a timer too,
    // so logging every call would flood the log).
    if (this.lastActiveCount.get(routerId) !== connections.length) {
      this.lastActiveCount.set(routerId, connections.length);
      console.log(`[getActiveConnections] Router ${routerId}: ${connections.length} active connections`);
      if (connections.length > 0 && process.env.LOG_LEVEL === 'debug') {
        console.log(`[getActiveConnections] Sample connection:`, JSON.stringify(connections[0], null, 2));
      }
    }

    // Hostname comes from the DHCP lease / hotspot-host `host-name` field (the
    // name the client itself sent). We deliberately do NOT use `comment` - a
    // lease comment is often a rate/tag like "10m,1,1,TEST1", not a device name.
    // Index by MAC *and* by IP so we can match whichever the active entry
    // exposes (MikroTik active entries use `mac-address`, not `mac`).
    // Collect every known host name (from DHCP leases and the hotspot host
    // table) keyed by MAC *and* IP. Keeping only the FIRST name-bearing entry
    // means duplicate/older leases without a name can't shadow a good one.
    // The maps themselves are cached: reading those two tables per request was
    // 90% of the cost of an inventory and a device does not rename itself.
    const { byMac: nameByMac, byIp: nameByIp, macByIp } = await this.getNameMaps(routerId);

    const now = Date.now();
    const currentIds = new Set<string>();

    for (const conn of connections) {
      const id = conn['.id'];
      if (!id) continue;
      currentIds.add(id);

      if (!conn['rx-rate']) {
        const bytesIn = parseInt(conn['bytes-in'] || '0', 10);
        const bytesOut = parseInt(conn['bytes-out'] || '0', 10);
        const key = `${routerId}:${id}`;
        const prev = this.rateHistory.get(key);

        if (prev) {
          const deltaSeconds = (now - prev.timestamp) / 1000;
          if (deltaSeconds > 0) {
            const rxBytesPerSec = (bytesIn - prev.bytesIn) / deltaSeconds;
            const txBytesPerSec = (bytesOut - prev.bytesOut) / deltaSeconds;
            conn['rx-rate'] = this.formatRate(rxBytesPerSec * 8);
            conn['tx-rate'] = this.formatRate(txBytesPerSec * 8);
          } else {
            conn['rx-rate'] = '0 bps';
            conn['tx-rate'] = '0 bps';
          }
        } else {
          conn['rx-rate'] = '0 bps';
          conn['tx-rate'] = '0 bps';
        }

        this.rateHistory.set(key, { bytesIn, bytesOut, timestamp: now });
      } else {
        conn['rx-rate'] = this.formatNativeRate(conn['rx-rate']);
        conn['tx-rate'] = this.formatNativeRate(conn['tx-rate']);
      }

      const ipKey = this.normalizeIp(conn.address || '');
      // The active entry may expose the MAC as `mac-address`, not `mac`; if it
      // has neither, recover the MAC from the DHCP lease for this IP.
      const connMac = String(conn.mac || conn['mac-address'] || '').toLowerCase() || macByIp.get(ipKey) || '';
      if (!conn.mac && connMac) conn.mac = connMac;

      if (!conn.hostname) {
        const name =
          (connMac && nameByMac.get(connMac)) ||
          (ipKey && nameByIp.get(ipKey)) ||
          String(conn['host-name'] || '').trim();
        if (name) conn.hostname = name;
      }
    }

    for (const [key] of this.rateHistory) {
      if (key.startsWith(`${routerId}:`) && !currentIds.has(key.split(':')[1])) {
        this.rateHistory.delete(key);
      }
    }

    return connections as ActiveConnection[];
  }

  /**
   * Set `limit-uptime` on a hotspot user so a restored (roamed) session starts
   * with exactly the remaining time we tracked for it. Returns false when the
   * user does not exist on the router.
   */
  async resetHotspotUserCounters(routerId: number, username: string): Promise<boolean> {
    const config = this.routerConfigs.get(routerId);

    try {
      if (config?.useRestApi) {
        const users = await this.restApiCall(config, 'GET', `/ip/hotspot/user?name=${encodeURIComponent(username)}`);
        const user = Array.isArray(users) ? users.find((u: any) => u.name === username) : null;
        if (!user || !user['.id']) return false;
        // RouterOS REST action: POST /ip/hotspot/user/{id}/reset-counters
        try {
          await this.restApiCall(config, 'POST', `/ip/hotspot/user/${user['.id']}/reset-counters`, {});
        } catch {
          // Older firmware: fall back to clearing uptime via PATCH.
          await this.restApiCall(config, 'PATCH', `/ip/hotspot/user/${user['.id']}`, { uptime: '00:00:00' });
        }
        return true;
      }

      const client = this.getClient(routerId);
      const users = await client.write('/ip/hotspot/user/print', [`=?name=${username}`]) as any[];
      const user = Array.isArray(users) && users.length > 0 ? users[0] : null;
      if (!user || !user['.id']) return false;
      try {
        await client.write('/ip/hotspot/user/reset-counters', [`=.id=${user['.id']}`]);
      } catch {
        // Very old RouterOS without reset-counters: zero the uptime directly.
        await client.write('/ip/hotspot/user/set', [`=.id=${user['.id']}`, '=uptime=00:00:00']);
      }
      return true;
    } catch (err) {
      console.error(`resetHotspotUserCounters failed for ${username} on router ${routerId}:`, (err as Error).message);
      return false;
    }
  }

  /**
   * Set `limit-uptime` on a hotspot user so a restored (roamed) session starts
   * with exactly the remaining time we tracked for it. Returns false when the
   * user does not exist on the router.
   */
  async setUserUptimeLimit(routerId: number, username: string, limitUptime: string): Promise<boolean> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const users = await this.restApiCall(config, 'GET', `/ip/hotspot/user?name=${encodeURIComponent(username)}`);
      const user = Array.isArray(users) ? users.find((u: any) => u.name === username) : null;
      if (!user || !user['.id']) return false;
      await this.restApiCall(config, 'PATCH', `/ip/hotspot/user/${user['.id']}`, { 'limit-uptime': limitUptime });
      return true;
    }

    const client = this.getClient(routerId);
    const users = await client.write('/ip/hotspot/user/print', [`=?name=${username}`]) as any[];
    const user = Array.isArray(users) && users.length > 0 ? users[0] : null;
    if (!user || !user['.id']) return false;
    await client.write('/ip/hotspot/user/set', [`=.id=${user['.id']}`, `=limit-uptime=${limitUptime}`]);
    return true;
  }

  /**
   * Disconnect a live hotspot session matching the given MAC and/or username.
   * Used before a roam-restore so `shared-users=1` does not reject the new login.
   *
   * `exceptMac` is the device we are restoring RIGHT NOW. A restore often
   * arrives when the phone has already reconnected on its new MAC (portal
   * reload, retry, a second attempt 3s later): kicking by username then dropped
   * the session that had just been granted, the phone lost internet, stayed in
   * the captive portal and the panel tried again — a kick/login loop that
   * looked like "restore takes forever" and "time came back but there was no
   * internet".
   *
   * `sessions` lets the caller pass the snapshot it already read.
   */
  async kickActiveSession(
    routerId: number,
    opts: { mac?: string; username?: string; exceptMac?: string; sessions?: ActiveSession[] },
  ): Promise<boolean> {
    const sessions = opts.sessions || await this.getActiveSessions(routerId);
    const mac = (opts.mac || '').toLowerCase();
    const exceptMac = (opts.exceptMac || '').toLowerCase();
    const username = opts.username || '';
    let removed = 0;

    // Every match has to go, not just the first one. A device that roams leaves
    // ghosts behind (previous AP, previous hotspot server, a reconnect that the
    // idle-timeout has not aged out yet), and a single surviving session with
    // this username makes RouterOS refuse the new login - which is exactly how
    // a roaming phone ends up stuck in the captive portal.
    for (const conn of Array.isArray(sessions) ? sessions : []) {
      const connMac = String(conn.mac || '').toLowerCase();
      const connUser = String(conn.user || '');
      if (exceptMac && connMac === exceptMac) continue;
      // Case-insensitive on the username: the router keeps `ec9a0c150b4f`
      // while the panel stores `EC9A0C150B4F`, and an exact compare silently
      // left that device online after its time ran out.
      if ((mac && connMac === mac) ||
          (username && connUser.toLowerCase() === username.toLowerCase())) {
        try {
          await this.removeActiveConnection(routerId, conn.id, { keepCache: true });
          removed++;
          console.log(`kickActiveSession: removed ${connUser || connMac} on router ${routerId}`);
        } catch (err) {
          // Keep going: one session the router refuses to drop must not leave
          // the others alive either.
          console.error(`kickActiveSession failed for ${connUser || connMac} on router ${routerId}:`, (err as Error).message);
        }
      }
    }
    if (removed > 0) this.invalidateActiveCache(routerId);
    return removed > 0;
  }

  private formatRate(bitsPerSecond: number): string {
    if (bitsPerSecond <= 0) return '0 bps';
    if (bitsPerSecond < 1000) return `${Math.round(bitsPerSecond)} bps`;
    if (bitsPerSecond < 1_000_000) return `${(bitsPerSecond / 1000).toFixed(1)} kbps`;
    if (bitsPerSecond < 1_000_000_000) return `${(bitsPerSecond / 1_000_000).toFixed(1)} Mbps`;
    return `${(bitsPerSecond / 1_000_000_000).toFixed(1)} Gbps`;
  }

  private formatNativeRate(rate: string): string {
    if (!rate || rate === '0') return '0 bps';
    const match = rate.match(/([\d.]+)\s*([kmg]?bps)/i);
    if (!match) return rate;
    const value = parseFloat(match[1]);
    const unit = match[2].toLowerCase();
    return `${value} ${unit}`;
  }

  async removeActiveConnection(
    routerId: number,
    activeId: string,
    opts: { keepCache?: boolean } = {}
  ): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `/ip/hotspot/active/${activeId}`);
      if (!opts.keepCache) this.invalidateActiveCache(routerId);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write('/ip/hotspot/active/remove', ['=.id=' + activeId]);
      if (!opts.keepCache) this.invalidateActiveCache(routerId);
    } catch (err) {
      console.error(`removeActiveConnection failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getHotspotProfiles(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const profiles = await this.restApiCall(config, 'GET', '/ip/hotspot/profile');
      return Array.isArray(profiles) ? profiles : [];
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/ip/hotspot/profile/print');
    } catch (err) {
      console.error(`getHotspotProfiles failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getAddressPools(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const pools = await this.restApiCall(config, 'GET', '/ip/pool');
      return Array.isArray(pools) ? pools : [];
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/ip/pool/print');
    } catch (err) {
      console.error(`getAddressPools failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async createHotspotProfile(routerId: number, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const restData = { ...data };
      if (restData['address-pool'] !== undefined) {
        restData.pool = restData['address-pool'];
        delete restData['address-pool'];
      }
      if (restData['install-queue'] !== undefined) {
        restData['install-queue'] = restData['install-queue'] === 'yes';
      }
      if (restData['mac-cookie'] !== undefined) {
        restData['mac-cookie'] = restData['mac-cookie'] === 'yes';
      }
      if (restData['split-user-domain'] !== undefined) {
        restData['split-user-domain'] = restData['split-user-domain'] === 'yes';
      }
      return await this.restApiCall(config, 'POST', '/ip/hotspot/profile/add', restData);
    }

    const client = this.getClient(routerId);
    try {
      const command = ['/ip/hotspot/profile/add'];
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') {
          command.push(`=${key}=${value}`);
        }
      }
      return await client.write(command);
    } catch (err) {
      console.error(`createHotspotProfile failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async updateHotspotProfile(routerId: number, profileId: string, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const restData = { ...data };
      if (restData['address-pool'] !== undefined) {
        restData.pool = restData['address-pool'];
        delete restData['address-pool'];
      }
      if (restData['install-queue'] !== undefined) {
        restData['install-queue'] = restData['install-queue'] === 'yes';
      }
      if (restData['mac-cookie'] !== undefined) {
        restData['mac-cookie'] = restData['mac-cookie'] === 'yes';
      }
      if (restData['split-user-domain'] !== undefined) {
        restData['split-user-domain'] = restData['split-user-domain'] === 'yes';
      }
      return await this.restApiCall(config, 'PATCH', `/ip/hotspot/profile/${profileId}`, restData);
    }

    const client = this.getClient(routerId);
    try {
      const command = [`/ip/hotspot/profile/set`, `.id=${profileId}`];
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') {
          command.push(`=${key}=${value}`);
        }
      }
      return await client.write(command);
    } catch (err) {
      console.error(`updateHotspotProfile failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async deleteHotspotProfile(routerId: number, profileId: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `/ip/hotspot/profile/${profileId}`);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write(['/ip/hotspot/profile/remove', `.id=${profileId}`]);
    } catch (err) {
      console.error(`deleteHotspotProfile failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getHotspotHosts(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const hosts = await this.restApiCall(config, 'GET', '/ip/hotspot/host');
      return Array.isArray(hosts) ? hosts : [];
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/ip/hotspot/host/print');
    } catch (err) {
      console.error(`getHotspotHosts failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async removeHotspotHost(routerId: number, hostId: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);
    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `/ip/hotspot/host/${hostId}`);
      return;
    }
    await this.getClient(routerId).write(['/ip/hotspot/host/remove', `=.id=${hostId}`]);
  }

  async getDhcpLeases(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const leases = await this.restApiCall(config, 'GET', '/ip/dhcp-server/lease');
      return Array.isArray(leases) ? leases : [];
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/ip/dhcp-server/lease/print');
    } catch (err) {
      console.error(`getDhcpLeases failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  /**
   * The DHCP servers themselves (name / interface / pool). Needed to find which
   * server owns an address when no lease exists for it yet.
   */
  async getDhcpServers(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const servers = await this.restApiCall(config, 'GET', '/ip/dhcp-server');
      return Array.isArray(servers) ? servers : [];
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/ip/dhcp-server/print');
    } catch (err) {
      console.error(`getDhcpServers failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  /** DHCP networks: the gateway + DNS handed to clients of one subnet. */
  async getDhcpNetworks(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/ip/dhcp-server/network', '/ip/dhcp-server/network/print');
  }

  async createDhcpLease(routerId: number, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    // PUT on the collection adds (verified on RouterOS 7.25 REST); POST /add
    // answers 400 "such client already exists" for a MAC that is already leased.
    if (config?.useRestApi) {
      return await this.restApiCall(config, 'PUT', '/ip/dhcp-server/lease', data);
    }

    const client = this.getClient(routerId);
    try {
      const command = ['/ip/dhcp-server/lease/add'];
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') {
          command.push(`=${key}=${value}`);
        }
      }
      return await client.write(command);
    } catch (err) {
      console.error(`createDhcpLease failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async makeDhcpLeaseStatic(routerId: number, id: string): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return await this.restApiCall(config, 'POST', '/ip/dhcp-server/lease/make-static', { numbers: id });
    }

    const client = this.getClient(routerId);
    try {
      return await client.write(['/ip/dhcp-server/lease/make-static', `=.id=${id}`]);
    } catch (err) {
      console.error(`makeDhcpLeaseStatic failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getArpEntries(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const entries = await this.restApiCall(config, 'GET', '/ip/arp');
      return Array.isArray(entries) ? entries : [];
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/ip/arp/print');
    } catch (err) {
      console.error(`getArpEntries failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getHotspotServers(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const servers = await this.restApiCall(config, 'GET', '/ip/hotspot');
      return Array.isArray(servers) ? servers : [];
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/ip/hotspot/print');
    } catch (err) {
      console.error(`getHotspotServers failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async createHotspotServer(routerId: number, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return await this.restApiCall(config, 'POST', '/ip/hotspot/add', data);
    }

    const client = this.getClient(routerId);
    try {
      const command = ['/ip/hotspot/add'];
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') {
          command.push(`=${key}=${value}`);
        }
      }
      return await client.write(command);
    } catch (err) {
      console.error(`createHotspotServer failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async updateHotspotServer(routerId: number, serverId: string, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return await this.restApiCall(config, 'PATCH', `/ip/hotspot/${serverId}`, data);
    }

    const client = this.getClient(routerId);
    try {
      const command = [`/ip/hotspot/set`, `.id=${serverId}`];
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') {
          command.push(`=${key}=${value}`);
        }
      }
      return await client.write(command);
    } catch (err) {
      console.error(`updateHotspotServer failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  /**
   * Remove a hotspot server. `purge` lists the teardown groups (see
   * getHotspotTeardown) whose objects go with it - the server is always
   * removed first so its dependants are no longer in use. Objects the router
   * refuses to drop are reported back instead of thrown, so a locked pool can
   * never leave the operator with a half-deleted server and no summary.
   */
  async deleteHotspotServer(
    routerId: number,
    serverId: string,
    purge: HotspotTeardownKey[] = [],
  ): Promise<HotspotTeardownResult> {
    const config = this.routerConfigs.get(routerId);
    // Read first so the summary can name the server and list what stays behind.
    const plan = await this.getHotspotTeardown(routerId, serverId).catch(() => null);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `/ip/hotspot/${serverId}`);
    } else {
      const client = this.getClient(routerId);
      try {
        await client.write(['/ip/hotspot/remove', `.id=${serverId}`]);
      } catch (err) {
        console.error(`deleteHotspotServer failed for router ${routerId}:`, (err as Error).message);
        throw err;
      }
    }

    const result: HotspotTeardownResult = {
      deleted: [plan ? `hotspot server ${plan.server.name}` : `hotspot server ${serverId}`],
      skipped: [],
      failed: [],
    };
    if (!plan) return result;

    const menu: Record<HotspotTeardownKey, [string, string]> = {
      users: ['/ip/hotspot/user', '/ip/hotspot/user/remove'],
      userProfile: ['/ip/hotspot/user/profile', '/ip/hotspot/user/profile/remove'],
      profile: ['/ip/hotspot/profile', '/ip/hotspot/profile/remove'],
      dhcpLeases: ['/ip/dhcp-server/lease', '/ip/dhcp-server/lease/remove'],
      dhcpServer: ['/ip/dhcp-server', '/ip/dhcp-server/remove'],
      dhcpNetwork: ['/ip/dhcp-server/network', '/ip/dhcp-server/network/remove'],
      pool: ['/ip/pool', '/ip/pool/remove'],
      address: ['/ip/address', '/ip/address/remove'],
      vlan: ['/interface/vlan', '/interface/vlan/remove'],
    };
    const wanted = new Set(purge);

    for (const key of HOTSPOT_TEARDOWN_ORDER) {
      if (!wanted.has(key)) continue;
      const group = plan.groups.find((g) => g.key === key);
      if (!group || !group.items.length) continue;
      if (!group.removable) {
        result.skipped.push({ group: key, label: group.title, reason: group.blockedReason || 'still in use' });
        continue;
      }
      const [restPath, apiPath] = menu[key];
      for (const item of group.items) {
        try {
          await this.genericDelete(routerId, restPath, apiPath, item.id);
          result.deleted.push(`${group.title}: ${item.label}`);
        } catch (err: any) {
          result.failed.push({ group: key, label: item.label, error: String((err && err.message) || err) });
        }
      }
    }

    return result;
  }

  /**
   * What the Hotspot Setup wizard left on the router for one server, grouped so
   * the delete dialog can offer each part separately. Read only - nothing is
   * removed here.
   */
  async getHotspotTeardown(routerId: number, serverId: string): Promise<HotspotTeardownPlan> {
    const servers = await this.getHotspotServers(routerId).catch(() => [] as any[]);
    const server = (Array.isArray(servers) ? servers : []).find((s: any) => String(s['.id']) === String(serverId));
    if (!server) throw new Error(`Hotspot server '${serverId}' was not found on the router`);

    const iface = String(server.interface || '');
    const serverName = String(server.name || '');
    const profileName = String(server.profile || '');
    const poolName = String(server.pool || server['address-pool'] || (iface ? `hs-pool-${iface}` : ''));
    // The setup wizard names everything after the interface it runs on.
    const userProfileName = iface ? `hsuser-${iface}` : '';
    const dhcpName = iface ? `dhcp-${iface}` : '';

    const others = (Array.isArray(servers) ? servers : []).filter((s: any) => String(s['.id']) !== String(serverId));
    const sharing = iface ? others.filter((s: any) => String(s.interface || '') === iface) : [];
    const interfaceBusy = sharing.length
      ? `interface ${iface} is still used by ${sharing.map((s: any) => s.name).join(', ')}`
      : '';

    // A bare router has no leases, no VLAN package, sometimes no pool at all;
    // a missing menu must not hide the other objects from the preview.
    const [pools, dhcpServers, leases, networks, addresses, profiles, users, userProfiles, vlans] = await Promise.all([
      this.getAddressPools(routerId).catch(() => [] as any[]),
      this.getDhcpServers(routerId).catch(() => [] as any[]),
      this.getDhcpLeases(routerId).catch(() => [] as any[]),
      this.getDhcpNetworks(routerId).catch(() => [] as any[]),
      this.addressRows(routerId, 'ip').catch(() => [] as any[]),
      this.getHotspotProfiles(routerId).catch(() => [] as any[]),
      this.getHotspotUsers(routerId).catch(() => [] as any[]),
      this.getUserProfiles(routerId).catch(() => [] as any[]),
      this.getVlans(routerId).catch(() => [] as any[]),
    ]);

    const ifaceAddresses = (addresses as any[]).filter((a: any) => iface && String(a.interface || '') === iface);
    const poolRows = (pools as any[]).filter(
      (p: any) => p.name && (p.name === poolName || (iface && p.name === `hs-pool-${iface}`)),
    );
    // The interface can carry the management IP as well, so only the address
    // setup added (comment 'Hotspot') or one inside the setup pool is offered.
    const poolStarts = poolRows
      .flatMap((row: any) => String(row.ranges || '').split(','))
      .map((range: string) => range.split('-')[0].trim())
      .filter(Boolean);
    const inNetwork = (cidr: string, ip: string) => {
      const prefix = String(cidr).split('/')[1];
      const net = this.networkAddress(cidr);
      return !!prefix && !!net && this.networkAddress(`${ip}/${prefix}`) === net;
    };
    const setupAddresses = ifaceAddresses.filter(
      (a: any) =>
        String(a.comment || '') === 'Hotspot' || poolStarts.some((start: string) => inNetwork(String(a.address || ''), start)),
    );
    const networkAddrs = new Set(
      setupAddresses.map((a: any) => this.networkAddress(String(a.address || ''))).filter(Boolean),
    );

    const ids = (rows: any[]) => new Set(rows.map((row: any) => String(row['.id'] || '')));
    const dhcpRows = (dhcpServers as any[]).filter(
      (d: any) => (dhcpName && d.name === dhcpName) || (iface && String(d.interface || '') === iface),
    );
    const profileRows = (profiles as any[]).filter((p: any) => profileName && p.name === profileName);
    const userProfileRows = (userProfiles as any[]).filter((p: any) => userProfileName && p.name === userProfileName);
    const userRows = (users as any[]).filter(
      (u: any) =>
        (userProfileName && String(u.profile || '') === userProfileName) ||
        (String(u.comment || '') === 'Hotspot Admin' &&
          (!u.profile || String(u.profile) === userProfileName) &&
          (!u.server || String(u.server) === serverName)),
    );

    // Anything outside this plan that still points at the pool/profile keeps it.
    const dhcpIds = ids(dhcpRows);
    const profileIds = ids(profileRows);
    const userRowIds = ids(userRows);
    const poolRefs: { what: string; ref: string }[] = [
      ...others.map((s: any) => ({ what: `hotspot server ${s.name}`, ref: String(s.pool || s['address-pool'] || '') })),
      ...(dhcpServers as any[])
        .filter((d: any) => !dhcpIds.has(String(d['.id'] || '')))
        .map((d: any) => ({ what: `DHCP server ${d.name}`, ref: String(d.pool || d['address-pool'] || '') })),
      ...(profiles as any[])
        .filter((p: any) => !profileIds.has(String(p['.id'] || '')))
        .map((p: any) => ({ what: `profile ${p.name}`, ref: String(p.pool || p['address-pool'] || '') })),
    ];
    const poolBlocked = (row: any) => {
      const ref = poolRefs.find((entry) => entry.ref && entry.ref === String(row.name));
      return ref ? `pool still used by ${ref.what}` : '';
    };

    const profileRef = others.find((s: any) => profileName && String(s.profile || '') === profileName);
    const strayUser = (users as any[]).find(
      (u: any) => !userRowIds.has(String(u['.id'] || '')) && userProfileName && String(u.profile || '') === userProfileName,
    );

    const group = (
      key: HotspotTeardownKey,
      title: string,
      detail: string,
      rows: any[],
      label: (row: any) => string,
      blockedReason = '',
    ): HotspotTeardownGroup => {
      const items = (Array.isArray(rows) ? rows : [])
        .map((row: any) => ({ id: String(row['.id'] || ''), label: label(row) }))
        .filter((item) => item.id);
      return {
        key,
        title,
        detail,
        items,
        removable: items.length > 0 && !blockedReason,
        ...(blockedReason ? { blockedReason } : {}),
      };
    };

    return {
      server: { id: String(server['.id']), name: serverName, interface: iface, profile: profileName, pool: poolName },
      groups: [
        group(
          'users',
          'Hotspot users',
          userProfileName ? `Users on profile ${userProfileName}` : 'Users created by setup',
          userRows,
          (u: any) => `${u.name}${u.comment ? ` - ${u.comment}` : ''}`,
        ),
        group(
          'userProfile',
          'User profile',
          userProfileName || '-',
          userProfileRows,
          (p: any) => `${p.name}${p['rate-limit'] ? ` (rate ${p['rate-limit']})` : ''}`,
          strayUser ? `profile still used by user ${strayUser.name}` : '',
        ),
        group(
          'profile',
          'Server profile',
          profileName || '-',
          profileRows,
          (p: any) => `${p.name}${p['dns-name'] ? ` (dns ${p['dns-name']})` : ''}`,
          profileRef ? `profile still used by hotspot server ${profileRef.name}` : '',
        ),
        group(
          'dhcpLeases',
          'DHCP leases',
          dhcpName ? `Leases handed out by ${dhcpName}` : 'Leases on this interface',
          (leases as any[]).filter(
            (l: any) => (dhcpName && String(l.server || '') === dhcpName) || (iface && String(l.interface || '') === iface),
          ),
          (l: any) =>
            `${l.address || l['mac-address'] || '-'}${
              l.hostname || l['host-name'] ? ` (${l.hostname || l['host-name']})` : ''
            }`,
        ),
        group(
          'dhcpServer',
          'DHCP server',
          dhcpName || '-',
          dhcpRows,
          (d: any) => `${d.name} on ${d.interface || '-'}`,
          interfaceBusy,
        ),
        group(
          'dhcpNetwork',
          'DHCP network',
          [...networkAddrs].join(', ') || '-',
          (networks as any[]).filter((n: any) => networkAddrs.has(String(n.address || ''))),
          (n: any) => `${n.address} gateway ${n.gateway || '-'}`,
          interfaceBusy,
        ),
        group(
          'pool',
          'Address pool',
          poolName || '-',
          poolRows,
          (p: any) => `${p.name} ${p.ranges || ''}`.trim(),
          poolRows.map(poolBlocked).find(Boolean) || interfaceBusy,
        ),
        group(
          'address',
          'IP address',
          iface || '-',
          setupAddresses,
          (a: any) => `${a.address} on ${a.interface}${a.comment ? ` (${a.comment})` : ''}`,
          interfaceBusy,
        ),
        group(
          'vlan',
          'VLAN interface',
          iface || '-',
          (vlans as any[]).filter((v: any) => iface && String(v.name || '') === iface),
          (v: any) => `${v.name}${v['vlan-id'] ? ` (vlan ${v['vlan-id']})` : ''}`,
          interfaceBusy,
        ),
      ],
    };
  }

  /**
   * Anti-tethering readout. The rules are tagged mangle entries on the router,
   * so what is reported is what is really enforcing - a toggle saved in the
   * panel could otherwise claim protection the device does not have.
   */
  async getAntiTethering(routerId: number): Promise<{
    enabled: boolean; subnets: TetherTargets; applied: TetherTargets; missing: TetherTargets;
  }> {
    const [ipRules, ipv6Rules, subnets] = await Promise.all([
      this.mangleRows(routerId, 'ip'),
      this.mangleRows(routerId, 'ipv6'),
      this.hotspotTetherSubnets(routerId),
    ]);
    const applied = coveredNetworks([...ipRules, ...ipv6Rules]);
    return {
      enabled: applied.ipv4.length > 0 || applied.ipv6.length > 0,
      subnets,
      applied,
      missing: missingTargets(subnets, applied),
    };
  }

  /**
   * Install or remove the guard. Every tagged rule is dropped first so a subnet
   * that no longer exists cannot keep being protected, and so a changed hotspot
   * address is picked up instead of accumulating stale rules.
   */
  async setAntiTethering(routerId: number, enabled: boolean): Promise<{
    enabled: boolean; subnets: TetherTargets; applied: TetherTargets; missing: TetherTargets;
  }> {
    for (const family of ['ip', 'ipv6'] as const) {
      const rows = await this.mangleRows(routerId, family);
      for (const row of rows) {
        if (!isTetherRule(row)) continue;
        await this.dropMangleRule(routerId, family, String(row['.id'] || ''));
      }
    }

    if (enabled) {
      const subnets = await this.hotspotTetherSubnets(routerId);
      const rules = [...subnets.ipv4, ...subnets.ipv6].map((target) => tetherRule(target));
      if (!rules.length) {
        throw new Error('No hotspot subnet found - set up a hotspot server before enabling anti-tethering');
      }
      for (const rule of rules) {
        const target = String(rule['dst-address'] || '');
        await this.addMangleRule(routerId, targetFamily(target), rule);
      }
    }

    return this.getAntiTethering(routerId);
  }

  /** Client subnets of every enabled hotspot server on this router. */
  private async hotspotTetherSubnets(routerId: number): Promise<TetherTargets> {
    const servers = await this.getHotspotServers(routerId);
    const interfaces = (Array.isArray(servers) ? servers : [])
      .filter((server: any) => String(server?.disabled) !== 'true')
      .map((server: any) => String(server?.interface || ''));
    if (!interfaces.length) return { ipv4: [], ipv6: [] };

    const [ipRows, ipv6Rows] = await Promise.all([
      this.addressRows(routerId, 'ip'),
      this.addressRows(routerId, 'ipv6'),
    ]);
    return tetherTargets([...ipRows, ...ipv6Rows], interfaces);
  }

  /** Firewall mangle rows; a disabled IPv6 package simply has none. */
  private async mangleRows(routerId: number, family: 'ip' | 'ipv6'): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);
    const menu = family === 'ipv6' ? '/ipv6/firewall/mangle' : '/ip/firewall/mangle';
    try {
      if (config?.useRestApi) {
        const rows = await this.restApiCall(config, 'GET', menu);
        return Array.isArray(rows) ? rows : [];
      }
      const rows = await this.getClient(routerId).write(`${menu}/print`);
      return Array.isArray(rows) ? rows : [];
    } catch (err) {
      if (family === 'ipv6') return [];
      throw err;
    }
  }

  /** Interface addresses, used to learn which subnet each hotspot server owns. */
  private async addressRows(routerId: number, family: 'ip' | 'ipv6'): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);
    const menu = family === 'ipv6' ? '/ipv6/address' : '/ip/address';
    try {
      if (config?.useRestApi) {
        const rows = await this.restApiCall(config, 'GET', menu);
        return Array.isArray(rows) ? rows : [];
      }
      const rows = await this.getClient(routerId).write(`${menu}/print`);
      return Array.isArray(rows) ? rows : [];
    } catch (err) {
      if (family === 'ipv6') return [];
      throw err;
    }
  }

  private async addMangleRule(
    routerId: number,
    family: 'ip' | 'ipv6',
    rule: Record<string, string>,
  ): Promise<any> {
    const config = this.routerConfigs.get(routerId);
    const menu = family === 'ipv6' ? '/ipv6/firewall/mangle' : '/ip/firewall/mangle';

    if (config?.useRestApi) {
      return this.restApiCall(config, 'POST', `${menu}/add`, rule);
    }

    const command = [`${menu}/add`];
    for (const [key, value] of Object.entries(rule)) {
      command.push(`=${key}=${value}`);
    }
    return this.getClient(routerId).write(command);
  }

  private async dropMangleRule(routerId: number, family: 'ip' | 'ipv6', id: string): Promise<void> {
    if (!id) return;
    const config = this.routerConfigs.get(routerId);
    const menu = family === 'ipv6' ? '/ipv6/firewall/mangle' : '/ip/firewall/mangle';

    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `${menu}/${id}`);
      return;
    }
    await this.getClient(routerId).write([`${menu}/remove`, `.id=${id}`]);
  }

  /**
   * RouterOS assumes /32 when no mask is given, which leaves the hotspot
   * interface without a subnetwork (no DHCP leases, no gateway). Fill in /24
   * the way the setup wizard's placeholder suggests, and reject masks that
   * cannot carry clients before anything is written to the router.
   */
  private normalizeHotspotCidr(value: string): string {
    const input = String(value || '').trim();
    const match = input.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?$/);
    if (!match) throw new Error(`Invalid hotspot address '${input}' - expected 10.0.100.1/24`);
    if (match[1].split('.').some((o) => Number(o) > 255)) throw new Error(`Invalid hotspot address '${input}'`);
    const prefix = match[2] === undefined ? 24 : parseInt(match[2], 10);
    if (prefix < 8 || prefix > 30) {
      throw new Error(`Invalid network mask /${prefix} on '${input}' - a hotspot needs a usable subnet (/8 to /30)`);
    }
    return `${match[1]}/${prefix}`;
  }

  /** 10.0.100.1/24 -> 10.0.100.0/24, the address a DHCP network row carries. */
  private networkAddress(value: string): string {
    const match = String(value || '').trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
    if (!match) return '';
    const prefix = parseInt(match[2], 10);
    const octets = match[1].split('.').map(Number);
    if (octets.some((o) => o > 255) || prefix < 1 || prefix > 32) return '';
    const mask = (~0 << (32 - prefix)) >>> 0;
    const ip = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
    const net = (ip & mask) >>> 0;
    return `${(net >> 24) & 0xFF}.${(net >> 16) & 0xFF}.${(net >> 8) & 0xFF}.${net & 0xFF}/${prefix}`;
  }

  async setupHotspot(routerId: number, config: {
    interface: string;
    address: string;
    poolStart: string;
    poolEnd: string;
    dnsServers: string;
    dnsName: string;
    adminUsername: string;
    adminPassword: string;
  }): Promise<any> {
    const routerConfig = this.routerConfigs.get(routerId);
    const isRestApi = routerConfig?.useRestApi;

    const results: any = {};
    const skipIfExists = (err: any) => {
      const msg = String(err.message || err).toLowerCase();
      return msg.includes('already have such') || msg.includes('already exists') || msg.includes('duplicate') || msg.includes('such name exists') || msg.includes('with such') || msg.includes('unknown parameter');
    };

    // RouterOS assumes /32 when the mask is omitted, which leaves the hotspot
    // interface with no usable subnetwork: clients get no DHCP lease and no
    // gateway. Normalize before anything is written. Older panel runs may also
    // have left a bare /32 behind; step 1 verifies and repairs it in place.
    config = {
      ...config,
      address: this.normalizeHotspotCidr(config.address),
      poolStart: String(config.poolStart || '').trim().replace(/\/\d+$/, ''),
      poolEnd: String(config.poolEnd || '').trim().replace(/\/\d+$/, ''),
    };

    try {
      // Step 1: Add IP address to interface
      let addressError = '';
      try {
        if (isRestApi) {
          await this.restApiCall(routerConfig!, 'POST', '/ip/address/add', {
            address: config.address,
            interface: config.interface,
            comment: 'Hotspot',
          });
        } else {
          const client = this.getClient(routerId);
          await client.write('/ip/address/add', [
            `=address=${config.address}`,
            `=interface=${config.interface}`,
            `=comment=Hotspot`,
          ]);
        }
      } catch (err: any) {
        if (!skipIfExists(err)) throw err;
        addressError = err.message;
      }

      // Verify the interface really carries the address WITH its mask; an
      // exists-error is only acceptable if the existing entry is correct.
      const addressRows: any[] = isRestApi
        ? await this.restApiCall(routerConfig!, 'GET', '/ip/address')
        : await this.getClient(routerId).write('/ip/address/print');
      const bareIp = config.address.replace(/\/\d+$/, '');
      const addrRow = (Array.isArray(addressRows) ? addressRows : []).find(
        (a: any) => a.interface === config.interface && String(a.address || '').replace(/\/\d+$/, '') === bareIp
      );
      if (!addrRow) {
        throw new Error(`Address ${config.address} is missing on interface ${config.interface}${addressError ? ` (${addressError})` : ''}`);
      }
      if (addrRow.address !== config.address) {
        // Heal a leftover bare /32 (or any wrong mask) in place.
        const previousAddress = addrRow.address;
        if (isRestApi) {
          await this.restApiCall(routerConfig!, 'PATCH', `/ip/address/${addrRow['.id']}`, { address: config.address });
        } else {
          await this.getClient(routerId).write('/ip/address/set', [`.id=${addrRow['.id']}`, `=address=${config.address}`]);
        }
        results.addressRepaired = `${previousAddress} -> ${config.address}`;
      }
      results.address = `${config.interface} ${config.address}`;

      // Step 2: Create address pool
      const poolName = `hs-pool-${config.interface}`;
      let poolError = '';
      try {
        if (isRestApi) {
          await this.restApiCall(routerConfig!, 'POST', '/ip/pool/add', {
            name: poolName,
            ranges: `${config.poolStart}-${config.poolEnd}`,
          });
        } else {
          const client = this.getClient(routerId);
          await client.write('/ip/pool/add', [
            `=name=${poolName}`,
            `=ranges=${config.poolStart}-${config.poolEnd}`,
          ]);
        }
      } catch (err: any) {
        if (!skipIfExists(err)) throw err;
        poolError = err.message;
      }
      // A DHCP server pointed at a pool that does not exist shows "unknown" and
      // hands out nothing, so prove the pool is really on the router.
      const poolRows: any[] = isRestApi
        ? await this.restApiCall(routerConfig!, 'GET', '/ip/pool')
        : await this.getClient(routerId).write('/ip/pool/print');
      if (!(Array.isArray(poolRows) && poolRows.some((p: any) => p.name === poolName))) {
        throw new Error(`Address pool '${poolName}' is missing on the router${poolError ? ` (${poolError})` : ''}`);
      }
      results.pool = poolName;

      // Step 3: Create DHCP server on the interface, linked to the pool
      const dhcpName = `dhcp-${config.interface}`;
      let dhcpError = '';
      const listDhcpServers = async (): Promise<any[]> => {
        const rows: any[] = isRestApi
          ? await this.restApiCall(routerConfig!, 'GET', '/ip/dhcp-server')
          : await this.getClient(routerId).write('/ip/dhcp-server/print');
        return Array.isArray(rows) ? rows : [];
      };
      const linkedPool = (server: any) => String(server['address-pool'] || server.pool || '');
      try {
        if (isRestApi) {
          await this.restApiCall(routerConfig!, 'POST', '/ip/dhcp-server/add', {
            name: dhcpName,
            interface: config.interface,
            'address-pool': poolName,
            'lease-time': '10m',
          });
        } else {
          const client = this.getClient(routerId);
          await client.write('/ip/dhcp-server/add', [
            `=name=${dhcpName}`,
            `=interface=${config.interface}`,
            `=address-pool=${poolName}`,
            `=lease-time=10m`,
          ]);
        }
      } catch (err: any) {
        if (!skipIfExists(err)) throw err;
        dhcpError = err.message;
      }
      // REST property names differ across RouterOS builds (address-pool vs
      // pool); make sure the server is really linked before continuing.
      let dhcpRow = (await listDhcpServers()).find((s: any) => s.name === dhcpName);
      if (!dhcpRow) {
        throw new Error(`DHCP server '${dhcpName}' was not created${dhcpError ? ` (${dhcpError})` : ''}`);
      }
      if (linkedPool(dhcpRow) !== poolName) {
        const setPool = async (field: string) => {
          if (isRestApi) {
            await this.restApiCall(routerConfig!, 'PATCH', `/ip/dhcp-server/${dhcpRow!['.id']}`, { [field]: poolName });
          } else {
            await this.getClient(routerId).write('/ip/dhcp-server/set', [`.id=${dhcpRow!['.id']}`, `=address-pool=${poolName}`]);
          }
        };
        for (const field of isRestApi ? ['address-pool', 'pool'] : ['address-pool']) {
          if (linkedPool(dhcpRow) === poolName) break;
          try {
            await setPool(field);
            dhcpRow = (await listDhcpServers()).find((s: any) => s.name === dhcpName) || dhcpRow;
          } catch { /* try the next property name */ }
        }
        if (!dhcpRow || linkedPool(dhcpRow) !== poolName) {
          throw new Error(`DHCP server '${dhcpName}' is not linked to pool '${poolName}' (router reports '${dhcpRow ? linkedPool(dhcpRow) || 'unknown' : 'missing'}')`);
        }
        results.dhcpRepaired = `${dhcpName} pool -> ${poolName}`;
      }
      results.dhcp = dhcpName;

      // Step 4: Create DHCP network (gateway + DNS for clients)
      try {
        // config.address is like "10.0.0.1/24" — need network address "10.0.0.0/24"
        const ipPart = config.address.replace(/\/\d+/, '');
        const cidr = config.address.match(/\/\d+/)?.[0] || '/24';
        const octets = ipPart.split('.').map(Number);
        const maskBits = parseInt(cidr.slice(1), 10);
        const mask = maskBits >= 32 ? 0xFFFFFFFF : (~0 << (32 - maskBits)) >>> 0;
        const ipNum = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
        const networkNum = (ipNum & mask) >>> 0;
        const networkAddr = `${(networkNum >> 24) & 0xFF}.${(networkNum >> 16) & 0xFF}.${(networkNum >> 8) & 0xFF}.${networkNum & 0xFF}${cidr}`;
        const gateway = ipPart.replace(/\.\d+$/, '.1');
        if (isRestApi) {
          await this.restApiCall(routerConfig!, 'POST', '/ip/dhcp-server/network/add', {
            address: networkAddr,
            gateway: gateway,
            'dns-server': config.dnsServers,
          });
        } else {
          const client = this.getClient(routerId);
          await client.write('/ip/dhcp-server/network/add', [
            `=address=${networkAddr}`,
            `=gateway=${gateway}`,
            `=dns-server=${config.dnsServers}`,
          ]);
        }
        results.dhcpNetwork = networkAddr;
      } catch (err: any) {
        if (!skipIfExists(err)) throw err;
        results.dhcpNetwork = `${config.address} (already exists)`;
      }

      // Step 5: Use an existing hotspot profile or create one. The RouterOS
      // wizard's own profile is 'hsprof1' and is the one that carries proper
      // captive-portal settings, so prefer it by name instead of whichever
      // profile happens to come first (often the bare 'default' profile,
      // which leaves the server without portal behaviour).
      let profileName = 'hsprof1';
      try {
        let existingProfiles: any[] = [];
        if (isRestApi) {
          existingProfiles = await this.restApiCall(routerConfig!, 'GET', '/ip/hotspot/profile');
        } else {
          const client = this.getClient(routerId);
          existingProfiles = await client.write('/ip/hotspot/profile/print');
        }

        const profiles = Array.isArray(existingProfiles) ? existingProfiles : [];
        const usable = profiles.filter((p: any) => p.name && p.name !== 'default');
        const pick =
          profiles.find((p: any) => p.name === 'hsprof1') ||
          profiles.find((p: any) => p.name === `hsprof-${config.interface}`) ||
          usable[0];

        if (pick) {
          profileName = pick.name;
          results.profile = `${profileName} (existing)`;
        } else {
          // Only 'default' (or nothing) on the router: create hsprof1 with the
          // pool and DNS of this setup run.
          if (isRestApi) {
            await this.restApiCall(routerConfig!, 'POST', '/ip/hotspot/profile/add', {
              name: profileName,
              pool: poolName,
              'dns-server': config.dnsServers,
              'dns-name': config.dnsName,
            });
          } else {
            const client = this.getClient(routerId);
            await client.write('/ip/hotspot/profile/add', [
              `=name=${profileName}`,
              `=address-pool=${poolName}`,
              `=dns-server=${config.dnsServers}`,
              `=dns-name=${config.dnsName}`,
            ]);
          }
          results.profile = profileName;
        }
      } catch (err: any) {
        if (!skipIfExists(err)) throw err;
        results.profile = `${profileName} (already exists)`;
      }

      // Step 6: Create the hotspot server - profile, its OWN address pool,
      // and ENABLED. The data comes from the setup run, not from the profile
      // (hsprof1 usually has no pool of its own).
      const serverName = `hotspot-${config.interface}`;
      const listHotspotServers = async (): Promise<any[]> => {
        const rows: any[] = isRestApi
          ? await this.restApiCall(routerConfig!, 'GET', '/ip/hotspot')
          : await this.getClient(routerId).write('/ip/hotspot/print');
        return Array.isArray(rows) ? rows : [];
      };
      const isEnabled = (server: any) => !(server.disabled === true || server.disabled === 'true' || server.disabled === 'yes');
      // REST exposes the server pool as 'pool'; the 8728 API uses 'address-pool'.
      const serverPool = (server: any) => String(server.pool || server['address-pool'] || '');
      let serverError = '';
      if (isRestApi) {
        // RouterOS builds disagree on the hotspot server pool parameter: the
        // REST read output calls it 'pool', but some v7 builds reject that as
        // "unknown parameter pool" and only accept 'address-pool'. Send
        // address-pool first, then drop whatever parameter a build rejects by
        // name and retry instead of failing the whole setup.
        const addBody: Record<string, any> = {
          name: serverName,
          interface: config.interface,
          profile: profileName,
          'address-pool': poolName,
          disabled: false,
        };
        for (let attempt = 0; ; attempt++) {
          try {
            await this.restApiCall(routerConfig!, 'POST', '/ip/hotspot/add', addBody);
            break;
          } catch (err: any) {
            const msg = String(err?.message || '');
            const unknown = msg.match(/unknown parameter\s+([A-Za-z0-9-]+)/i);
            if (unknown && unknown[1] in addBody && attempt < 3) {
              delete addBody[unknown[1]];
              continue;
            }
            if (skipIfExists(err)) { serverError = msg; break; }
            throw err;
          }
        }
      } else {
        try {
          const client = this.getClient(routerId);
          await client.write('/ip/hotspot/add', [
            `=name=${serverName}`,
            `=interface=${config.interface}`,
            `=profile=${profileName}`,
            `=address-pool=${poolName}`,
            `=disabled=no`,
          ]);
        } catch (err: any) {
          if (!skipIfExists(err)) throw err;
          serverError = err.message;
        }
      }
      // Some RouterOS builds drop profile/pool/disabled on REST add (the
      // server arrives disabled with no profile and no address pool). Verify
      // and heal before moving on.
      let serverRow = (await listHotspotServers()).find((s: any) => s.name === serverName);
      if (!serverRow) {
        throw new Error(`Hotspot server '${serverName}' was not created${serverError ? ` (${serverError})` : ''}`);
      }
      const needsHeal = () => serverRow.profile !== profileName || !isEnabled(serverRow) || serverPool(serverRow) !== poolName;
      if (needsHeal()) {
        const setServer = async (poolField: string) => {
          if (isRestApi) {
            await this.restApiCall(routerConfig!, 'PATCH', `/ip/hotspot/${serverRow['.id']}`, {
              profile: profileName,
              disabled: false,
              [poolField]: poolName,
            });
          } else {
            await this.getClient(routerId).write('/ip/hotspot/set', [
              `.id=${serverRow['.id']}`,
              `=profile=${profileName}`,
              `=disabled=no`,
              `=address-pool=${poolName}`,
            ]);
          }
        };
        for (const field of isRestApi ? ['address-pool', 'pool'] : ['address-pool']) {
          if (!needsHeal()) break;
          try {
            await setServer(field);
            serverRow = (await listHotspotServers()).find((s: any) => s.name === serverName) || serverRow;
          } catch { /* try the next property name */ }
        }
        if (needsHeal()) {
          throw new Error(
            `Hotspot server '${serverName}' is ${isEnabled(serverRow) ? 'enabled' : 'disabled'} with profile '${serverRow.profile || 'none'}' and pool '${serverPool(serverRow) || 'none'}' - expected '${profileName}' on '${poolName}' enabled`
          );
        }
        results.serverRepaired = `${serverName} -> profile ${profileName}, pool ${poolName}, enabled`;
      }
      results.server = `${serverName} (profile ${profileName}, pool ${poolName}, enabled)`;

      // Step 7: Create user profile
      const userProfileName = `hsuser-${config.interface}`;
      try {
        if (isRestApi) {
          await this.restApiCall(routerConfig!, 'POST', '/ip/hotspot/user/profile/add', {
            name: userProfileName,
            'rate-limit': '1M/1M',
          });
        } else {
          const client = this.getClient(routerId);
          await client.write('/ip/hotspot/user/profile/add', [
            `=name=${userProfileName}`,
            `=address-pool=${poolName}`,
            `=rate-limit=1M/1M`,
          ]);
        }
        results.userProfile = userProfileName;
      } catch (err: any) {
        if (!skipIfExists(err)) throw err;
        results.userProfile = `${userProfileName} (already exists)`;
      }

      // Step 8: Create admin user
      try {
        if (isRestApi) {
          // Verify profile exists by fetching it
          const profiles = await this.restApiCall(routerConfig!, 'GET', '/ip/hotspot/user/profile');
          const profileExists = Array.isArray(profiles) && profiles.some((p: any) => p.name === userProfileName);
          
          if (!profileExists) {
            throw new Error(`User profile '${userProfileName}' does not exist. Profile creation may have failed.`);
          }
          
          await this.restApiCall(routerConfig!, 'POST', '/ip/hotspot/user/add', {
            name: config.adminUsername,
            password: config.adminPassword,
            profile: userProfileName,
            comment: 'Hotspot Admin',
          });
        } else {
          const client = this.getClient(routerId);
          await client.write('/ip/hotspot/user/add', [
            `=name=${config.adminUsername}`,
            `=password=${config.adminPassword}`,
            `=profile=${userProfileName}`,
            `=comment=Hotspot Admin`,
          ]);
        }
        results.adminUser = config.adminUsername;
      } catch (err: any) {
        if (!skipIfExists(err)) throw err;
        results.adminUser = `${config.adminUsername} (already exists)`;
      }

      return results;
    } catch (err) {
      console.error(`setupHotspot failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getWalledGarden(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const entries = await this.restApiCall(config, 'GET', '/ip/hotspot/walled-garden');
      return Array.isArray(entries) ? entries : [];
    }

    const client = this.getClient(routerId);
    try {
      const result = await client.write('/ip/hotspot/walled-garden/print');
      return Array.isArray(result) ? result : [];
    } catch (err) {
      console.log(`Walled garden query failed for router ${routerId}, returning empty array`);
      return [];
    }
  }

  async createWalledGarden(routerId: number, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return await this.restApiCall(config, 'POST', '/ip/hotspot/walled-garden/add', data);
    }

    const client = this.getClient(routerId);
    try {
      const command = ['/ip/hotspot/walled-garden/add'];
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') {
          command.push(`=${key}=${value}`);
        }
      }
      return await client.write(command);
    } catch (err) {
      console.error(`createWalledGarden failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  /*
   * The walled-garden IP sub-menu (`/ip/hotspot/walled-garden/ip`). Only a rule
   * created HERE opens an address for an UNAUTHENTICATED hotspot client, because
   * only this menu takes dst-address and installs the real `hs-unauth return`
   * filter/NAT rules. The general menu matches hostnames (`dst-host`); giving it
   * a bare IP creates a rule that passes nothing. Its action word is `accept`,
   * not the general menu's `allow`.
   */
  async getWalledGardenIp(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const entries = await this.restApiCall(config, 'GET', '/ip/hotspot/walled-garden/ip');
      return Array.isArray(entries) ? entries : [];
    }

    const client = this.getClient(routerId);
    try {
      const result = await client.write('/ip/hotspot/walled-garden/ip/print');
      return Array.isArray(result) ? result : [];
    } catch (err) {
      console.log(`Walled garden IP query failed for router ${routerId}, returning empty array`);
      return [];
    }
  }

  async createWalledGardenIp(routerId: number, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return await this.restApiCall(config, 'POST', '/ip/hotspot/walled-garden/ip/add', data);
    }

    const client = this.getClient(routerId);
    try {
      const command = ['/ip/hotspot/walled-garden/ip/add'];
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') {
          command.push(`=${key}=${value}`);
        }
      }
      return await client.write(command);
    } catch (err) {
      console.error(`createWalledGardenIp failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async deleteWalledGarden(routerId: number, id: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `/ip/hotspot/walled-garden/${id}`);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write(['/ip/hotspot/walled-garden/remove', `=.id=${id}`]);
    } catch (err) {
      console.error(`deleteWalledGarden failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async moveWalledGarden(routerId: number, id: string, destination: number): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'POST', '/ip/hotspot/walled-garden/move', {
        numbers: id,
        destination: String(destination),
      });
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write(['/ip/hotspot/walled-garden/move', `=.id=${id}`, `=destination=${destination}`]);
    } catch (err) {
      console.error(`moveWalledGarden failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async updateWalledGarden(routerId: number, id: string, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return await this.restApiCall(config, 'PATCH', `/ip/hotspot/walled-garden/${id}`, data);
    }

    const client = this.getClient(routerId);
    try {
      const command = [`/ip/hotspot/walled-garden/set`, `.id=${id}`];
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') {
          command.push(`=${key}=${value}`);
        }
      }
      return await client.write(command);
    } catch (err) {
      console.error(`updateWalledGarden failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getIpBindings(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const bindings = await this.restApiCall(config, 'GET', '/ip/hotspot/ip-binding');
      return Array.isArray(bindings) ? bindings : [];
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/ip/hotspot/ip-binding/print');
    } catch (err) {
      console.error(`getIpBindings failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async createIpBinding(routerId: number, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return await this.restApiCall(config, 'PUT', '/ip/hotspot/ip-binding', data);
    }

    const client = this.getClient(routerId);
    try {
      const command = ['/ip/hotspot/ip-binding/add'];
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') {
          command.push(`=${key}=${value}`);
        }
      }
      return await client.write(command);
    } catch (err) {
      console.error(`createIpBinding failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async deleteIpBinding(routerId: number, id: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `/ip/hotspot/ip-binding/${id}`);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write(['/ip/hotspot/ip-binding/remove', `=.id=${id}`]);
    } catch (err) {
      console.error(`deleteIpBinding failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async updateIpBinding(routerId: number, id: string, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return await this.restApiCall(config, 'PATCH', `/ip/hotspot/ip-binding/${id}`, data);
    }

    const client = this.getClient(routerId);
    try {
      const command = ['/ip/hotspot/ip-binding/set', `=.id=${id}`];
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') {
          command.push(`=${key}=${value}`);
        }
      }
      return await client.write(command);
    } catch (err) {
      console.error(`updateIpBinding failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getHotspotCookie(routerId: number): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const cookie = await this.restApiCall(config, 'GET', '/ip/hotspot/cookie');
      return Array.isArray(cookie) && cookie.length > 0 ? cookie[0] : null;
    }

    const client = this.getClient(routerId);
    try {
      const result = await client.write('/ip/hotspot/cookie/print');
      return Array.isArray(result) && result.length > 0 ? result[0] : null;
    } catch (err) {
      console.log(`Cookie query failed for router ${routerId}, returning null`);
      return null;
    }
  }

  async getHotspotCookies(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const cookies = await this.restApiCall(config, 'GET', '/ip/hotspot/cookie');
      return Array.isArray(cookies) ? cookies : [];
    }

    const client = this.getClient(routerId);
    try {
      const result = await client.write('/ip/hotspot/cookie/print');
      return Array.isArray(result) ? result : [];
    } catch (err) {
      console.log(`Cookies query failed for router ${routerId}, returning empty array`);
      return [];
    }
  }

  async deleteHotspotCookie(routerId: number, cookieId: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `/ip/hotspot/cookie/${cookieId}`);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write(['/ip/hotspot/cookie/remove', `=.id=${cookieId}`]);
    } catch (err) {
      console.error(`deleteHotspotCookie failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getUserProfiles(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const profiles = await this.restApiCall(config, 'GET', '/ip/hotspot/user/profile');
      return Array.isArray(profiles) ? profiles : [];
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/ip/hotspot/user/profile/print');
    } catch (err) {
      console.error(`getUserProfiles failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async createUserProfile(routerId: number, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return await this.restApiCall(config, 'POST', '/ip/hotspot/user/profile/add', data);
    }

    const client = this.getClient(routerId);
    try {
      const command = ['/ip/hotspot/user/profile/add'];
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') {
          command.push(`=${key}=${value}`);
        }
      }
      return await client.write(command);
    } catch (err) {
      console.error(`createUserProfile failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async updateUserProfile(routerId: number, profileId: string, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return await this.restApiCall(config, 'PUT', `/ip/hotspot/user/profile/${profileId}`, data);
    }

    const client = this.getClient(routerId);
    try {
      const command = [`/ip/hotspot/user/profile/set`, `.id=${profileId}`];
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') {
          command.push(`=${key}=${value}`);
        }
      }
      return await client.write(command);
    } catch (err) {
      console.error(`updateUserProfile failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async deleteUserProfile(routerId: number, profileId: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `/ip/hotspot/user/profile/${profileId}`);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write(['/ip/hotspot/user/profile/remove', `.id=${profileId}`]);
    } catch (err) {
      console.error(`deleteUserProfile failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async setHotspotCookie(routerId: number, data: any): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const existing = await this.getHotspotCookie(routerId);
      if (existing && existing['.id']) {
        return await this.restApiCall(config, 'PUT', `/ip/hotspot/cookie/${existing['.id']}`, data);
      }
      return await this.restApiCall(config, 'POST', '/ip/hotspot/cookie', data);
    }

    const client = this.getClient(routerId);
    try {
      const existing = await client.write('/ip/hotspot/cookie/print');
      if (Array.isArray(existing) && existing.length > 0 && existing[0]['.id']) {
        const command = ['/ip/hotspot/cookie/set', `=.id=${existing[0]['.id']}`];
        for (const [key, value] of Object.entries(data)) {
          if (value !== undefined && value !== null && value !== '') {
            command.push(`=${key}=${value}`);
          }
        }
        return await client.write(command);
      } else {
        const command = ['/ip/hotspot/cookie/add'];
        for (const [key, value] of Object.entries(data)) {
          if (value !== undefined && value !== null && value !== '') {
            command.push(`=${key}=${value}`);
          }
        }
        return await client.write(command);
      }
    } catch (err) {
      console.error(`setHotspotCookie failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getInterfaces(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const interfaces = await this.restApiCall(config, 'GET', '/interface');
      return Array.isArray(interfaces) ? interfaces : [];
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/interface/print');
    } catch (err) {
      console.error(`getInterfaces failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getInterfaceTraffic(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const traffic = await this.restApiCall(config, 'GET', '/interface/monitor-traffic?once=true');
      return Array.isArray(traffic) ? traffic : [];
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/interface/monitor-traffic', ['=once=']);
    } catch (err) {
      console.error(`getInterfaceTraffic failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  private async genericList(routerId: number, restPath: string, apiPath: string): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);
    if (config?.useRestApi) {
      const result = await this.restApiCall(config, 'GET', restPath);
      return Array.isArray(result) ? result : [];
    }
    const client = this.getClient(routerId);
    try {
      return await client.write(apiPath);
    } catch (err) {
      console.error(`genericList ${apiPath} failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  private async genericCreate(routerId: number, restPath: string, apiPath: string, data: Record<string, any>): Promise<any> {
    const config = this.routerConfigs.get(routerId);
    if (config?.useRestApi) {
      return await this.restApiCall(config, 'POST', restPath, data);
    }
    const client = this.getClient(routerId);
    try {
      const params: string[] = [];
      for (const [key, value] of Object.entries(data)) {
        params.push(`=${key}=${value}`);
      }
      const result = await client.write(apiPath, params);
      return result[0] || {};
    } catch (err) {
      console.error(`genericCreate ${apiPath} failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  private async genericUpdate(routerId: number, restPath: string, apiPath: string, id: string, data: Record<string, any>): Promise<any> {
    const config = this.routerConfigs.get(routerId);
    if (config?.useRestApi) {
      return await this.restApiCall(config, 'PUT', `${restPath}/${id}`, data);
    }
    const client = this.getClient(routerId);
    try {
      const params: string[] = [`=.id=${id}`];
      for (const [key, value] of Object.entries(data)) {
        params.push(`=${key}=${value}`);
      }
      const result = await client.write(apiPath, params);
      return result[0] || {};
    } catch (err) {
      console.error(`genericUpdate ${apiPath} failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  private async genericDelete(routerId: number, restPath: string, apiPath: string, id: string): Promise<any> {
    const config = this.routerConfigs.get(routerId);
    if (config?.useRestApi) {
      return await this.restApiCall(config, 'DELETE', `${restPath}/${id}`);
    }
    const client = this.getClient(routerId);
    try {
      const result = await client.write(apiPath, [`=.id=${id}`]);
      return result[0] || {};
    } catch (err) {
      console.error(`genericDelete ${apiPath} failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async getInterfaceList(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/interface/list', '/interface/list/print');
  }
  async createInterfaceList(routerId: number, data: Record<string, any>): Promise<any> {
    return this.genericCreate(routerId, '/interface/list/add', '/interface/list/add', data);
  }
  async updateInterfaceList(routerId: number, id: string, data: Record<string, any>): Promise<any> {
    return this.genericUpdate(routerId, '/interface/list', '/interface/list/set', id, data);
  }
  async deleteInterfaceList(routerId: number, id: string): Promise<any> {
    return this.genericDelete(routerId, '/interface/list', '/interface/list/remove', id);
  }

  async getEthernet(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/interface/ethernet', '/interface/ethernet/print');
  }
  async updateEthernet(routerId: number, id: string, data: Record<string, any>): Promise<any> {
    return this.genericUpdate(routerId, '/interface/ethernet', '/interface/ethernet/set', id, data);
  }

  async getVlans(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/interface/vlan', '/interface/vlan/print');
  }
  async createVlan(routerId: number, data: Record<string, any>): Promise<any> {
    return this.genericCreate(routerId, '/interface/vlan/add', '/interface/vlan/add', data);
  }
  async updateVlan(routerId: number, id: string, data: Record<string, any>): Promise<any> {
    return this.genericUpdate(routerId, '/interface/vlan', '/interface/vlan/set', id, data);
  }
  async deleteVlan(routerId: number, id: string): Promise<any> {
    return this.genericDelete(routerId, '/interface/vlan', '/interface/vlan/remove', id);
  }

  async getBridges(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/interface/bridge', '/interface/bridge/print');
  }
  async createBridge(routerId: number, data: Record<string, any>): Promise<any> {
    return this.genericCreate(routerId, '/interface/bridge/add', '/interface/bridge/add', data);
  }
  async updateBridge(routerId: number, id: string, data: Record<string, any>): Promise<any> {
    return this.genericUpdate(routerId, '/interface/bridge', '/interface/bridge/set', id, data);
  }
  async deleteBridge(routerId: number, id: string): Promise<any> {
    return this.genericDelete(routerId, '/interface/bridge', '/interface/bridge/remove', id);
  }

  async getEoIP(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/interface/eoip', '/interface/eoip/print');
  }
  async createEoIP(routerId: number, data: Record<string, any>): Promise<any> {
    return this.genericCreate(routerId, '/interface/eoip/add', '/interface/eoip/add', data);
  }
  async updateEoIP(routerId: number, id: string, data: Record<string, any>): Promise<any> {
    return this.genericUpdate(routerId, '/interface/eoip', '/interface/eoip/set', id, data);
  }
  async deleteEoIP(routerId: number, id: string): Promise<any> {
    return this.genericDelete(routerId, '/interface/eoip', '/interface/eoip/remove', id);
  }

  async getIpTunnels(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/interface/ipip', '/interface/ipip/print');
  }
  async createIpTunnel(routerId: number, data: Record<string, any>): Promise<any> {
    return this.genericCreate(routerId, '/interface/ipip/add', '/interface/ipip/add', data);
  }
  async updateIpTunnel(routerId: number, id: string, data: Record<string, any>): Promise<any> {
    return this.genericUpdate(routerId, '/interface/ipip', '/interface/ipip/set', id, data);
  }
  async deleteIpTunnel(routerId: number, id: string): Promise<any> {
    return this.genericDelete(routerId, '/interface/ipip', '/interface/ipip/remove', id);
  }

  async getGRE(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/interface/gre', '/interface/gre/print');
  }
  async createGRE(routerId: number, data: Record<string, any>): Promise<any> {
    return this.genericCreate(routerId, '/interface/gre/add', '/interface/gre/add', data);
  }
  async updateGRE(routerId: number, id: string, data: Record<string, any>): Promise<any> {
    return this.genericUpdate(routerId, '/interface/gre', '/interface/gre/set', id, data);
  }
  async deleteGRE(routerId: number, id: string): Promise<any> {
    return this.genericDelete(routerId, '/interface/gre', '/interface/gre/remove', id);
  }

  async getVRRP(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/interface/vrrp', '/interface/vrrp/print');
  }
  async createVRRP(routerId: number, data: Record<string, any>): Promise<any> {
    return this.genericCreate(routerId, '/interface/vrrp/add', '/interface/vrrp/add', data);
  }
  async updateVRRP(routerId: number, id: string, data: Record<string, any>): Promise<any> {
    return this.genericUpdate(routerId, '/interface/vrrp', '/interface/vrrp/set', id, data);
  }
  async deleteVRRP(routerId: number, id: string): Promise<any> {
    return this.genericDelete(routerId, '/interface/vrrp', '/interface/vrrp/remove', id);
  }

  async getBonding(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/interface/bonding', '/interface/bonding/print');
  }
  async createBonding(routerId: number, data: Record<string, any>): Promise<any> {
    return this.genericCreate(routerId, '/interface/bonding/add', '/interface/bonding/add', data);
  }
  async updateBonding(routerId: number, id: string, data: Record<string, any>): Promise<any> {
    return this.genericUpdate(routerId, '/interface/bonding', '/interface/bonding/set', id, data);
  }
  async deleteBonding(routerId: number, id: string): Promise<any> {
    return this.genericDelete(routerId, '/interface/bonding', '/interface/bonding/remove', id);
  }

  async getMACsec(routerId: number): Promise<any[]> {
    return this.genericList(routerId, '/interface/macsec', '/interface/macsec/print');
  }
  async createMACsec(routerId: number, data: Record<string, any>): Promise<any> {
    return this.genericCreate(routerId, '/interface/macsec/add', '/interface/macsec/add', data);
  }
  async updateMACsec(routerId: number, id: string, data: Record<string, any>): Promise<any> {
    return this.genericUpdate(routerId, '/interface/macsec', '/interface/macsec/set', id, data);
  }
  async deleteMACsec(routerId: number, id: string): Promise<any> {
    return this.genericDelete(routerId, '/interface/macsec', '/interface/macsec/remove', id);
  }

  async updateInterface(routerId: number, id: string, data: Record<string, any>): Promise<any> {
    return this.genericUpdate(routerId, '/interface', '/interface/set', id, data);
  }

  private async hasFlashDirectory(routerId: number): Promise<boolean> {
    if (this.hasFlashCache.has(routerId)) {
      return this.hasFlashCache.get(routerId)!;
    }

    const config = this.routerConfigs.get(routerId);
    if (!config) return false;

    try {
      if (config.useRestApi) {
        const protocol = config.port === 443 ? 'https' : 'http';
        const url = `${protocol}://${config.host}:${config.port}/rest/file`;
        const auth = Buffer.from(`${config.username}:${config.password}`).toString('base64');
        const response = await fetch(url, {
          method: 'GET',
          headers: { 'Authorization': `Basic ${auth}` },
        });
        if (response.ok) {
          const files = await response.json();
          const hasFlash = Array.isArray(files) && files.some((f: any) => f.name && f.name.startsWith('flash/'));
          this.hasFlashCache.set(routerId, hasFlash);
          return hasFlash;
        }
      } else {
        const client = this.getClient(routerId);
        const files = await client.write('/file/print');
        const hasFlash = Array.isArray(files) && files.some((f: any) => f.name && f.name.startsWith('flash/'));
        this.hasFlashCache.set(routerId, hasFlash);
        return hasFlash;
      }
    } catch (err) {
      console.error(`Failed to check flash directory for router ${routerId}:`, (err as Error).message);
    }

    // Detection failed — return false but don't cache, so a later check can succeed
    return false;
  }

  async uploadFile(routerId: number, filename: string, content: string | Buffer): Promise<void> {
    const config = this.routerConfigs.get(routerId);
    if (!config) {
      throw new Error(`Router ${routerId} not found`);
    }

    const hasFlash = await this.hasFlashDirectory(routerId);
    const remoteName = hasFlash
      ? (filename.startsWith('flash/') ? filename : `flash/${filename}`)
      : (filename.startsWith('flash/') ? filename.slice(6) : filename);

    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');

    if (config.useRestApi) {
      const protocol = config.port === 443 ? 'https' : 'http';
      const url = `${protocol}://${config.host}:${config.port}/rest/file/add?name=${encodeURIComponent(remoteName)}`;
      const auth = Buffer.from(`${config.username}:${config.password}`).toString('base64');
      const response = await fetch(url, {
        method: 'PUT',
        headers: {
          'Authorization': `Basic ${auth}`,
        },
        body: data,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`REST upload failed: ${response.status} ${response.statusText}${text ? ' - ' + text.slice(0, 200) : ''}`);
      }
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const socket = new net.Socket();
      let incoming: Buffer = Buffer.alloc(0);
      let state: 'login' | 'query' | 'removing' | 'adding' | 'final' = 'login';
      let settled = false;
      let chunkOffset = 0;
      let fileId = '';

      const timeout = setTimeout(() => {
        fail(new Error('File upload timed out'));
      }, 60000); // Increased from 30s to 60s for large files

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        socket.destroy();
        reject(err);
      };

      const succeed = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        socket.end();
        resolve();
      };

      const sendChunks = () => {
        const CHUNK = 8192;
        let totalSent = 0;
        let chunkIndex = 0;
        const chunks: Buffer[] = [];

        // Prepare all chunks
        while (chunkOffset < data.length) {
          const end = Math.min(chunkOffset + CHUNK, data.length);
          const chunk = data.subarray(chunkOffset, end);
          // Send with length encoding as per MikroTik API spec
          chunks.push(Buffer.concat([this.encodeApiLength(chunk.length), chunk]));
          totalSent += chunk.length;
          chunkOffset = end;
          chunkIndex++;
        }

        console.log(`[uploadFile] Prepared ${chunkIndex} chunks (${totalSent} bytes), sending with flush`);

        // Send all chunks sequentially with proper flushing
        let sendIndex = 0;
        const sendNext = () => {
          if (sendIndex < chunks.length) {
            const written = socket.write(chunks[sendIndex], () => {
              sendIndex++;
              sendNext();
            });
            if (!written) {
              // Wait for drain if buffer is full
              socket.once('drain', () => {
                sendIndex++;
                sendNext();
              });
            }
          } else {
            // All chunks sent, now send zero-length terminator
            console.log(`[uploadFile] All chunks sent, sending terminator`);
            socket.write(Buffer.from([0]), () => {
              console.log(`[uploadFile] Terminator sent, waiting for router response`);
              state = 'final';
            });
          }
        };

        sendNext();
      };

      socket.on('data', (buf: Buffer) => {
        incoming = Buffer.concat([incoming, buf]);
        let parsed = this.parseApiSentence(incoming);
        while (parsed) {
          incoming = parsed.rest;
          const words = parsed.sentence;
          const type = words[0] || '';

          console.log(`[uploadFile] State: ${state}, Received: ${type}`);

          if (type === '!fatal') {
            fail(new Error(words.slice(1).join(' ') || 'Router rejected the command'));
            return;
          }

          if (state === 'login' && type === '!done') {
            const ret = words.find((w) => w.startsWith('=ret='));
            if (ret && ret.length > 5) {
              const challengeHex = ret.slice(5);
              const challenge = Buffer.alloc(config.password.length + 17);
              challenge.write(String.fromCharCode(0) + config.password);
              challenge.write(challengeHex, config.password.length + 1, challengeHex.length / 2, 'hex');
              const resp = '00' + crypto.createHash('MD5').update(challenge).digest('hex');
              socket.write(this.buildApiSentence(['/login', `=name=${config.username}`, `=response=${resp}`]));
            } else {
              state = 'query';
              socket.write(this.buildApiSentence(['/file/print']));
            }
          } else if (state === 'query' && type === '!re') {
            const nameWord = words.find((w) => w.startsWith('=name='));
            const idWord = words.find((w) => w.startsWith('=.id='));
            if (nameWord && nameWord.slice(6) === remoteName && idWord) {
              fileId = idWord.slice(5);
            }
          } else if (state === 'query' && type === '!done') {
            console.log(`[uploadFile] Query done, fileId=${fileId || 'none'}`);
            if (fileId) {
              state = 'removing';
              socket.write(this.buildApiSentence(['/file/remove', `=.id=${fileId}`]));
            } else {
              state = 'adding';
              socket.write(this.buildApiSentence(['/file/add', `=name=${remoteName}`]));
            }
          } else if (state === 'removing' && type === '!done') {
            console.log(`[uploadFile] Remove done, adding file`);
            state = 'adding';
            socket.write(this.buildApiSentence(['/file/add', `=name=${remoteName}`]));
          } else if (state === 'adding' && type === '!re') {
            console.log(`[uploadFile] Ignoring !re in adding state`);
          } else if (state === 'adding' && type === '!done') {
            console.log(`[uploadFile] File created, sending ${data.length} bytes in chunks`);
            sendChunks();
          } else if (state === 'adding' && type === '!trap') {
            fail(new Error(words.slice(1).join(' ') || 'Failed to create file'));
            return;
          } else if (state === 'final' && type === '!trap') {
            const errorMsg = words.slice(1).join(' ') || 'Failed to write file content';
            console.log(`[uploadFile] Router rejected file content: ${errorMsg}`);
            fail(new Error(errorMsg));
            return;
          } else if (state === 'final' && type === '!done') {
            console.log(`[uploadFile] Upload complete`);
            succeed();
            return;
          } else {
            console.log(`[uploadFile] Unhandled: state=${state}, type=${type}, words=${words.join(', ')}`);
          }

          parsed = this.parseApiSentence(incoming);
        }
      });

      socket.on('error', (err) => {
        console.log(`[uploadFile] Socket error: ${err.message}`);
        fail(err);
      });
      socket.on('close', () => {
        console.log(`[uploadFile] Socket closed`);
        fail(new Error('Connection closed unexpectedly during file upload'));
      });

      socket.connect(config.port, config.host, () => {
        socket.write(this.buildApiSentence(['/login', `=name=${config.username}`, `=password=${config.password}`]));
      });
    });
  }

  async uploadFileSFTP(routerId: number, filename: string, content: string | Buffer): Promise<void> {
    const config = this.routerConfigs.get(routerId);
    if (!config) {
      throw new Error(`Router ${routerId} not found`);
    }

    const hasFlash = await this.hasFlashDirectory(routerId);
    const remotePath = hasFlash
      ? (filename.startsWith('flash/') ? filename : `flash/${filename}`)
      : (filename.startsWith('flash/') ? filename.slice(6) : filename);

    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');

    console.log(`[SFTP] Uploading ${data.length} bytes to ${remotePath} on ${config.host}`);

    return new Promise<void>((resolve, reject) => {
      const conn = new SSHClient();

      conn.on('ready', () => {
        console.log(`[SFTP] SSH connection established`);
        conn.sftp((err, sftp) => {
          if (err) {
            console.error(`[SFTP] SFTP error: ${err.message}`);
            reject(new Error(`SFTP connection failed: ${err.message}`));
            return;
          }

          console.log(`[SFTP] SFTP session opened, writing file`);

          // Ensure directory exists
          const dir = remotePath.substring(0, remotePath.lastIndexOf('/'));
          if (dir) {
            sftp.mkdir(dir, { mode: 0o755 }, (mkdirErr) => {
              if (mkdirErr) {
                console.log(`[SFTP] Directory may already exist: ${mkdirErr.message}`);
              }

              // Write file
              const writeStream = sftp.createWriteStream(remotePath);

              writeStream.on('close', () => {
                console.log(`[SFTP] File written successfully`);
                sftp.end();
                conn.end();
                resolve();
              });

              writeStream.on('error', (writeErr: Error) => {
                console.error(`[SFTP] Write error: ${writeErr.message}`);
                sftp.end();
                conn.end();
                reject(new Error(`File write failed: ${writeErr.message}`));
              });

              writeStream.write(data);
              writeStream.end();
            });
          } else {
            // No directory prefix, write directly
            const writeStream = sftp.createWriteStream(remotePath);

            writeStream.on('close', () => {
              console.log(`[SFTP] File written successfully`);
              sftp.end();
              conn.end();
              resolve();
            });

            writeStream.on('error', (writeErr: Error) => {
              console.error(`[SFTP] Write error: ${writeErr.message}`);
              sftp.end();
              conn.end();
              reject(new Error(`File write failed: ${writeErr.message}`));
            });

            writeStream.write(data);
            writeStream.end();
          }
        });
      });

      conn.on('error', (err) => {
        console.error(`[SFTP] Connection error: ${err.message}`);
        reject(new Error(`SSH connection failed: ${err.message}`));
      });

      conn.connect({
        host: config.host,
        port: 22,
        username: config.username,
        password: config.password,
        readyTimeout: 30000,
      });
    });
  }

  private encodeApiLength(len: number): Buffer {
    if (len < 0x80) {
      return Buffer.from([len]);
    } else if (len < 0x4000) {
      const l = len | 0x8000;
      return Buffer.from([(l >> 8) & 0xff, l & 0xff]);
    } else if (len < 0x200000) {
      const l = len | 0xc00000;
      return Buffer.from([(l >> 16) & 0xff, (l >> 8) & 0xff, l & 0xff]);
    } else if (len < 0x10000000) {
      const l = len | 0xe0000000;
      const b = Buffer.alloc(4);
      b.writeUInt32BE(l >>> 0, 0);
      return b;
    }
    const b = Buffer.alloc(5);
    b[0] = 0xf0;
    b.writeUInt32BE(len >>> 0, 1);
    return b;
  }

  private buildApiSentence(words: string[]): Buffer {
    const parts: Buffer[] = [];
    for (const word of words) {
      const data = Buffer.from(word, 'utf8');
      parts.push(this.encodeApiLength(data.length));
      parts.push(data);
    }
    parts.push(Buffer.from([0]));
    return Buffer.concat(parts);
  }

  private parseApiSentence(buffer: Buffer): { sentence: string[]; rest: Buffer } | null {
    const words: string[] = [];
    let pos = 0;

    const readLength = (): number | null => {
      if (pos >= buffer.length) return null;
      const first = buffer[pos++];
      if (first & 0x80) {
        if ((first & 0xc0) === 0x80) {
          if (pos >= buffer.length) return null;
          return ((first & 0x3f) << 8) | buffer[pos++];
        }
        if ((first & 0xe0) === 0xc0) {
          if (pos + 1 >= buffer.length) return null;
          const len = ((first & 0x1f) << 16) | (buffer[pos] << 8) | buffer[pos + 1];
          pos += 2;
          return len;
        }
        if ((first & 0xf0) === 0xe0) {
          if (pos + 2 >= buffer.length) return null;
          const len = ((first & 0x0f) << 24) | (buffer[pos] << 16) | (buffer[pos + 1] << 8) | buffer[pos + 2];
          pos += 3;
          return len;
        }
        if (pos + 3 >= buffer.length) return null;
        const len = (buffer[pos] << 24) | (buffer[pos + 1] << 16) | (buffer[pos + 2] << 8) | buffer[pos + 3];
        pos += 4;
        return len >>> 0;
      }
      return first;
    };

    for (;;) {
      const len = readLength();
      if (len === null) return null;
      if (len === 0) break;
      if (pos + len > buffer.length) return null;
      words.push(buffer.subarray(pos, pos + len).toString('utf8'));
      pos += len;
    }

    return { sentence: words, rest: buffer.subarray(pos) };
  }

  async getRadiusEntries(routerId: number): Promise<any[]> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      const entries = await this.restApiCall(config, 'GET', '/radius');
      return Array.isArray(entries) ? entries : [];
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/radius/print');
    } catch (err) {
      console.error(`getRadiusEntries failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async addRadiusEntry(routerId: number, address: string, secret: string, service: string = 'hotspot'): Promise<any> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      return await this.restApiCall(config, 'POST', '/radius', {
        address,
        secret,
        service,
        timeout: '5s',
      });
    }

    const client = this.getClient(routerId);
    try {
      return await client.write('/radius/add', [
        `=service=${service}`,
        `=address=${address}`,
        `=secret=${secret}`,
        '=timeout=5s',
      ]);
    } catch (err) {
      console.error(`addRadiusEntry failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async removeRadiusEntry(routerId: number, id: string): Promise<void> {
    const config = this.routerConfigs.get(routerId);

    if (config?.useRestApi) {
      await this.restApiCall(config, 'DELETE', `/radius/${id}`);
      return;
    }

    const client = this.getClient(routerId);
    try {
      await client.write(['/radius/remove', `=.id=${id}`]);
    } catch (err) {
      console.error(`removeRadiusEntry failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  async configureRadiusOnRouter(routerId: number, panelIp: string, sharedSecret: string): Promise<void> {
    try {
      const existing = await this.getRadiusEntries(routerId);
      const hotspotEntry = existing.find((e: any) => e.service === 'hotspot' && e.address === panelIp);

      if (hotspotEntry) {
        console.log(`[MikroTik] RADIUS entry already exists on router ${routerId} for ${panelIp}`);
        return;
      }

      const staleEntries = existing.filter((e: any) => e.service === 'hotspot');
      for (const entry of staleEntries) {
        await this.removeRadiusEntry(routerId, entry['.id']);
        console.log(`[MikroTik] Removed stale RADIUS hotspot entry on router ${routerId}`);
      }

      await this.addRadiusEntry(routerId, panelIp, sharedSecret, 'hotspot');
      console.log(`[MikroTik] RADIUS hotspot config pushed to router ${routerId} → ${panelIp}`);
    } catch (err) {
      console.error(`configureRadiusOnRouter failed for router ${routerId}:`, (err as Error).message);
      throw err;
    }
  }

  disconnectAll(): void {
    for (const [id, timer] of this.reconnectTimers) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();

    for (const [id, conn] of this.connections) {
      conn.removeAllListeners('error');
      conn.close().catch(() => {});
    }
    this.connections.clear();
    this.routerConfigs.clear();
    this.reconnectAttempts.clear();
  }

  private parseUptime(uptime: string): number {
    const match = uptime.match(/(\d+)w?(\d+)d?(\d+):(\d+):(\d+)/);
    if (!match) return 0;
    const weeks = parseInt(match[1] || '0');
    const days = parseInt(match[2] || '0');
    const hours = parseInt(match[3] || '0');
    const minutes = parseInt(match[4] || '0');
    const seconds = parseInt(match[5] || '0');
    return weeks * 604800 + days * 86400 + hours * 3600 + minutes * 60 + seconds;
  }
}

export const mikroTikService = new MikroTikService();
