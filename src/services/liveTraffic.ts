import { getDb } from '../database';

/**
 * Live aggregate throughput for the overview tiles.
 *
 * The panel already mirrors what every online device is pulling and pushing:
 * the 5s active-device sync stores the router's own `rx-rate`/`tx-rate` text on
 * each `active_devices` row. Summing those gives the shop's current total
 * speed without another router round trip, and without rescanning the
 * accounting table (which is what the old "Total Download / Total Upload"
 * tiles did on every 2s poll).
 */

/** RouterOS rate text ("1.2 Mbps", "345.6 kbps", "0 bps") to bits per second. */
export function rateToBps(text: any): number {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return 0;
  const match = raw.match(/([\d.]+)\s*([kmg]?)bps/i);
  if (!match) return 0;
  const value = parseFloat(match[1]);
  if (!Number.isFinite(value) || value <= 0) return 0;
  switch (match[2].toLowerCase()) {
    case 'g': return value * 1_000_000_000;
    case 'm': return value * 1_000_000;
    case 'k': return value * 1_000;
    default: return value;
  }
}

export interface LiveTrafficTotals {
  downBps: number;
  upBps: number;
  devices: number;
}

/**
 * A row counts only while the sync keeps touching it: a disconnected router
 * skips the sync entirely, so without the freshness window its last rates
 * would sit on the dashboard as if the traffic were still flowing.
 */
const FRESH_WINDOW = '-90 seconds';

export function liveTrafficTotals(): LiveTrafficTotals {
  const rows = getDb().prepare(
    `SELECT rx_rate, tx_rate FROM active_devices
      WHERE status = 'active' AND last_seen >= datetime('now', ?)`
  ).all(FRESH_WINDOW) as any[];

  let downBps = 0;
  let upBps = 0;
  // The router counts octets from its own side: bytes-in is what the client
  // SENT (upload) and bytes-out what it RECEIVED (download), which is why the
  // panel stores bytes-in in rx_rate and bytes-out in tx_rate. Measured on the
  // shop: bytes-out runs ~12x bytes-in, so the download figure is the tx side.
  for (const row of rows) {
    downBps += rateToBps(row.tx_rate);
    upBps += rateToBps(row.rx_rate);
  }

  return { downBps, upBps, devices: rows.length };
}
