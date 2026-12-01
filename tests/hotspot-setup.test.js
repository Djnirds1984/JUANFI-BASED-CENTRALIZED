const { test } = require('node:test');
const assert = require('node:assert/strict');

// Never touch a real router: restApiCall is replaced with an in-process fake
// that mimics RouterOS 7 REST for the menus setupHotspot touches.
const { mikroTikService: mt } = require('../src/services/mikrotik');

function fakeRouter(options = {}) {
  const state = {
    addresses: options.addresses || [],
    pools: [],
    dhcp: [],
    leases: [],
    networks: [],
    hotspotProfiles: [],
    hotspotServers: [],
    userProfiles: [],
    users: [],
    vlans: options.vlans || [],
    calls: [],
  };
  let nextId = 1;
  const id = () => `*${nextId++}`;
  const fail = (message) => { throw new Error(`REST API error: 400 Bad Request - ${message}`); };

  mt.routerConfigs.set(1, { id: 1, name: 'r1', host: '192.0.2.1', port: 80, username: 'u', password: 'p', useRestApi: true });
  mt.restApiCall = async (config, method, path, body) => {
    state.calls.push(`${method} ${path}`);
    if (method === 'POST' && path === '/ip/address/add') {
      const clash = state.addresses.find((a) => a.interface === body.interface && a.address.split('/')[0] === String(body.address).split('/')[0]);
      if (clash) fail('already have such address');
      const row = { '.id': id(), ...body };
      state.addresses.push(row);
      return row;
    }
    if (method === 'GET' && path === '/ip/address') return state.addresses;
    if (method === 'PATCH' && path.startsWith('/ip/address/')) {
      const row = state.addresses.find((a) => a['.id'] === path.split('/').pop());
      Object.assign(row, body);
      return row;
    }
    if (method === 'POST' && path === '/ip/pool/add') {
      if (options.poolRejected) fail('unknown parameter ranges');
      const row = { '.id': id(), ...body };
      state.pools.push(row);
      return row;
    }
    if (method === 'GET' && path === '/ip/pool') return state.pools;
    if (method === 'POST' && path === '/ip/dhcp-server/add') {
      const row = { '.id': id(), name: body.name, interface: body.interface, 'lease-time': body['lease-time'] };
      // Some RouterOS builds silently drop address-pool on REST add - this is
      // the reported "Address Pool: unknown" state.
      if (!options.dhcpAddDropsPool) row['address-pool'] = body['address-pool'];
      state.dhcp.push(row);
      return row;
    }
    if (method === 'GET' && path === '/ip/dhcp-server') return state.dhcp;
    if (method === 'GET' && path === '/ip/dhcp-server/lease') return state.leases;
    if (method === 'GET' && path === '/ip/dhcp-server/network') return state.networks;
    if (method === 'GET' && path === '/ip/hotspot/user') return state.users;
    if (method === 'GET' && path === '/interface/vlan') return state.vlans;
    if (method === 'DELETE') {
      // Same menu order RouterOS resolves: the longest, most specific path wins.
      const menus = [
        ['/ip/hotspot/user/profile/', state.userProfiles],
        ['/ip/hotspot/user/', state.users],
        ['/ip/hotspot/profile/', state.hotspotProfiles],
        ['/ip/hotspot/', state.hotspotServers],
        ['/ip/dhcp-server/lease/', state.leases],
        ['/ip/dhcp-server/network/', state.networks],
        ['/ip/dhcp-server/', state.dhcp],
        ['/ip/pool/', state.pools],
        ['/ip/address/', state.addresses],
        ['/interface/vlan/', state.vlans],
      ];
      const menu = menus.find(([prefix]) => path.startsWith(prefix));
      if (menu) {
        const target = path.slice(menu[0].length);
        const index = menu[1].findIndex((row) => row['.id'] === target);
        if (index === -1) fail('no such item');
        menu[1].splice(index, 1);
        return null;
      }
    }
    if (method === 'PATCH' && path.startsWith('/ip/dhcp-server/')) {
      const row = state.dhcp.find((s) => s['.id'] === path.split('/').pop());
      // Older REST builds only accept `pool`, not `address-pool`.
      if (options.dhcpPatchRejectsAddressPool && body['address-pool'] !== undefined) fail('unknown parameter address-pool');
      if (body.pool !== undefined) row['address-pool'] = body.pool;
      if (body['address-pool'] !== undefined && !options.dhcpPatchRejectsAddressPool) row['address-pool'] = body['address-pool'];
      return row;
    }
    if (method === 'POST' && path === '/ip/dhcp-server/network/add') {
      const row = { '.id': id(), ...body };
      state.networks.push(row);
      return row;
    }
    if (method === 'GET' && path === '/ip/hotspot/profile') return state.hotspotProfiles;
    if (method === 'POST' && path === '/ip/hotspot/profile/add') {
      const row = { '.id': id(), ...body };
      state.hotspotProfiles.push(row);
      return row;
    }
    if (method === 'GET' && path === '/ip/hotspot') return state.hotspotServers;
    if (method === 'POST' && path === '/ip/hotspot/add') {
      // This build's write side only accepts one of the two pool names.
      if (options.hotspotRejectsAddressPool && body['address-pool'] !== undefined) fail('unknown parameter address-pool');
      if (options.hotspotRejectsPoolParam && body.pool !== undefined) fail('unknown parameter pool');
      const row = { '.id': id(), name: body.name, interface: body.interface };
      if (!options.hotspotAddDropsProfile) {
        row.profile = body.profile;
        const poolValue = body['address-pool'] !== undefined ? body['address-pool'] : body.pool;
        if (poolValue !== undefined) row.pool = poolValue;
        row.disabled = body.disabled === false ? 'false' : 'true';
      } else {
        // The reported bug: server created disabled, profile and pool not applied.
        row.disabled = 'true';
      }
      state.hotspotServers.push(row);
      return row;
    }
    if (method === 'PATCH' && path.startsWith('/ip/hotspot/')) {
      const row = state.hotspotServers.find((s) => s['.id'] === path.split('/').pop());
      if (!row) fail('no such item');
      if (options.hotspotRejectsAddressPool && body['address-pool'] !== undefined) fail('unknown parameter address-pool');
      if (options.hotspotRejectsPoolParam && body.pool !== undefined) fail('unknown parameter pool');
      if (body.profile !== undefined) row.profile = body.profile;
      if (body.disabled !== undefined) row.disabled = body.disabled === false ? 'false' : 'true';
      if (body.pool !== undefined) row.pool = body.pool;
      if (body['address-pool'] !== undefined) row.pool = body['address-pool'];
      return row;
    }
    if (method === 'GET' && path === '/ip/hotspot/user/profile') return state.userProfiles;
    if (method === 'POST' && path === '/ip/hotspot/user/profile/add') {
      const row = { '.id': id(), ...body };
      state.userProfiles.push(row);
      return row;
    }
    if (method === 'POST' && path === '/ip/hotspot/user/add') {
      const row = { '.id': id(), ...body };
      state.users.push(row);
      return row;
    }
    throw new Error(`fake router: unhandled ${method} ${path}`);
  };
  return state;
}

const baseConfig = {
  interface: 'bridge-lan',
  address: '10.0.100.1',
  poolStart: '10.0.100.10',
  poolEnd: '10.0.100.254',
  dnsServers: '8.8.8.8,8.8.4.4',
  dnsName: 'hotspot.local',
  adminUsername: 'admin',
  adminPassword: 'secret1',
};

test('bare address gets a /24 instead of RouterOS defaulting to /32', async () => {
  const state = fakeRouter();
  const result = await mt.setupHotspot(1, { ...baseConfig });

  assert.equal(state.addresses.length, 1);
  assert.equal(state.addresses[0].address, '10.0.100.1/24');
  assert.equal(result.address, 'bridge-lan 10.0.100.1/24');
  // DHCP network must be the NETWORK address of that /24, gateway .1
  assert.equal(state.networks[0].address, '10.0.100.0/24');
  assert.equal(state.networks[0].gateway, '10.0.100.1');
  // Server is created on hsprof1, ENABLED, with its own address pool.
  assert.equal(state.hotspotProfiles[0].name, 'hsprof1');
  assert.equal(state.hotspotServers[0].profile, 'hsprof1');
  assert.equal(state.hotspotServers[0].disabled, 'false');
  assert.equal(state.hotspotServers[0].pool, 'hs-pool-bridge-lan');
  assert.match(result.server, /profile hsprof1, pool hs-pool-bridge-lan, enabled/);
});

test('a leftover bare /32 address is repaired in place', async () => {
  const state = fakeRouter({ addresses: [{ '.id': '*old', address: '10.0.100.1/32', interface: 'bridge-lan', comment: 'Hotspot' }] });
  const result = await mt.setupHotspot(1, { ...baseConfig });

  assert.equal(state.addresses.length, 1, 'must not add a duplicate entry');
  assert.equal(state.addresses[0].address, '10.0.100.1/24');
  assert.equal(result.addressRepaired, '10.0.100.1/32 -> 10.0.100.1/24');
});

test('DHCP server created without a pool link is healed to the setup pool', async () => {
  const state = fakeRouter({ dhcpAddDropsPool: true, dhcpPatchRejectsAddressPool: true });
  const result = await mt.setupHotspot(1, { ...baseConfig });

  assert.equal(state.pools.length, 1);
  assert.equal(state.pools[0].name, 'hs-pool-bridge-lan');
  assert.equal(state.dhcp.length, 1);
  assert.equal(state.dhcp[0]['address-pool'], 'hs-pool-bridge-lan', 'the "unknown" pool must be re-linked');
  assert.ok(result.dhcpRepaired, 'repair should be reported');
  assert.ok(state.calls.some((c) => c.startsWith('PATCH /ip/dhcp-server/')), 'heal must PATCH the server');
});

test('an existing hsprof1 is chosen over the first profile (default)', async () => {
  const state = fakeRouter();
  state.hotspotProfiles.push(
    { '.id': '*p1', name: 'default' },
    { '.id': '*p2', name: 'hsprof1', 'dns-name': 'hotspot.local' }
  );
  const result = await mt.setupHotspot(1, { ...baseConfig });

  assert.equal(state.hotspotServers[0].profile, 'hsprof1');
  assert.equal(result.profile, 'hsprof1 (existing)');
  assert.ok(!state.calls.includes('POST /ip/hotspot/profile/add'), 'existing profile must be reused');
});

test('server created disabled without a profile or pool is healed to hsprof1 + pool + enabled', async () => {
  const state = fakeRouter({ hotspotAddDropsProfile: true });
  const result = await mt.setupHotspot(1, { ...baseConfig });

  assert.equal(state.hotspotServers.length, 1);
  assert.equal(state.hotspotServers[0].profile, 'hsprof1');
  assert.equal(state.hotspotServers[0].pool, 'hs-pool-bridge-lan');
  assert.equal(state.hotspotServers[0].disabled, 'false');
  assert.ok(result.serverRepaired, 'repair should be reported');
  assert.ok(state.calls.some((c) => c.startsWith('PATCH /ip/hotspot/')), 'heal must PATCH the server');
});

test('a build that rejects "address-pool" on add is retried and the pool is healed via "pool"', async () => {
  const state = fakeRouter({ hotspotRejectsAddressPool: true });
  const result = await mt.setupHotspot(1, { ...baseConfig });

  // The add must have been retried without the rejected parameter, and the
  // heal pass must have linked the pool through the accepted name.
  assert.equal(state.calls.filter((c) => c === 'POST /ip/hotspot/add').length, 2);
  assert.equal(state.hotspotServers.length, 1);
  assert.equal(state.hotspotServers[0].pool, 'hs-pool-bridge-lan');
  assert.equal(state.hotspotServers[0].disabled, 'false');
  assert.ok(result.serverRepaired, 'pool link should be reported as repaired');
});

test('missing pool fails loudly instead of leaving a DHCP server on "unknown"', async () => {
  fakeRouter({ poolRejected: true });
  await assert.rejects(
    () => mt.setupHotspot(1, { ...baseConfig }),
    /Address pool 'hs-pool-bridge-lan' is missing/
  );
});

test('invalid hotspot addresses are rejected before any router write', async () => {
  for (const address of ['not-an-ip', '10.0.100.999', '10.0.100.1/31', '10.0.100.1/2']) {
    const state = fakeRouter();
    await assert.rejects(() => mt.setupHotspot(1, { ...baseConfig, address }), /Invalid/);
    assert.equal(state.calls.length, 0, `${address} must not reach the router`);
  }
});

const byKey = (plan) => Object.fromEntries(plan.groups.map((g) => [g.key, g]));

test('the teardown plan lists everything the setup created for the interface', async () => {
  const state = fakeRouter();
  await mt.setupHotspot(1, baseConfig);

  const plan = await mt.getHotspotTeardown(1, state.hotspotServers[0]['.id']);
  const groups = byKey(plan);

  assert.equal(plan.server.interface, 'bridge-lan');
  assert.equal(plan.server.pool, 'hs-pool-bridge-lan');
  assert.deepEqual(groups.pool.items.map((i) => i.label), ['hs-pool-bridge-lan 10.0.100.10-10.0.100.254']);
  assert.deepEqual(groups.dhcpServer.items.map((i) => i.label), ['dhcp-bridge-lan on bridge-lan']);
  assert.deepEqual(groups.dhcpNetwork.items.map((i) => i.label), ['10.0.100.0/24 gateway 10.0.100.1']);
  assert.deepEqual(groups.address.items.map((i) => i.label), ['10.0.100.1/24 on bridge-lan (Hotspot)']);
  assert.deepEqual(groups.profile.items.map((i) => i.label), ['hsprof1 (dns hotspot.local)']);
  assert.deepEqual(groups.userProfile.items.map((i) => i.label), ['hsuser-bridge-lan (rate 1M/1M)']);
  assert.deepEqual(groups.users.items.map((i) => i.label), ['admin - Hotspot Admin']);
  // Nothing to remove where nothing exists.
  assert.equal(groups.vlan.items.length, 0);
  assert.equal(groups.dhcpLeases.items.length, 0);
  assert.ok(plan.groups.every((g) => g.items.length === 0 || g.removable), 'nothing is blocked on a single server');
});

test('deleting with a purge removes the pool, DHCP pieces, profiles, user and address', async () => {
  const state = fakeRouter();
  await mt.setupHotspot(1, baseConfig);
  const serverId = state.hotspotServers[0]['.id'];

  const result = await mt.deleteHotspotServer(1, serverId, [
    'users', 'userProfile', 'profile', 'dhcpServer', 'dhcpNetwork', 'pool', 'address',
  ]);

  assert.equal(state.hotspotServers.length, 0);
  assert.equal(state.users.length, 0);
  assert.equal(state.userProfiles.length, 0);
  assert.equal(state.hotspotProfiles.length, 0);
  assert.equal(state.dhcp.length, 0);
  assert.equal(state.networks.length, 0);
  assert.equal(state.pools.length, 0);
  assert.equal(state.addresses.length, 0);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.deleted[0], 'hotspot server hotspot-bridge-lan');
  assert.ok(result.deleted.includes('Address pool: hs-pool-bridge-lan 10.0.100.10-10.0.100.254'));
});

test('deleting without a purge leaves every setup object on the router', async () => {
  const state = fakeRouter();
  await mt.setupHotspot(1, baseConfig);

  const result = await mt.deleteHotspotServer(1, state.hotspotServers[0]['.id']);

  assert.equal(state.hotspotServers.length, 0);
  assert.equal(state.users.length, 1);
  assert.equal(state.userProfiles.length, 1);
  assert.equal(state.hotspotProfiles.length, 1);
  assert.equal(state.dhcp.length, 1);
  assert.equal(state.networks.length, 1);
  assert.equal(state.pools.length, 1);
  assert.equal(state.addresses.length, 1);
  assert.deepEqual(result.deleted, ['hotspot server hotspot-bridge-lan']);
});

test('a profile and pool still used by another server are kept', async () => {
  const state = fakeRouter();
  await mt.setupHotspot(1, baseConfig);
  const serverId = state.hotspotServers[0]['.id'];
  state.hotspotServers.push({
    '.id': '*other', name: 'hotspot-vlan20', interface: 'vlan20', profile: 'hsprof1', pool: 'hs-pool-bridge-lan',
  });

  const groups = byKey(await mt.getHotspotTeardown(1, serverId));
  assert.equal(groups.profile.removable, false);
  assert.match(groups.profile.blockedReason, /hotspot server hotspot-vlan20/);
  assert.equal(groups.pool.removable, false);
  assert.match(groups.pool.blockedReason, /pool still used by hotspot server hotspot-vlan20/);

  const result = await mt.deleteHotspotServer(1, serverId, ['profile', 'pool']);
  assert.equal(state.hotspotProfiles.length, 1);
  assert.equal(state.pools.length, 1);
  assert.equal(result.skipped.length, 2);
  assert.equal(result.failed.length, 0);
});

test('another server on the same interface keeps the address, DHCP server and pool', async () => {
  const state = fakeRouter();
  await mt.setupHotspot(1, baseConfig);
  const serverId = state.hotspotServers[0]['.id'];
  state.hotspotServers.push({ '.id': '*second', name: 'hotspot-bridge-lan-2', interface: 'bridge-lan', profile: 'hsprof1' });

  const groups = byKey(await mt.getHotspotTeardown(1, serverId));
  assert.equal(groups.address.removable, false);
  assert.match(groups.address.blockedReason, /still used by hotspot-bridge-lan-2/);
  assert.equal(groups.dhcpServer.removable, false);
  assert.equal(groups.dhcpNetwork.removable, false);
});

test('a management address sharing the interface is never offered', async () => {
  const state = fakeRouter({ addresses: [{ '.id': '*mgmt', address: '10.0.0.251/24', interface: 'bridge-lan' }] });
  await mt.setupHotspot(1, baseConfig);

  const groups = byKey(await mt.getHotspotTeardown(1, state.hotspotServers[0]['.id']));
  assert.deepEqual(groups.address.items.map((i) => i.label), ['10.0.100.1/24 on bridge-lan (Hotspot)']);
  assert.deepEqual(groups.dhcpNetwork.items.map((i) => i.label), ['10.0.100.0/24 gateway 10.0.100.1']);

  await mt.deleteHotspotServer(1, state.hotspotServers[0]['.id'], ['address']);
  assert.equal(state.addresses.length, 1);
  assert.equal(state.addresses[0]['.id'], '*mgmt', 'the management address must survive');
});

test('a hotspot running on a VLAN offers the VLAN interface itself', async () => {
  const state = fakeRouter({ vlans: [{ '.id': '*v1', name: 'vlan20-hotspot', 'vlan-id': '20' }] });
  await mt.setupHotspot(1, {
    ...baseConfig,
    interface: 'vlan20-hotspot',
    address: '10.0.200.1',
    poolStart: '10.0.200.10',
    poolEnd: '10.0.200.254',
  });
  const serverId = state.hotspotServers[0]['.id'];

  const groups = byKey(await mt.getHotspotTeardown(1, serverId));
  assert.equal(groups.vlan.removable, true);
  assert.deepEqual(groups.vlan.items.map((i) => i.label), ['vlan20-hotspot (vlan 20)']);
  assert.deepEqual(groups.dhcpNetwork.items.map((i) => i.label), ['10.0.200.0/24 gateway 10.0.200.1']);
  // The VLAN is only dropped when it was asked for.
  assert.equal(groups.pool.items.length, 1);

  const result = await mt.deleteHotspotServer(1, serverId, [
    'users', 'userProfile', 'dhcpServer', 'dhcpNetwork', 'pool', 'address', 'vlan',
  ]);
  assert.equal(state.vlans.length, 0);
  assert.equal(state.pools.length, 0);
  assert.deepEqual(result.failed, []);
});
