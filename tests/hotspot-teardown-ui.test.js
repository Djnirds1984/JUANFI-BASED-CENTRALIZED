const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
const client = fs.readFileSync(path.join(root, 'public/js/api.js'), 'utf8');
const routes = fs.readFileSync(path.join(root, 'src/api/hotspot.ts'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');

/** One App method, so the delete flow cannot be asserted on another screen. */
function methodBody(name) {
  const marker = new RegExp(`\\n {2}(?:async )?${name}\\(`);
  const match = marker.exec(page);
  assert.ok(match, `${name} exists`);
  const next = page.indexOf('\n  },', match.index);
  assert.notEqual(next, -1, `${name} is a method of the App object`);
  return page.slice(match.index, next);
}

test('deleting a hotspot server offers the objects setup created', () => {
  const del = methodBody('deleteHotspotServer');
  assert.ok(del.includes('api.getHotspotTeardown('), 'the router is read before deleting');
  assert.ok(del.includes('teardown-check'), 'each group gets a checkbox');
  assert.ok(del.includes('g.removable'), 'a group that is still in use is not ticked');
  assert.ok(del.includes('disabled'), 'a blocked group cannot be ticked');
  assert.ok(del.includes('api.deleteHotspotServer(this.selectedRouterId, serverId, purge)'), 'the ticked groups are sent');
  assert.ok(del.includes('data-key'), 'group keys ride on the checkbox, not on value=""');
  // A router that cannot answer the preview still gets the plain delete.
  assert.ok(del.includes("confirm('Delete this hotspot server?')"), 'the delete still works without a plan');
});

test('the api client sends the purge list as a query, not a body', () => {
  assert.ok(client.includes('async getHotspotTeardown(routerId, serverId)'));
  assert.ok(client.includes('/server/${serverId}/teardown'));
  assert.ok(client.includes('?purge=${encodeURIComponent(purge.join(\',\'))}'), 'DELETE carries no body');
});

test('the route only accepts teardown keys it knows and reports what happened', () => {
  assert.ok(routes.includes("router.get('/router/:routerId/server/:serverId/teardown'"), 'the preview route exists');
  assert.ok(routes.includes('HOTSPOT_TEARDOWN_ORDER'), 'the allowed keys come from the service');
  assert.ok(routes.includes('String(req.query.purge'), 'the purge list is read from the query');
  assert.ok(routes.includes('data: result'), 'deleted/skipped/failed are returned to the page');
});

test('the teardown dialog is styled', () => {
  for (const rule of ['.teardown-row', '.teardown-row-blocked', '.teardown-items', '.teardown-warn']) {
    assert.ok(css.includes(rule), `${rule} is styled`);
  }
});
