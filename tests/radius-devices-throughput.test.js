'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

// The Devices tab polls every 2s, so anything it renders is paid for on every
// tick. Per-device throughput duplicates the device screen, so the list must
// not render it and the poll payload must not carry it.
const ROOT = path.join(__dirname, '..');
const source = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const app = source('public/js/app.js');
const service = source('src/services/radiusDevices.ts');
const styles = source('public/css/style.css');

// Slice out the pieces that matter so assertions cannot be satisfied by the
// Hotspot page or the device screen, which legitimately keep the rates.
function devicesTableSection() {
  const start = app.indexOf('radius-devices-table');
  assert.ok(start > 0, 'devices table must exist');
  return app.slice(start, start + 1200);
}

function rowsRenderSection() {
  // The method definition, not the tbody placeholder that calls it.
  const start = app.indexOf('renderRadiusDeviceRows(devices, opts = {})');
  assert.ok(start > 0, 'renderRadiusDeviceRows must exist');
  const end = app.indexOf('refreshRadiusRows(', start);
  assert.ok(end > start, 'renderRadiusDeviceRows must precede refreshRadiusRows');
  return app.slice(start, end);
}

function refreshSection() {
  const start = app.indexOf('refreshRadiusRows(');
  assert.ok(start > 0, 'refreshRadiusRows must exist');
  return app.slice(start, start + 4000);
}

test('the devices list header no longer has a Throughput column', () => {
  const table = devicesTableSection();
  assert.doesNotMatch(table, /<th>Throughput<\/th>/);

  const headers = [...table.matchAll(/<th>(.*?)<\/th>/g)].map((m) => m[1]);
  assert.deepEqual(headers, [
    'Device', 'IP Address', 'User', 'Status', 'Uptime', 'Time Left', 'Data Usage', 'Last Seen',
  ]);
});

test('the devices rows no longer render traffic cells', () => {
  // Scoped to the RADIUS rows: the Hotspot page keeps its own rate cells.
  const rows = rowsRenderSection();
  assert.doesNotMatch(rows, /traffic-cell/);
  assert.doesNotMatch(rows, /data-rate=/);
  assert.doesNotMatch(rows, /rx-rate/);
  assert.doesNotMatch(rows, /tx-rate/);

  // Nothing in the RADIUS list still emits the removed bar markup.
  assert.doesNotMatch(rows, /data-rate-bar=/);
});

test('the 2s poll does not patch per-device rates', () => {
  const refresh = refreshSection();
  assert.doesNotMatch(refresh, /rx-rate/);
  assert.doesNotMatch(refresh, /tx-rate/);
  assert.doesNotMatch(refresh, /rxRate/);
  assert.doesNotMatch(refresh, /txRate/);

  // Data usage still animates: setWidth must stay in use for the byte bars.
  assert.match(refresh, /setWidth\('\.data-bar-in'/);
  assert.match(refresh, /setWidth\('\.data-bar-out'/);
});

test('the list payload omits rates while the device screen keeps them', () => {
  const toDeviceRow = service.slice(
    service.indexOf('function toDeviceRow('),
    service.indexOf('function getRadiusDeviceDetail(')
  );
  assert.ok(toDeviceRow.length > 0, 'toDeviceRow must exist');
  assert.doesNotMatch(toDeviceRow, /'rx-rate'/);
  assert.doesNotMatch(toDeviceRow, /'tx-rate'/);

  // getRadiusDeviceDetail builds its own active row; the detail screen shows
  // Down/Up there, so those fields must not have been stripped as well.
  assert.match(service, /rxRate: rep\.rx_rate \|\| '0 bps'/);
  assert.match(service, /txRate: rep\.tx_rate \|\| '0 bps'/);
});

test('the removed column left no orphaned styles behind', () => {
  assert.doesNotMatch(styles, /\.traffic-cell/);
  assert.doesNotMatch(styles, /\.traffic-bar/);
  // The data usage column styles stay.
  assert.match(styles, /\.data-cell \{/);
});
