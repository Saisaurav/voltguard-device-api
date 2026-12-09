import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, seed, provisionOrgDevice, devAuth, adminAuth, rec, type Harness } from './helpers.js';

describe('admin authorisation', () => {
  let h: Harness;
  before(async () => { h = await startHarness(); await seed(h.db); });
  after(() => h.close());

  test('requires a valid sign-in token', async () => {
    assert.equal((await h.req('POST', '/api/admin/v1/orgs/forest/devices/VG-001/claim-code', { body: {} })).status, 401);
    assert.equal((await h.req('POST', '/api/admin/v1/orgs/forest/devices/VG-001/claim-code', { headers: { authorization: 'Bearer junk' }, body: {} })).status, 401);
  });
  test('only active Admins of that organisation can issue claim codes', async () => {
    assert.equal((await h.req('POST', '/api/admin/v1/orgs/forest/devices/VG-001/claim-code', { headers: adminAuth('mgr1'), body: {} })).status, 403);
    assert.equal((await h.req('POST', '/api/admin/v1/orgs/forest/devices/VG-001/claim-code', { headers: adminAuth('gone1'), body: {} })).status, 403);
    assert.equal((await h.req('POST', '/api/admin/v1/orgs/forest/devices/VG-001/claim-code', { headers: adminAuth('admin2'), body: {} })).status, 403);
  });
  test('a serial already claimed by one organisation cannot be claimed by another', async () => {
    await provisionOrgDevice(h);
    const r = await h.req('POST', '/api/admin/v1/orgs/other/devices/DUP/claim-code', { headers: adminAuth('admin2'), body: {} });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'serial_in_use');
  });
  test('claim-code issuance is written to the org audit log', async () => {
    const audit = await h.db.list('orgs/forest/audit');
    assert.ok(audit.some(a => a.data.action === 'Issued claim code' && a.data.cat === 'Device' && a.data.uid === 'admin1'));
  });
  test('key-status never returns hashes or keys', async () => {
    const r = await h.req('GET', '/api/admin/v1/orgs/forest/devices/VG-001/key-status', { headers: adminAuth() });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'active');
    assert.equal(r.body.credentials.length, 1);
    assert.ok(!JSON.stringify(r.body).includes('keyHash'));
    assert.ok(!JSON.stringify(r.body).match(/[a-f0-9]{64}/));
  });
  test('destructive actions require {"confirm": true}', async () => {
    const r = await h.req('POST', '/api/admin/v1/orgs/forest/devices/VG-001/revoke', { headers: adminAuth(), body: {} });
    assert.equal(r.status, 400);
  });
  test('CORS: allowed dashboard origin gets headers, others do not', async () => {
    const ok = await h.req('OPTIONS', '/api/admin/v1/orgs/forest/devices/VG-001/claim-code', { headers: { origin: 'https://voltguard.example' } });
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://voltguard.example');
    const bad = await h.req('OPTIONS', '/api/admin/v1/orgs/forest/devices/VG-001/claim-code', { headers: { origin: 'https://evil.example' } });
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    const dev = await h.req('GET', '/api/device/v1/time', { headers: { origin: 'https://voltguard.example' } });
    assert.equal(dev.headers.get('access-control-allow-origin'), null, 'device routes never send CORS headers');
  });
});

describe('key revocation, rotation and disabling', () => {
  let h: Harness; let key: string;
  before(async () => { h = await startHarness(); await seed(h.db); key = await provisionOrgDevice(h); });
  after(() => h.close());

  test('admin rotation request is surfaced to the device; device rotation issues a new key with a grace period', async () => {
    const req = await h.req('POST', '/api/admin/v1/orgs/forest/devices/VG-001/rotate-key', { headers: adminAuth(), body: { confirm: true } });
    assert.equal(req.status, 200);
    const cfg = await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', key) });
    assert.equal(cfg.body.keyRotationRequired, true);
    const sync = await h.req('POST', '/api/device/v1/sync', { headers: devAuth('VGA0001', key), body: { records: [] } });
    assert.equal(sync.body.keyRotationRequired, true);

    const rot = await h.req('POST', '/api/device/v1/key/rotate', { headers: devAuth('VGA0001', key), body: {} });
    assert.equal(rot.status, 200);
    const newKey = rot.body.deviceKey;
    assert.notEqual(newKey, key);
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', newKey) })).body.keyRotationRequired, false);
    // old key still works during the grace period, but cannot rotate again
    assert.equal((await h.req('GET', '/api/device/v1/time')).status, 200);
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', key) })).status, 200);
    assert.equal((await h.req('POST', '/api/device/v1/key/rotate', { headers: devAuth('VGA0001', key), body: {} })).status, 409);
    h.clock.t += 25 * 3600 * 1000;
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', key) })).status, 401);
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', newKey) })).status, 200);
    key = newKey;
  });

  test('disabling blocks the device with 403; enabling restores it', async () => {
    await h.req('POST', '/api/admin/v1/orgs/forest/devices/VG-001/disable', { headers: adminAuth(), body: { confirm: true } });
    const r = await h.req('POST', '/api/device/v1/sync', { headers: devAuth('VGA0001', key), body: { records: [rec(1)] } });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'device_disabled');
    await h.req('POST', '/api/admin/v1/orgs/forest/devices/VG-001/enable', { headers: adminAuth(), body: { confirm: true } });
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', key) })).status, 200);
  });

  test('revoking keys locks the device out until it is re-provisioned', async () => {
    const r = await h.req('POST', '/api/admin/v1/orgs/forest/devices/VG-001/revoke', { headers: adminAuth(), body: { confirm: true } });
    assert.equal(r.status, 200);
    assert.ok(r.body.revoked >= 1);
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', key) })).status, 401);
    const again = await provisionOrgDevice(h);
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', again) })).status, 200);
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', key) })).status, 401);
  });

  test('re-provisioning with a new claim code revokes the previous key', async () => {
    const k1 = await provisionOrgDevice(h);
    const k2 = await provisionOrgDevice(h);
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', k1) })).status, 401);
    assert.equal((await h.req('GET', '/api/device/v1/config', { headers: devAuth('VGA0001', k2) })).status, 200);
  });
});

describe('personal devices', () => {
  let h: Harness;
  before(async () => { h = await startHarness(); await seed(h.db); });
  after(() => h.close());

  test('platform staff register serials; only staff may do so', async () => {
    assert.equal((await h.req('POST', '/api/admin/v1/platform/serials', { headers: adminAuth('cust1'), body: { serials: ['VGP0001'] } })).status, 403);
    const r = await h.req('POST', '/api/admin/v1/platform/serials', { headers: { authorization: 'Bearer staff:ops1' }, body: { serials: ['VGP0001', 'vgp0002'] } });
    assert.equal(r.status, 201);
    assert.equal(r.body.results[0].status, 'created');
    assert.match(r.body.results[0].ownershipCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    (globalThis as any).ownership = r.body.results[0].ownershipCode;
  });

  test('customer claims with the ownership code, device provisions, readings land in users/{uid}', async () => {
    const wrong = await h.req('POST', '/api/admin/v1/me/devices/claim', { headers: adminAuth('cust1'), body: { serial: 'VGP0001', ownershipCode: 'AAAA-AAAA-AAAA' } });
    assert.equal(wrong.status, 403);
    const c = await h.req('POST', '/api/admin/v1/me/devices/claim', { headers: adminAuth('cust1'), body: { serial: 'VGP0001', ownershipCode: (globalThis as any).ownership } });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.ok(await h.db.get('users/cust1/devices/VGP0001'));
    const someoneElse = await h.req('POST', '/api/admin/v1/me/devices/claim', { headers: adminAuth('cust2'), body: { serial: 'VGP0001', ownershipCode: (globalThis as any).ownership } });
    assert.equal(someoneElse.status, 403);

    const p = await h.req('POST', '/api/device/v1/provision', { body: { serial: 'VGP0001', claimCode: c.body.claimCode, firmwareVersion: '1.4.2' } });
    assert.equal(p.status, 201);
    assert.equal(p.body.config.ownerType, 'personal');
    assert.equal(p.body.config.orgId, null);
    const auth = devAuth('VGP0001', p.body.deviceKey);
    const loc = await h.req('GET', '/api/device/v1/locations', { headers: auth });
    assert.deepEqual(loc.body.locations, []);
    const s = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { device: { battery: 90, pendingRecords: 0 }, records: [rec(1, { locCode: null, locListVer: null })] } });
    assert.deepEqual(s.body.ack, [1]);
    const stored = (await h.db.get('users/cust1/records/VGP0001_1'))!.data;
    assert.equal(stored.deviceId, 'VGP0001');
    assert.equal(stored.locStatus, 'missing');
    assert.equal((await h.db.get('users/cust1/devices/VGP0001'))!.data.battery, 90);
    assert.equal((await h.db.list('orgs/forest/records')).length, 0);
  });

  test('legacy personal registrations (ownerUid only) keep resolving to the owner', async () => {
    await h.db.set('deviceRegistry/VGL0001', { ownerUid: 'cust1', registeredAt: new Date() });
    await h.db.set('users/cust1/devices/VGL0001', { name: 'Old unit' });
    const c = await h.req('POST', '/api/admin/v1/me/devices/VGL0001/claim-code', { headers: adminAuth('cust1'), body: {} });
    assert.equal(c.status, 201);
    const p = await h.req('POST', '/api/device/v1/provision', { body: { serial: 'VGL0001', claimCode: c.body.claimCode, firmwareVersion: '1.0.0' } });
    assert.equal(p.status, 201);
    assert.equal((await h.db.get('users/cust1/devices/VGL0001'))!.data.name, 'Old unit');
    assert.equal((await h.req('POST', '/api/admin/v1/me/devices/VGL0001/claim-code', { headers: adminAuth('cust2'), body: {} })).status, 403);
  });
});
