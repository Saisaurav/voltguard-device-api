import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, seed, provisionOrgDevice, devAuth, type Harness } from './helpers.js';
import { compareVersions } from '../src/services/firmware.js';
import { MemoryDb } from '../src/db/memory.js';
import { AlreadyExistsError } from '../src/db/types.js';

describe('firmware manifest', () => {
  let h: Harness; let auth: Record<string, string>;
  before(async () => { h = await startHarness(); await seed(h.db); auth = devAuth('VGA0001', await provisionOrgDevice(h)); });
  after(() => h.close());

  test('compareVersions', () => {
    assert.equal(compareVersions('1.4.10', '1.4.2'), 1);
    assert.equal(compareVersions('1.4.2', '1.4.2'), 0);
    assert.equal(compareVersions('1.4', '1.4.1'), -1);
  });
  test('missing release metadata or unsigned releases are never offered', async () => {
    let r = await h.req('GET', '/api/device/v1/firmware?current=1.4.2', { headers: auth });
    assert.equal(r.body.updateAvailable, false);
    assert.equal(r.body.blockedReason, 'release_metadata_missing');
    await h.db.set('firmwareReleases/1.5.0', { storagePath: 'firmware/1.5.0.bin', size: 1000 });
    r = await h.req('GET', '/api/device/v1/firmware?current=1.4.2', { headers: auth });
    assert.equal(r.body.blockedReason, 'release_unsigned');
    assert.equal(r.body.download, null);
  });
  test('a signed release is offered with checksum, signature and a short-lived URL', async () => {
    await h.db.set('firmwareReleases/1.5.0', { storagePath: 'firmware/1.5.0.bin', size: 1000, sha256: 'a'.repeat(64), signature: 'c2lnbmF0dXJl', signatureAlg: 'ed25519', keyId: 'vg-2026', mandatoryBelow: '1.4.5' });
    const r = await h.req('GET', '/api/device/v1/firmware?current=1.4.2', { headers: auth });
    assert.equal(r.body.updateAvailable, true);
    assert.equal(r.body.required, true);
    assert.equal(r.body.latestVersion, '1.5.0');
    assert.equal(r.body.download.sha256, 'a'.repeat(64));
    assert.equal(r.body.download.signature, 'c2lnbmF0dXJl');
    assert.match(r.body.download.url, /^https:\/\/storage\.example\/firmware\/1\.5\.0\.bin/);
    const cur = await h.req('GET', '/api/device/v1/firmware?current=1.5.0', { headers: auth });
    assert.equal(cur.body.updateAvailable, false);
  });
});

describe('diagnostic logs', () => {
  let h: Harness; let auth: Record<string, string>;
  before(async () => { h = await startHarness(); await seed(h.db); auth = devAuth('VGA0001', await provisionOrgDevice(h)); });
  after(() => h.close());

  test('stores entries against the device and flags hardware errors', async () => {
    const r = await h.req('POST', '/api/device/v1/logs', { headers: auth, body: { entries: [
      { event: 'reboot', level: 'info', message: 'watchdog', data: { resetReason: 4 } },
      { event: 'sensor_fault', level: 'error', message: 'ADC saturated', timestamp: '2026-12-08T11:00:00Z' },
    ] } });
    assert.equal(r.status, 200);
    assert.equal(r.body.stored, 2);
    const logs = await h.db.list('orgs/forest/deviceLogs');
    assert.equal(logs.length, 2);
    assert.ok(logs.every(l => l.data.deviceId === 'VG-001' && l.data.serial === 'VGA0001'));
    assert.equal((await h.db.get('orgs/forest/devices/VG-001'))!.data.lastErrorEvent, 'sensor_fault');
  });
  test('rejects an invalid log batch', async () => {
    assert.equal((await h.req('POST', '/api/device/v1/logs', { headers: auth, body: { entries: [] } })).status, 400);
  });
});

describe('rate limiting', () => {
  test('returns 429 with Retry-After once the per-minute limit is exceeded', async () => {
    const h = await startHarness({ rl: { device: 60, provision: 10, admin: 100, time: 3 } });
    for (let i = 0; i < 3; i++) assert.equal((await h.req('GET', '/api/device/v1/time')).status, 200);
    const r = await h.req('GET', '/api/device/v1/time');
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
    h.clock.t += 120_000;
    assert.equal((await h.req('GET', '/api/device/v1/time')).status, 200);
    await h.close();
  });
});

describe('in-memory Db semantics (used by every test)', () => {
  test('create() fails on an existing document; transactions are atomic', async () => {
    const db = new MemoryDb();
    await db.create('a/1', { v: 1 });
    await assert.rejects(db.create('a/1', { v: 2 }), AlreadyExistsError);
    await assert.rejects(db.runTransaction(async tx => { tx.set('a/2', { v: 2 }); tx.create('a/1', { v: 3 }); }));
    assert.equal(await db.get('a/2'), null, 'rolled back');
    assert.equal((await db.get('a/1'))!.data.v, 1);
  });
});
