const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');

/** The body of one App method, so a filter cannot be asserted on the wrong list. */
function methodBody(name) {
  const marker = new RegExp(`\\n {2}(?:async )?${name}\\(`);
  const match = marker.exec(page);
  assert.ok(match, `${name} exists`);
  const start = match.index;
  const next = page.indexOf('\n  },', start);
  assert.notEqual(next, -1, `${name} is a method of the App object`);
  return page.slice(start, next);
}

test('the AirCoins sub-vendo cards can be searched without losing the filter on the next poll', () => {
  // The input sits outside #aircoins-cards, which the 5-second poller replaces.
  const cards = methodBody('renderAirCoinsCards');
  assert.ok(cards.includes('id="aircoins-search"'), 'the grid has a search box');
  assert.ok(cards.includes('App.onAirCoinsSearch(this.value)'), 'typing repaints the grid');
  assert.ok(page.includes("_airCoinsSearch: ''"), 'the query is kept on App');

  // The poller repaints from the whole device list, so the filter has to be
  // re-applied inside the renderer - not once at the call site.
  const inner = methodBody('renderAirCoinsCardsInner');
  assert.ok(inner.includes('this._airCoinsSearch'), 'the renderer reads the stored query');
  assert.ok(inner.includes('devices.filter((d) => this.airCoinsMatches(d, query))'), 'rows are filtered');
  assert.ok(inner.includes('No sub-vendos match'), 'a search that matches nothing says so');
  // The tally counts the visible cards - and they are ranked by today's coins
  // before the count, so the same list feeds the badges and the grid.
  assert.ok(/const onlineCount = ranked\.filter/.test(inner), 'the tally counts the visible cards');

  // Name, IP and firmware are what a card prints, so those are what it matches.
  const matches = methodBody('airCoinsMatches');
  for (const field of ['device.name', 'device.ip', 'device.firmwareVersion']) {
    assert.ok(matches.includes(field), `the search compares ${field}`);
  }

  // The poller keeps calling the same renderer, which is what carries the query.
  assert.ok(page.includes('still.innerHTML = this.renderAirCoinsCardsInner(devices);'));
});

test('the AirCoins coin-sales table is searchable and survives a delete', () => {
  assert.ok(page.includes('id="aircoins-sales-search"'), 'the card has a search box');
  assert.ok(page.includes('<tbody id="aircoins-sales-rows">'), 'the rows are addressable');
  assert.ok(page.includes("App.searchList('_airCoinsSalesSearch','aircoins-sales-rows',this.value)"));
  assert.ok(page.includes("_airCoinsSalesSearch: ''"), 'the query is kept on App');

  // deleteAirCoinsSale() re-runs the whole report, so the search is put back
  // after the repaint or the table would silently show every sale again.
  const report = methodBody('loadSalesReport');
  assert.ok(report.includes("this.applyTableSearch('aircoins-sales-rows', this._airCoinsSalesSearch)"));
});

test('Hotspot Servers can be narrowed by name, interface, pool or profile', () => {
  const servers = methodBody('loadHotspotServers');
  assert.ok(servers.includes('id="hotspot-servers-search"'));
  assert.ok(servers.includes('<tbody id="hotspot-servers-rows">'));
  assert.ok(servers.includes("App.searchList('_hotspotServerSearch','hotspot-servers-rows',this.value)"));
  assert.ok(servers.includes("this.applyTableSearch('hotspot-servers-rows', this._hotspotServerSearch)"));

  // The Add / Setup buttons still exist beside the box.
  assert.ok(servers.includes('App.showHotspotSetupWizard()'));
  assert.ok(servers.includes('App.showCreateServerModal()'));
});

test('the VLAN table can be narrowed by name, VLAN ID or interface', () => {
  const vlans = methodBody('loadVlanList');
  assert.ok(vlans.includes('id="vlan-search"'));
  assert.ok(vlans.includes('<tbody id="vlan-rows">'));
  assert.ok(vlans.includes("App.searchList('_vlanSearch','vlan-rows',this.value)"));
  assert.ok(vlans.includes("this.applyTableSearch('vlan-rows', this._vlanSearch)"));
  assert.ok(vlans.includes('App.showCreateVlanModal()'), 'Add VLAN is still there');
});

test('one table filter serves all three tables and never claims an empty table', () => {
  const filter = methodBody('applyTableSearch');
  // Rows hide; nothing is re-fetched from the router or the panel.
  assert.ok(filter.includes("row.style.display = hit ? '' : 'none'"));
  // Its own notice row is skipped on the next pass, or the notice would count
  // as a match and every repaint would keep it.
  assert.ok(filter.includes("row.hasAttribute('data-search-empty')"));
  assert.ok(filter.includes("td.colSpan = cols"), 'the notice spans the table width');
  assert.ok(filter.includes('Nothing matches'));

  // The query is remembered by key so a tab switch or a poll cannot clear it.
  const searchList = methodBody('searchList');
  assert.ok(searchList.includes('this[key] = value || \'\''));
  assert.ok(searchList.includes('this.applyTableSearch(tbodyId, this[key])'));
});

test('the search boxes are styled and their value is attribute-safe', () => {
  assert.ok(css.includes('.list-search-input'), 'the box is sized for a toolbar');
  assert.ok(css.includes('.list-search-empty'), 'a no-match notice is centred');

  const attr = methodBody('escapeAttr');
  assert.ok(attr.includes('.replace(/"/g, \'&quot;\')'), 'a typed quote cannot end value="..."');
  assert.ok(attr.includes(".replace(/'/g, '&#39;')"));

  // Every box goes through it, so a stray quote cannot break its own header.
  // Four tables plus the reports queue on the chat page. Other value="..."
  // fields (voucher edit modals) are outside this contract.
  const boxes = page.match(/value="\$\{this\.escapeAttr\(this\._[a-zA-Z]+Search/g) || [];
  assert.equal(boxes.length, 5, 'all five search boxes escape their value');
  const raw = page.match(/value="\$\{this\.escapeHtml\(this\._[a-zA-Z]+Search/g) || [];
  assert.deepEqual(raw, [], 'no search box uses the quote-unsafe escaper');
});
