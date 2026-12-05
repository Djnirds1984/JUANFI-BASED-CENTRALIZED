'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const ROOT = path.join(__dirname, '..');
const appSource = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');

// The same stub the other client tests use: escapeHtml() needs a DOM node.
const App = vm.runInNewContext(`${appSource}\nApp;`, {
  document: {
    addEventListener() {},
    createElement() {
      return {
        set textContent(value) {
          this.innerHTML = String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        },
      };
    },
  },
}, { filename: 'app.js' });

const vendo = (id, name, coinsToday, salesToday, online = true) => ({
  id,
  name,
  ip: `10.0.201.${id}`,
  online,
  firmwareVersion: '1.5.0',
  summary: {
    coinsToday,
    salesToday,
    coinsTotal: coinsToday,
    sales: salesToday,
    minutesTotal: 0,
    minutesToday: 0,
    customersLive: 0,
    customersToday: 0,
    lastSale: null,
    slot: null,
  },
});

// The name button is the first thing on a card, so these offsets sort the grid
// the way a browser paints it. A name with no card fails loudly instead of
// silently sorting to the front.
const order = (html, names) => names
  .map((name) => {
    const at = html.indexOf(`>${name}</button>`);
    assert.notEqual(at, -1, `${name} is painted as a card`);
    return { name, at };
  })
  .sort((a, b) => a.at - b.at)
  .map((entry) => entry.name);

test("the card grid ranks by today's coins, highest first", () => {
  const devices = [
    vendo(1, 'Annex slot', 120, 4),
    vendo(2, 'Counter slot', 900, 30),
    vendo(3, 'Back room slot', 0, 0),
  ];
  const html = App.renderAirCoinsCardsInner(devices);

  assert.deepEqual(
    order(html, ['Annex slot', 'Counter slot', 'Back room slot']),
    ['Counter slot', 'Annex slot', 'Back room slot']
  );
  // The API's list is left alone; only the painted order changes.
  assert.deepEqual(devices.map((d) => d.name), ['Annex slot', 'Counter slot', 'Back room slot']);
});

test('a quiet grid keeps a fixed order: ties break on feeds, then on name', () => {
  const devices = [vendo(1, 'Zeta', 0, 0), vendo(2, 'Alpha', 0, 0), vendo(3, 'Beta', 0, 2)];
  assert.deepEqual(
    order(App.renderAirCoinsCardsInner(devices), ['Zeta', 'Alpha', 'Beta']),
    ['Beta', 'Alpha', 'Zeta']
  );
});

test('a new coin feed moves its machine up on the very next poll', () => {
  const names = ['Counter slot', 'Annex slot'];
  const before = [vendo(1, 'Counter slot', 900, 30), vendo(2, 'Annex slot', 120, 4)];
  assert.deepEqual(order(App.renderAirCoinsCardsInner(before), names), ['Counter slot', 'Annex slot']);

  // Same two machines after another sale on the Annex box: this is exactly the
  // list the 5-second poller repaints with.
  const after = [vendo(1, 'Counter slot', 900, 30), vendo(2, 'Annex slot', 1200, 5)];
  assert.deepEqual(order(App.renderAirCoinsCardsInner(after), names), ['Annex slot', 'Counter slot']);
});

test('a search narrows the grid without losing the ranking', () => {
  const devices = [vendo(1, 'Annex slot', 120, 4), vendo(2, 'Counter slot', 900, 30), vendo(3, 'Annex 2 slot', 600, 9)];
  App._airCoinsSearch = 'annex';
  try {
    const html = App.renderAirCoinsCardsInner(devices);
    assert.deepEqual(order(html, ['Annex slot', 'Annex 2 slot']), ['Annex 2 slot', 'Annex slot']);
    assert.ok(!html.includes('Counter slot'));
  } finally {
    App._airCoinsSearch = '';
  }
});

test('the ranking lives inside the repainted renderer, not at one call site', () => {
  // Every path - first paint, search repaint, 5s poll - goes through this
  // function, so ranking here is what makes the order live.
  const inner = appSource.slice(
    appSource.indexOf('renderAirCoinsCardsInner(devices) {'),
    appSource.indexOf('onAirCoinsSearch(value) {')
  );
  assert.match(inner, /const ranked = this\.airCoinsIncomeRank\(shown\);/);
  assert.match(inner, /return counts \+ ranked\.map\(\(d\) => \{/);
  assert.match(appSource, /still\.innerHTML = this\.renderAirCoinsCardsInner\(devices\);/);
  // The poll still runs on the same 5-second beat as the rest of the page.
  const poller = appSource.slice(
    appSource.indexOf('startAirCoinsCardsPoller() {'),
    appSource.indexOf('renderAirCoinsLive(payload) {')
  );
  assert.match(poller, /\}, 5000\);/);
  assert.match(appSource, /The grid ranks itself by today's coins/);
});
