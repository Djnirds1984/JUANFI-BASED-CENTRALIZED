// The overview tile: how many coin machines the shop can actually see right
// now. An AirCoins box answers with a heartbeat the panel already holds; a
// JuanFi box has to be probed, and a dead one must not hang the dashboard.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');

function loadPulse(stubs) {
  const file = path.join(root, 'src/services/vendoPulse.ts');
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const module = { exports: {} };
  const fakeRequire = (id) => {
    if (!Object.prototype.hasOwnProperty.call(stubs, id)) throw new Error('unexpected import ' + id);
    return stubs[id];
  };
  vm.runInNewContext(
    `(function (module, exports, require, setTimeout, Date, Promise) { ${compiled}\n })`
      + '(module, module.exports, require, setTimeout, Date, Promise);',
    { module, require: fakeRequire, setTimeout, Date, Promise },
  );
  return module.exports;
}

test('the tally counts heartbeats, probes the legacy boxes and then caches', async () => {
  const devices = [
    { id: 1, name: 'Reporting', firmwareType: 'aircoins' },
    { id: 2, name: 'Silent for ten minutes', firmwareType: 'aircoins' },
    { id: 3, name: 'Never reported', firmwareType: 'aircoins' },
    { id: 4, name: 'Legacy answering', firmwareType: 'juanfi', up: true },
    { id: 5, name: 'Legacy unplugged', firmwareType: 'juanfi', up: false },
  ];
  let reads = 0;

  const pulse = loadPulse({
    './deviceRegistry': {
      loadDevices: () => { reads += 1; return devices; },
      firmwareTypeOf: (device) => (device && device.firmwareType === 'aircoins' ? 'aircoins' : 'juanfi'),
    },
    './aircoins': {
      loadAllSettings: () => ({ 1: { pollSeconds: 30 }, 2: { pollSeconds: 30 }, 3: { pollSeconds: 30 } }),
      loadStatus: () => ({
        1: { lastSeen: new Date().toISOString() },
        2: { lastSeen: new Date(Date.now() - 10 * 60 * 1000).toISOString() },
      }),
      // Same window the panel uses: three poll intervals, never less than 180s.
      statusIsOnline: (status, pollSeconds) => {
        if (!status || !status.lastSeen) return false;
        const windowMs = Math.max(180, (Number(pollSeconds) || 30) * 3) * 1000;
        return Date.now() - Date.parse(status.lastSeen) <= windowMs;
      },
    },
    './nodemcu': {
      nodeMcuService: {
        getDashboard: async (device) => {
          if (!device.up) throw new Error('unreachable');
          return {};
        },
      },
    },
  });

  const first = await pulse.vendoPulse();
  assert.deepEqual(
    { total: first.total, online: first.online, offline: first.offline },
    { total: 5, online: 2, offline: 3 },
    'one AirCoins heartbeat and one answering JuanFi box are online',
  );

  const second = await pulse.vendoPulse();
  assert.equal(second, first, 'a second tick inside the window reuses the same reading');
  assert.equal(reads, 1, 'the fleet is read once per window, not once per dashboard tick');
});

test('the overview tile, the summary reply and the counter are wired together', () => {
  const page = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
  const api = fs.readFileSync(path.join(root, 'src/api/monitoring.ts'), 'utf8');
  const pulse = fs.readFileSync(path.join(root, 'src/services/vendoPulse.ts'), 'utf8');

  assert.ok(page.includes('Sub-vendos Online'), 'the dashboard has the tile');
  assert.ok(page.includes('data-stat="vendos"'), 'the big number is addressable');
  assert.ok(page.includes('data-stat="vendos-sub"'), 'the offline count is addressable');
  assert.ok(page.includes('summary.vendos'), 'the tile reads the reply');

  assert.match(api, /vendos: await vendoPulse\(\)/, 'the tally rides in the summary reply');
  assert.match(pulse, /statusIsOnline/, 'AirCoins machines are judged by their heartbeat');
  assert.match(pulse, /getDashboard/, 'a JuanFi machine is judged by answering');
  assert.match(pulse, /CACHE_MS/, 'and the reading is cached');
});