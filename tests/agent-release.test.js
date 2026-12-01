const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// One build, two readers: the Setup page hands out an installer and an agent asks
// whether it should update itself. Both have to be told the same name and version,
// and the version has to be the one the C# agent reports about itself.
const { AGENT_EXE, AGENT_SETUP, readRelease, compareVersions, isNewer } = require('../src/services/agentRelease');

const root = path.join(__dirname, '..');
const configSource = fs.readFileSync(path.join(root, 'cafe-client', 'src', 'Config.cs'), 'utf8');

test('the artifacts are the names build.ps1 writes', () => {
  assert.equal(AGENT_EXE, 'Aircoins_cafeclient.exe');
  assert.equal(AGENT_SETUP, 'Aircoins_cafeclient-Setup.exe');
  const build = fs.readFileSync(path.join(root, 'cafe-client', 'build.ps1'), 'utf8');
  assert.ok(build.includes(AGENT_EXE), 'build.ps1 writes the exe the panel serves');
  assert.ok(build.includes(AGENT_SETUP), 'and the setup it embeds it in');
  assert.ok(build.includes('version.txt'), 'plus the manifest the panel reads');
});

test('1.10.0 is newer than 1.9.9, which a string comparison gets backwards', () => {
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.9.9', '1.10.0'), -1);
  assert.equal(compareVersions('v1.1.0', '1.1'), 0);
  assert.equal(compareVersions('1.1.0', '1.1.0'), 0);
  assert.equal(compareVersions('', '0.0.0'), 0, 'a missing version is not an upgrade');
  assert.equal(compareVersions('2', '1.99.99'), 1);
  assert.equal(isNewer('1.1.0', '1.0.0'), true);
  assert.equal(isNewer('1.0.0', '1.1.0'), false);
  assert.equal(isNewer('1.1.0', '1.1.0'), false);
});

test('the panel offers the build it has, or says honestly that it has none', () => {
  const release = readRelease();
  if (!release) {
    // A checkout nobody built yet. The routes answer 404 with a build hint, so the
    // only thing to check here is that nothing was invented.
    assert.equal(release, null);
    return;
  }

  // build.ps1 takes the version out of the same constant the agent reports to the
  // panel, so the two cannot drift apart without this failing.
  const declared = configSource.match(/public const string Version = "([^"]+)"/);
  assert.ok(declared, 'the agent declares a version');
  assert.equal(release.version, declared[1], 'version.txt was written from the agent source');
  assert.equal(release.product, 'AirCoins Cafe Client');
  assert.ok(release.size > 0);
  assert.equal(release.size, fs.statSync(release.file).size, 'the size a download promises is the size on disk');
  assert.match(release.sha256, /^[a-f0-9]{64}$/);
  assert.equal(
    release.sha256,
    crypto.createHash('sha256').update(fs.readFileSync(release.file)).digest('hex'),
    'the hash an agent verifies is the hash of the bytes it downloads'
  );
  assert.equal(path.basename(release.file), AGENT_EXE);
  // The installer is optional - a technician can copy the exe by hand - but when it
  // is there the Setup page must be able to offer it.
  if (release.installer) assert.equal(path.basename(release.installer), AGENT_SETUP);
});
