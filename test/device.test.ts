import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, seed, provisionOrgDevice, devAuth, adminAuth, type Harness } from './helpers.js';

describe('health, time and docs', () => {
  let h: Harness;
  before(async () => { h = await startHarness(); });
  after(() => h.close());
  test('GET /health', async () => {
    const r = await h.req('GET', '/health');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
  });
  test('GET /api/device/v1/time returns UTC', async () => {
    const r = await h.req('GET', '/api/device/v1/time');
    assert.equal(r.status, 200);
    assert.equal(r.body.serverTime, '2026-12-08T12:00:00.000Z');
    assert.equal(r.body.epoch, Math.floor(Date.UTC(2026, 11, 8, 12) / 1000));
  });
  test('unknown route is 404 JSON, wrong method is 405', async () => {
    assert.equal((await h.req('GET', '/api/device/v1/nope')).status, 404);
    assert.equal((await h.req('GET', '/api/device/v1/sync')).status, 405);
  });
  test('OpenAPI document is served', async () => {
    const r = await h.req('GET', '/api/device/v1/openapi.json');
    assert.equal(r.status, 200);
    assert.match(r.body.openapi, /^3\./);
    assert.ok(r.body.paths['/api/device/v1/sync']);
  });
});

describe('provisioning', () => {
  let h: Harness;
  before(async () => { h = await startHarness(); await seed(h.db); });
  after(() => h.close());

  test('provisions a new org device and returns the key once; only a hash is stored', async () => {
    const key = await provisionOrgDevice(h);
    assert.match(key, /^vgk_[A-Za-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
    const dump = JSON.stringify([...h.db.docs]);
    assert.ok(!dump.includes(key.split('_').pop()!), 'secret must not be stored');
    const reg = (await h.db.get('deviceRegistry/VGA0001'))!.data;
    assert.equal(reg.status, 'active');
    assert.equal(reg.ownerType, 'org');
    assert.equal(reg.orgId, 'forest');
    assert.equal(reg.claimCodeHash, null);
    const dev = (await h.db.get('orgs/forest/devices/VG-001'))!.data;
    assert.equal(dev.firmware, '1.4.2');
  });

  test('a claim code works only once', async () => {
    const c = await h.req('POST', '/api/admin/v1/orgs/forest/devices/VG-002/claim-code', { headers: adminAuth(), body: {} });
    assert.equal(c.status, 201);
    const body = { serial: 'VGA0002', claimCode: c.body.claimCode, firmwareVersion: '1.4.2' };
    assert.equal((await h.req('POST', '/api/device/v1/provision', { body })).status, 201);
    const again = await h.req('POST', '/api/device/v1/provision', { body });
    assert.equal(again.status, 403);
    assert.equal(again.body.error.code, 'invalid_claim');
  });

  test('rejects invalid claim codes and unknown serials with the same error', async () => {
    const bad = await h.req('POST', '/api/device/v1/provision', { body: { serial: 'VGA0001', claimCode: 'AAAA-BBBB-CCCC', firmwareVersion: '1.0.0' } });
    assert.equal(bad.status, 403);
    assert.equal(bad.body.error.code, 'invalid_claim');
    const unknown = await h.req('POST', '/api/device/v1/provision', { body: { serial: 'NOPE9999', claimCode: 'AAAA-BBBB-CCCC', firmwareVersion: '1.0.0' } });
    assert.equal(unknown.status, 403);
    assert.equal(unknown.body.error.code, 'invalid_claim');
  });

  test('locks the claim code after too many wrong attempts', async () => {
    const h2 = await startHarness({ maxClaimAttempts: 3, rl: { device: 60, provision: 100, admin: 100, time: 30 } });
    await seed(h2.db);
    const c = await h2.req('POST', '/api/admin/v1/orgs/forest/devices/VG-001/claim-code', { headers: adminAuth(), body: {} });
    for (let i = 0; i < 3; i++) await h2.req('POST', '/api/device/v1/provision', { body: { serial: 'VGA0001', claimCode: 'WRNG-WRNG-WRNG', firmwareVersion: '1.0.0' } });
    const r = await h2.req('POST', '/api/device/v1/provision', { body: { serial: 'VGA0001', claimCode: c.body.claimCode, firmwareVersion: '1.0.0' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'claim_locked');
    await h2.close();
  });

  test('expired claim codes are rejected', async () => {
    const h2 = await startHarness({ claimCodeTtlDays: 1 });
    await seed(h2.db);
    const c = await h2.req('POST', '/api/admin/v1/orgs/forest/devices/VG-001/claim-code', { headers: adminAuth(), body: {} });
    h2.clock.t += 2 * 86_400_000;
    const r = await h2.req('POST', '/api/device/v1/provision', { body: { serial: 'VGA0001', claimCode: c.body.claimCode, firmwareVersion: '1.0.0' } });
    assert.equal(r.body.error.code, 'claim_code_expired');
    await h2.close();
  });

  test('validates the provisioning body', async () => {
    const r = await h.req('POST', '/api/device/v1/provision', { body: { serial: 'VGA0001' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'invalid_request');
  });
});

describe('device authentication', () => {
  let h: Harness; let key: string;
  before(async () => { h = await startHarness(); await seed(h.db); key = await provisionOrgDevice(h); });
  after(() => h.close());

  test('rejects missing, malformed and wrong credentials with 401', async () => {
    assert.equal((await h.req('GET', '/api/device/v1/config')).status, 401);
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: { 'x-device-serial': 'VGA0001', authorization: 'Bearer nope' } })).status, 401);
    const wrongSecret = key.slice(0, -4) + (key.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', wrongSecret) })).status, 401);
  });
  test('a valid key presented with another serial is rejected (serial is not a credential)', async () => {
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0002', key) })).status, 401);
  });
  test('config is returned for an authenticated device', async () => {
    const r = await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', key) });
    assert.equal(r.status, 200);
    assert.equal(r.body.serial, 'VGA0001');
    assert.equal(r.body.orgId, 'forest');
    assert.equal(r.body.deviceId, 'VG-001');
    assert.equal(r.body.syncIntervalSec, 600);
    assert.equal(r.body.device.displayBrightness, 3);
    assert.deepEqual(r.body.thresholds, { default: 300, byType: { fence: 200 } });
    assert.equal(r.body.locations.version, 12);
    assert.deepEqual(r.body.locations.assigned, [{ kind: 'line', code: 'LINE-A' }]);
    assert.equal(r.body.firmware.target, '1.5.0');
    assert.ok(r.body.serverTime);
  });
});

describe('locations', () => {
  let h: Harness; let key: string;
  before(async () => { h = await startHarness(); await seed(h.db); key = await provisionOrgDevice(h); });
  after(() => h.close());

  test('returns only the assigned subtree, plus ancestors as non-selectable', async () => {
    const r = await h.req('GET', '/api/device/v1/locations', { headers: devAuth('VGA0001', key) });
    assert.equal(r.status, 200);
    assert.equal(r.body.version, 12);
    const codes = r.body.locations.map((l: any) => l.code).sort();
    assert.deepEqual(codes, ['DIV-N', 'F-01', 'L1-001', 'L1-002', 'LINE-A']);
    const byCode = Object.fromEntries(r.body.locations.map((l: any) => [l.code, l]));
    assert.equal(byCode['DIV-N'].selectable, false);
    assert.equal(byCode['LINE-A'].selectable, true);
    assert.deepEqual(byCode['L1-001'], { code: 'L1-001', name: 'Pole 001', type: 'pole', parentCode: 'LINE-A', selectable: true });
    assert.ok(!codes.includes('L1-003'), 'inactive excluded');
    assert.ok(!codes.includes('OB-001'), 'other org excluded');
    assert.ok(r.headers.get('etag'));
  });

  test('If-None-Match with the current ETag returns 304; a change returns 200 with a new ETag', async () => {
    const first = await h.req('GET', '/api/device/v1/locations', { headers: devAuth('VGA0001', key) });
    const etag = first.headers.get('etag')!;
    const same = await h.req('GET', '/api/device/v1/locations', { headers: { ...devAuth('VGA0001', key), 'if-none-match': etag } });
    assert.equal(same.status, 304);
    assert.equal(same.body, null);
    await h.db.set('orgs/forest/locations/L1-004', { code: 'L1-004', name: 'Pole 004', type: 'pole', parentCode: 'LINE-A', active: true });
    await h.db.update('orgs/forest', { locationVersion: 13 });
    const changed = await h.req('GET', '/api/device/v1/locations', { headers: { ...devAuth('VGA0001', key), 'if-none-match': etag } });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.version, 13);
    assert.notEqual(changed.headers.get('etag'), etag);
    assert.ok(changed.body.locations.some((l: any) => l.code === 'L1-004'));
  });

  test("a device in another organisation sees only its own organisation's locations", async () => {
    const k2 = await provisionOrgDevice(h, 'VG-001', 'VGB0001', 'other', 'admin2');
    const r = await h.req('GET', '/api/device/v1/locations', { headers: devAuth('VGB0001', k2) });
    assert.deepEqual(r.body.locations.map((l: any) => l.code), ['OB-001']);
    assert.equal(r.body.version, 3);
  });

  test('a device with no assignments gets an empty list', async () => {
    await h.db.set('orgs/forest/devices/VG-003', { serial: 'VGA0003', name: 'Unit 3' });
    const k3 = await provisionOrgDevice(h, 'VG-003', 'VGA0003');
    const r = await h.req('GET', '/api/device/v1/locations', { headers: devAuth('VGA0003', k3) });
    assert.deepEqual(r.body.locations, []);
  });
});
