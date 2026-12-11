import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate, lockedElectronVersion } from './check-electron.mjs';

const releases = [
  { version: '47.0.0-nightly.20261207', chrome: '158.0.1.0' },
  { version: '46.0.0-beta.1', chrome: '157.0.1.0' },
  { version: '45.6.2', date: '2026-12-08', chrome: '156.0.8078.140' },
  { version: '45.6.1', date: '2026-12-03', chrome: '156.0.8078.129' },
  { version: '45.6.0', date: '2026-12-02', chrome: '156.0.8078.114' },
  { version: '44.12.2', chrome: '154.0.1.0' },
  { version: '43.9.2', chrome: '152.0.1.0' },
  { version: '42.11.18', chrome: '150.0.1.0' },
];

test('reads the version from the lockfile', () => {
  assert.equal(lockedElectronVersion("  electron@45.6.1:\n    resolution: {}\n  electron@45.6.1(supports-color@7.2.0):\n"), '45.6.1');
  assert.throws(() => lockedElectronVersion('packages: {}'));
});

test('nothing to do on the latest patch of a supported line', async () => {
  const report = await evaluate('45.6.2', releases);
  assert.equal(report.actionNeeded, false);
  assert.equal(report.supported, true);
  assert.equal(report.latestMajor, 45);
});

test('a newer patch with a newer Chromium is a security update', async () => {
  const report = await evaluate('45.6.1', releases);
  assert.equal(report.updateAvailable, true);
  assert.equal(report.security, true);
  assert.equal(report.latestInLine, '45.6.2');
});

test('a newer patch with the same Chromium is a security update only when the notes say so', async () => {
  const same = releases.map((release) => (release.version === '45.6.2' ? { ...release, chrome: '156.0.8078.129' } : release));
  assert.equal((await evaluate('45.6.1', same)).security, false);
  assert.equal((await evaluate('45.6.1', same, async () => 'Security: backported fix for CVE-2026-1234.')).security, true);
  assert.equal((await evaluate('45.6.1', same)).actionNeeded, true);
});

test('an unsupported major line needs action', async () => {
  const report = await evaluate('42.11.18', releases);
  assert.equal(report.supported, false);
  assert.equal(report.actionNeeded, true);
  assert.equal((await evaluate('43.9.2', releases)).supported, true);
});
