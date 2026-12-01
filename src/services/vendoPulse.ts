import { loadDevices, firmwareTypeOf } from './deviceRegistry';
import { loadAllSettings, loadStatus, statusIsOnline } from './aircoins';
import { nodeMcuService, NodeMcuDevice } from './nodemcu';

/*
 * How many coin machines are alive right now, for the overview tile.
 *
 * An AirCoins board answers this by itself: its heartbeat is already on disk, so
 * the whole fleet costs two file reads. A JuanFi board has no heartbeat at all -
 * it only answers when the panel calls it - so those few are probed, briefly and
 * behind a cache, or one dead box would hold the dashboard for eight seconds.
 *
 * Nothing here writes: the settings and status files are read as they are, so
 * counting machines can never mint a device key behind the operator's back.
 */

export interface VendoPulse {
  total: number;
  online: number;
  offline: number;
  checkedAt: string;
}

const CACHE_MS = 15000;
const PROBE_MS = 1200;

let cache: { at: number; value: VendoPulse } | null = null;
let inflight: Promise<VendoPulse> | null = null;

function emptyPulse(): VendoPulse {
  return { total: 0, online: 0, offline: 0, checkedAt: new Date().toISOString() };
}

/** A JuanFi box is online when it answers its own dashboard request. */
function probe(device: NodeMcuDevice): Promise<boolean> {
  return Promise.race([
    nodeMcuService.getDashboard(device).then(() => true, () => false),
    new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), PROBE_MS); }),
  ]);
}

async function measure(): Promise<VendoPulse> {
  const devices = loadDevices();
  const statuses = loadStatus();
  const settings = loadAllSettings();

  const alive = await Promise.all(devices.map(async (device) => {
    const id = String(device.id);
    if (firmwareTypeOf(device) === 'aircoins') {
      const pollSeconds = settings[id] ? Number(settings[id].pollSeconds) || 30 : 30;
      return statusIsOnline(statuses[id] || null, pollSeconds);
    }
    return probe(device);
  }));

  const online = alive.filter(Boolean).length;
  return {
    total: devices.length,
    online,
    offline: devices.length - online,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * The fleet's tally, served from cache for a quarter of a minute. The overview
 * asks every two seconds, so without the cache a single unreachable JuanFi box
 * would turn the dashboard into a row of spinners.
 */
export async function vendoPulse(): Promise<VendoPulse> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  if (inflight) return inflight;

  inflight = measure().then(
    (value) => {
      cache = { at: Date.now(), value };
      inflight = null;
      return value;
    },
    () => {
      // A broken reading is not worth a red dashboard: the last tally stands.
      inflight = null;
      return cache ? cache.value : emptyPulse();
    },
  );
  return inflight;
}