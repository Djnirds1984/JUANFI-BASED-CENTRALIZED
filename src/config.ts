import dotenv from 'dotenv';
import os from 'os';

dotenv.config();

// Fallback when CONTROLLER_LAN_IP is not set: pick the first non-internal
// IPv4 address, skipping virtual interfaces (ZeroTier, Docker, WireGuard)
// and link-local APIPA addresses (a boot race where DHCP has not leased yet
// would otherwise bake 169.254.x into every stub and walled-garden rule).
function detectLanIp(): string {
  const skip = /^(zt|zabra|docker|veth|br-|tailscale|wg|ham|lo)/i;
  const ifaces = os.networkInterfaces();
  const names = Object.keys(ifaces).sort((a, b) => (skip.test(a) ? 1 : 0) - (skip.test(b) ? 1 : 0));
  for (const name of names) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal && !String(iface.address).startsWith('169.254.')) {
        return iface.address;
      }
    }
  }
  return '';
}

const port = parseInt(process.env.PORT || '3000', 10);

// LAN IP of this controller as seen by hotspot clients. Used to auto-allow it
// in each router's walled garden and to build stub portal redirect URLs.
// Falls back to auto-detected LAN IP when not set.
const controllerLanIp = (process.env.CONTROLLER_LAN_IP || '').trim() || detectLanIp();

// Public base URL the captive-portal stubs redirect to.
// Set PANEL_PUBLIC_URL when serving the portal through nginx / a domain, e.g.
//   PANEL_PUBLIC_URL=http://10.0.0.252          (nginx on port 80)
//   PANEL_PUBLIC_URL=https://portal.example.com (nginx + TLS)
// Leave unset to point straight at the node process (http://<lan-ip>:<PORT>).
const panelPublicUrl = (process.env.PANEL_PUBLIC_URL || '').trim().replace(/\/+$/, '');

// The localhost fallback is unreachable for hotspot clients — any stub pushed
// while it is active bakes a broken redirect into the router. Warn loudly so
// the operator pins CONTROLLER_LAN_IP / PANEL_PUBLIC_URL before pushing stubs.
if (!panelPublicUrl && !controllerLanIp) {
  console.warn(
    `[config] No LAN IP detected and CONTROLLER_LAN_IP / PANEL_PUBLIC_URL unset — ` +
    `portal stubs will redirect to http://localhost:${port}, which hotspot clients cannot reach. ` +
    `Set CONTROLLER_LAN_IP in .env.`
  );
}

export const config = {
  port,
  host: process.env.HOST || '0.0.0.0',
  jwtSecret: process.env.JWT_SECRET || 'default-secret-change-me',
  // Customer wallet accounts are signed with a DIFFERENT secret than the admin
  // panel: both sides verify with the same library, and sharing one secret would
  // let a customer token be replayed against the admin API (and vice versa).
  // Derived from JWT_SECRET by default so a single .env value still works.
  clientJwtSecret: (process.env.CLIENT_JWT_SECRET || '').trim()
    || `${process.env.JWT_SECRET || 'default-secret-change-me'}:client`,
  clientTokenTtl: process.env.CLIENT_TOKEN_TTL || '720h',
  dbPath: process.env.DB_PATH || './data/mikrotik-controller.db',
  logLevel: process.env.LOG_LEVEL || 'info',
  activeDevicesSyncSec: Math.max(1, parseInt(process.env.ACTIVE_DEVICES_SYNC_SEC || '5', 10) || 5),
  controllerLanIp,
  panelPublicUrl: panelPublicUrl || `http://${controllerLanIp || 'localhost'}:${port}`,
  adminUsername: process.env.ADMIN_USERNAME || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
  radiusAuthPort: Math.max(1, parseInt(process.env.RADIUS_AUTH_PORT || '1812', 10)),
  radiusAcctPort: Math.max(1, parseInt(process.env.RADIUS_ACCT_PORT || '1813', 10)),
  // RFC 5176 CoA / Disconnect port (MikroTik default 3799).
  radiusCoaPort: Math.max(1, parseInt(process.env.RADIUS_COA_PORT || '3799', 10)),
  // When an account is EXPIRED, still accept it ONCE for this many seconds so
  // the device can connect and reach the portal to buy time (the session then
  // ends). One-shot per expiry cycle — re-auth/refresh is rejected until a
  // top-up re-arms it. Set RADIUS_EXPIRED_GRACE_SEC=0 to reject outright.
  radiusExpiredGraceSec: Math.max(0, parseInt(process.env.RADIUS_EXPIRED_GRACE_SEC || '60', 10) || 0),
  // How long a session must stay missing from the router's active table before
  // the 5s sync auto-pauses (freezes) it. A single missed poll means a roam,
  // a re-auth or a partial active-table read, NOT a disconnect - pausing on
  // the first miss kicked customers who were still associated to the SSID.
  // Set AUTO_PAUSE_OFFLINE_GRACE_SEC=0 for the old immediate pause.
  autoPauseOfflineGraceSec: process.env.AUTO_PAUSE_OFFLINE_GRACE_SEC === '0'
    ? 0
    : Math.max(1, parseInt(process.env.AUTO_PAUSE_OFFLINE_GRACE_SEC || '90', 10) || 90),
  // Support responder. The key is read here and NOWHERE else is it persisted:
  // it is never written to the database, never returned by an API and never
  // placed in a prompt or a chat message. AI_SUPPORT_ENABLED=0 is the emergency
  // switch that silences the responder without touching the panel.
  geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
  geminiModel: (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim(),
  aiSupportEnabled: !/^(0|false|off|no)$/i.test(String(process.env.AI_SUPPORT_ENABLED || '1').trim()),
};
