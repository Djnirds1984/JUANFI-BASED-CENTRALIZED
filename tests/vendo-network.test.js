// Which sub-vendo a phone may pay. The portal hides the others, but the panel
// is the only route an AirCoins box has, so the refusal has to live here too.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const filename = path.join(root, 'src/services/vendoAutoSelect.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const { autoSelectVendo, namesNetwork, vendoServesClient, ipInSubnet } = vm.runInNewContext(
  `(function (exports) { ${compiled}\n return exports; })({})`,
);

// Two shops on one router: VLAN 10 feeds vendo 1, VLAN 20 feeds vendo 2. The
// third machine publishes its network explicitly because it sits on a
// management VLAN rather than the one the phones use.
const vendos = [
  { value: 'aircoins:1', name: 'Counter slot', ip: '10.0.10.5', routerId: 1, subnets: [] },
  { value: 'aircoins:2', name: 'Back room slot', ip: '10.0.20.5', routerId: 1, subnets: [] },
  { value: 'aircoins:3', name: 'Annex slot', ip: '10.0.99.5', routerId: 1, subnets: ['10.0.30.0/24'] },
  { value: '10.0.40.5', name: 'Legacy JuanFi', ip: '10.0.40.5', routerId: 1, subnets: [] },
];

test('a lease inside a machine\'s own /24 names that machine', () => {
  const choice = autoSelectVendo('10.0.20.77', 1, vendos);
  assert.equal(choice.value, 'aircoins:2');
  assert.equal(choice.reason, 'subnet');
  assert.ok(namesNetwork(choice));
});

test('a declared VLAN subnet beats the machine\'s own /24', () => {
  const choice = autoSelectVendo('10.0.30.77', 1, vendos);
  assert.equal(choice.value, 'aircoins:3');
  assert.equal(choice.reason, 'subnet');
  assert.ok(ipInSubnet('10.0.30.200', '10.0.30.0/24'));
  assert.ok(!ipInSubnet('10.0.31.200', '10.0.30.0/24'));
});

test('only an address or a subnet may lock a portal', () => {
  assert.equal(namesNetwork({ value: 'aircoins:1', name: 'Counter slot', reason: 'address' }), true);
  assert.equal(namesNetwork({ value: 'aircoins:1', name: 'Counter slot', reason: 'subnet' }), true);
  assert.equal(namesNetwork({ value: 'aircoins:1', name: 'Counter slot', reason: 'router' }), false);
  assert.equal(namesNetwork({ value: 'aircoins:1', name: 'Counter slot', reason: 'only' }), false);
  assert.equal(namesNetwork(null), false);
});

test('the machine on the phone\'s own network accepts the coins', () => {
  assert.equal(vendoServesClient('10.0.20.77', 1, vendos, 'aircoins:2', '10.0.20.5'), true);
  assert.equal(vendoServesClient('10.0.30.77', 1, vendos, 'aircoins:3', '10.0.99.5'), true,
    'the declared VLAN is enough, the machine sits on another segment');
  assert.equal(vendoServesClient('10.0.40.77', 1, vendos, '10.0.40.5', '10.0.40.5'), true,
    'a legacy JuanFi entry is matched by its address');
});

test('a phone on another VLAN is refused every machine but its own', () => {
  assert.equal(vendoServesClient('10.0.20.77', 1, vendos, 'aircoins:1', '10.0.10.5'), false);
  assert.equal(vendoServesClient('10.0.10.77', 1, vendos, 'aircoins:2', '10.0.20.5'), false);
  assert.equal(vendoServesClient('10.0.30.77', 1, vendos, 'aircoins:1', '10.0.10.5'), false);
});

test('an address already known wins over a neighbouring /24', () => {
  // The vendo's own portal page asks for itself.
  const choice = autoSelectVendo('10.0.10.5', 1, vendos);
  assert.equal(choice.reason, 'address');
  assert.equal(vendoServesClient('10.0.10.5', 1, vendos, 'aircoins:1', '10.0.10.5'), true);
});

test('undecided networks keep the old behaviour instead of guessing', () => {
  // A lease no machine claims, on a router with more than one machine: the
  // panel says nothing rather than refusing a paying customer.
  assert.equal(autoSelectVendo('192.168.50.9', 1, vendos), null);
  assert.equal(vendoServesClient('192.168.50.9', 1, vendos, 'aircoins:1', '10.0.10.5'), true);

  // No address at all (an old bookmark without the hotspot redirect).
  assert.equal(vendoServesClient('', 1, vendos, 'aircoins:1', '10.0.10.5'), true);

  // A single machine is a fallback, not a network: it still says yes. Which
  // fallback fired is incidental - router before only - but neither may lock.
  const single = [vendos[0]];
  assert.equal(autoSelectVendo('192.168.50.9', 1, single).reason, 'router');
  assert.equal(autoSelectVendo('192.168.50.9', 2, single).reason, 'only');
  assert.equal(namesNetwork(autoSelectVendo('192.168.50.9', 2, single)), false);
  assert.equal(vendoServesClient('192.168.50.9', 1, single, 'aircoins:1', '10.0.10.5'), true);
});

test('the machine\'s registered address also identifies it', () => {
  // A legacy config entry can name the same box by address while the registry
  // names it by id; the two must not be treated as different machines.
  assert.equal(vendoServesClient('10.0.10.77', 1, vendos, 'whatever', '10.0.10.5'), true);
});

test('two slots sharing one flat LAN lock neither of them', () => {
  // Small shops often wire every vendo to the same switch and SSID. The segment
  // then names no single machine, so the portal keeps its list and the panel
  // accepts either slot instead of stranding the one it did not pick.
  const flat = [
    { value: 'aircoins:7', name: 'Left slot', ip: '10.0.0.5', routerId: 1, subnets: [] },
    { value: 'aircoins:8', name: 'Right slot', ip: '10.0.0.6', routerId: 1, subnets: [] },
  ];
  assert.equal(autoSelectVendo('10.0.0.77', 1, flat), null);
  assert.equal(vendoServesClient('10.0.0.77', 1, flat, 'aircoins:7', '10.0.0.5'), true);
  assert.equal(vendoServesClient('10.0.0.77', 1, flat, 'aircoins:8', '10.0.0.6'), true);

  // The same is true when both declare that subnet by hand.
  const declared = flat.map((vendo) => ({ ...vendo, subnets: ['10.0.0.0/24'] }));
  assert.equal(namesNetwork(autoSelectVendo('10.0.0.77', 1, declared)), false);
});

// ------------------------------------------------------------- the roster
// vendoRoster reads the board registry and the hotspot's config.js, so both are
// stubbed here: what is under test is which entries survive into the portal list.
const rosterSource = ts.transpileModule(
  fs.readFileSync(path.join(root, 'src/services/vendoRoster.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

const board = { devices: [], config: '' };
const roster = vm.runInNewContext(
  `(function (exports, require) { ${rosterSource}\n return exports; })({}, __require)`,
  {
    // hotspotConfigPath() joins __dirname; the vm has none of its own.
    __dirname: root,
    __require: (name) => {
      if (name === './deviceRegistry') {
        return { loadDevices: () => board.devices, firmwareTypeOf: (d) => d.firmwareType || 'aircoins' };
      }
      if (name === './vendoAutoSelect') return { ipInSubnet, vendoServesClient };
      if (name === 'fs') return { readFileSync: () => board.config, default: { readFileSync: () => board.config } };
      if (name === 'path') return { join: () => 'config.js', default: { join: () => 'config.js' } };
      throw new Error('unexpected require: ' + name);
    },
  },
);

test('a legacy address on a network a registered box claims is dropped', () => {
  // The shop that reported this: the board moved from the DHCP lease 10.0.200.239
  // to 10.0.200.208, the hotspot config was never edited, and the two entries
  // claiming one /24 left the portal on the dead one - "this sub-vendo is offline"
  // while the box in front of the customer was reporting every few seconds.
  const melanie = { id: 5, name: 'QRtek_Melanie', ip: '10.0.200.208', routerId: 1, firmwareType: 'aircoins' };
  board.devices = [melanie];
  board.config = 'var multiVendoAddresses = ['
    + '{ vendoName: "VENDO2001", vendoIp: "10.0.200.239", chargingEnable: false, eloadEnable: false },'
    + '{ vendoName: "Annex", vendoIp: "10.0.77.5", chargingEnable: false, eloadEnable: false }'
    + '];';

  // Array.from, not .map: the array comes from another realm and deepStrictEqual
  // compares prototypes.
  assert.deepEqual(Array.from(roster.vendoCandidates(), (vendo) => vendo.value), ['aircoins:5', '10.0.77.5'],
    'the stale alias goes, a legacy box on another network stays');

  // With the tie gone the phone's own lease names the box it is standing at.
  const choice = autoSelectVendo('10.0.200.50', 1, roster.vendoCandidates());
  assert.equal(choice && choice.value, 'aircoins:5');
  assert.equal(namesNetwork(choice), true);

  assert.equal(roster.registryClaims([melanie], '10.0.200.239'), true, 'the whole /24 is claimed');
  assert.equal(roster.registryClaims([melanie], '10.0.201.239'), false, 'a neighbouring /24 is not');
  assert.equal(
    roster.registryClaims([{ ip: '10.0.99.5', hotspotSubnets: ['10.0.30.0/24'] }], '10.0.30.7'),
    true,
    'a declared subnet is honoured',
  );
});

// ------------------------------------------------------- the view of the shop
//
// A dropdown could only ever show one machine's takings, so every other box went
// unmonitored while it did. The page is cards now, and each card has to carry the
// two numbers that matter at a glance: today's sales and who is online right now.

test('every vendo gets a card with its own takings, not a shared dropdown', () => {
  const page = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
  const client = fs.readFileSync(path.join(root, 'public/js/api.js'), 'utf8');
  const api = fs.readFileSync(path.join(root, 'src/api/nodemcu.ts'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');

  // The selector is gone: nothing may scroll one machine into view any more.
  assert.ok(!page.includes('aircoins-device-select'), 'the device dropdown is gone');

  // One card per machine, opened by name, with the settings screen unchanged
  // behind it.
  assert.ok(page.includes("class=\"aircoins-cards\""), 'the cards are a grid');
  assert.match(page, /class="aircoins-card-name" onclick="App\.openAirCoinsDevice\(\$\{d\.id\}\)"/);
  assert.ok(page.includes('App.closeAirCoinsDevice()'), 'a card has a way back to the others');

  // The landing info the shop asked for: sales today and live customers.
  assert.ok(page.includes("this.renderAirCoinsStat('Sales today'"));
  assert.ok(page.includes("this.renderAirCoinsStat('Online now'"));
  assert.ok(page.includes('live.coinsToday') && page.includes('live.customersLive'));

  // The whole shop's tally, drawn inside the grid so the same 5-second swap
  // that refreshes the cards refreshes it too. It counts the cards on screen,
  // so a search narrows both the grid and the numbers under it - and the
  // cards it counts are the ones ranked by today's coins.
  assert.match(page, /\$\{onlineCount\} online/);
  assert.match(page, /ranked\.length - onlineCount\} offline/);
  assert.ok(css.includes('.aircoins-counts'), 'the tally spans the grid');

  // The numbers move on their own, or the cards would be stale the moment the
  // page finished painting.
  assert.ok(page.includes('startAirCoinsCardsPoller()'));
  // Those pollers only run while the sub-tab reads "config", and on this side
  // there is no tab switch to put it back - so arriving from the JuanFi devices
  // tab must not leave it reading "devices".
  assert.match(page, /this\._subvendoType === 'aircoins'\) \{\s*this\._subvendoTab = 'config';/);

  // The cards cost one call, and the route behind it has to exist: asking
  // /devices/:id/aircoins once per card would be one query per machine on a
  // page a shop leaves open all day.
  assert.match(client, /async nodemcuAirCoinsOverview\(\)[\s\S]{0,120}\/nodemcu\/aircoins\/overview/);
  assert.match(api, /router\.get\('\/aircoins\/overview'/);
  assert.match(api, /summary: vendoLiveSummary\(device\.id\)/);
  assert.ok(api.includes("firmwareTypeOf(device) === 'aircoins'"), 'only coin machines get a card');
});