import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, seed, provisionOrgDevice, devAuth, rec, type Harness } from './helpers.js';

const records = async (h: Harness, root = 'orgs/forest') => h.db.list(`${root}/records`);

describe('sync: ingestion and idempotency', () => {
  let h: Harness; let key: string; let auth: Record<string, string>;
  before(async () => { h = await startHarness(); await seed(h.db); key = await provisionOrgDevice(h); auth = devAuth('VGA0001', key); });
  after(() => h.close());

  test('uploads readings and updates device status', async () => {
    const r = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: {
      device: { serial: 'VGA0001', firmwareVersion: '1.4.3', hardwareVersion: 'B', battery: 81, storage: 12, deviceStatus: 'ok', timestamp: '2026-12-08T11:59:58Z', clock: { synced: true, source: 'ntp' }, locListVer: 12 },
      records: [rec(101), rec(102), rec(103)],
    } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
    assert.deepEqual(r.body.ack, [101, 102, 103]);
    assert.deepEqual(r.body.rejected, []);
    assert.equal(r.body.locationsUpdated, false);
    assert.equal(r.body.locationVersion, 12);
    const stored = await records(h);
    assert.equal(stored.length, 3);
    const one = (await h.db.get('orgs/forest/records/VGA0001_101'))!.data;
    assert.equal(one.deviceId, 'VG-001');
    assert.equal(one.serial, 'VGA0001');
    assert.equal(one.locCode, 'L1-001');
    assert.equal(one.locStatus, 'matched');
    assert.equal(one.review, 'unreviewed');
    assert.ok(one.timestamp instanceof Date);
    const dev = (await h.db.get('orgs/forest/devices/VG-001'))!.data;
    assert.equal(dev.battery, 81);
    assert.equal(dev.firmware, '1.4.3');
    assert.equal(dev.storage, 12);
    assert.ok(dev.lastSyncAt instanceof Date);
    const syncs = await h.db.list('orgs/forest/syncs');
    assert.equal(syncs.length, 1);
    assert.equal(syncs[0].data.records, 3);
    assert.equal(syncs[0].data.ok, true);
    const stats = (await h.db.get('orgs/forest/locationStats/L1-001'))!.data;
    assert.equal(stats.readingCount, 3);
  });

  test('retrying the same seqs never creates duplicates', async () => {
    const r = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { device: { locListVer: 12 }, records: [rec(101), rec(102), rec(103), rec(104)] } });
    assert.deepEqual(r.body.ack, [101, 102, 103, 104]);
    assert.deepEqual(r.body.duplicates, [101, 102, 103]);
    assert.equal((await records(h)).length, 4);
    assert.equal((await h.db.get('orgs/forest/locationStats/L1-001'))!.data.readingCount, 4, 'stats not double counted');
  });

  test('concurrent retries of the same batch store each reading once', async () => {
    const body = { records: [rec(200), rec(201)] };
    const [a, b] = await Promise.all([h.req('POST', '/api/device/v1/sync', { headers: auth, body }), h.req('POST', '/api/device/v1/sync', { headers: auth, body })]);
    assert.deepEqual(a.body.ack, [200, 201]);
    assert.deepEqual(b.body.ack, [200, 201]);
    assert.equal((await records(h)).filter(r => r.data.seq === 200 || r.data.seq === 201).length, 2);
  });

  test('a partially invalid batch still stores the valid records', async () => {
    const r = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { records: [rec(300), { seq: 301, timestamp: 'not a date', raw: 1, adjusted: 1 }, { seq: 302 }, 'garbage', rec(303)] } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.ack, [300, 303]);
    assert.deepEqual(r.body.rejected.map((x: any) => [x.index, x.seq, x.code]), [[1, 301, 'invalid_record'], [2, 302, 'invalid_record'], [3, null, 'invalid_record']]);
    assert.ok(await h.db.get('orgs/forest/records/VGA0001_300'));
    assert.ok(await h.db.get('orgs/forest/records/VGA0001_303'));
  });

  test('reusing a seq with different values is rejected as seq_conflict, not silently acknowledged', async () => {
    const r = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { records: [{ ...rec(101), raw: 999 }] } });
    assert.deepEqual(r.body.ack, []);
    assert.equal(r.body.rejected[0].code, 'seq_conflict');
    assert.equal((await h.db.get('orgs/forest/records/VGA0001_101'))!.data.raw, 281);
  });

  test('unknown firmware fields are preserved in extra', async () => {
    const r = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { records: [{ ...rec(400), tempC: 31.5, probe: { gain: 2 }, extra: { fwBuild: 'abc' } }], futureEnvelopeField: true } });
    assert.deepEqual(r.body.ack, [400]);
    const d = (await h.db.get('orgs/forest/records/VGA0001_400'))!.data;
    assert.deepEqual(d.extra, { fwBuild: 'abc', tempC: 31.5, probe: { gain: 2 } });
  });

  test('accepts epoch-second timestamps and flags far-future timestamps as uncertain', async () => {
    const r = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { records: [{ ...rec(500), timestamp: Math.floor(Date.UTC(2026, 11, 8, 10) / 1000) }, { ...rec(501), timestamp: '2027-06-01T00:00:00Z' }] } });
    assert.deepEqual(r.body.ack, [500, 501]);
    assert.equal(((await h.db.get('orgs/forest/records/VGA0001_500'))!.data.timestamp as Date).toISOString(), '2026-12-08T10:00:00.000Z');
    assert.equal((await h.db.get('orgs/forest/records/VGA0001_501'))!.data.timeUncertain, true);
  });

  test('rejects batches over 100 records, oversized bodies and non-JSON', async () => {
    const big = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { records: Array.from({ length: 101 }, (_, i) => rec(1000 + i)) } });
    assert.equal(big.status, 400);
    const huge = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { records: [{ ...rec(2000), extra: { blob: 'x'.repeat(300_000) } }] } });
    assert.equal(huge.status, 413);
    const text = await h.req('POST', '/api/device/v1/sync', { headers: { ...auth, 'content-type': 'text/plain' }, raw: 'hi' });
    assert.equal(text.status, 415);
  });

  test('a body serial that differs from the authenticated serial is rejected', async () => {
    const r = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { device: { serial: 'VGB0001' }, records: [rec(600)] } });
    assert.equal(r.status, 400);
    assert.equal(await h.db.get('orgs/forest/records/VGA0001_600'), null);
  });

  test('a status-only sync (no records) updates battery and records sync history', async () => {
    const r = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { device: { battery: 55 } } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.ack, []);
    assert.equal((await h.db.get('orgs/forest/devices/VG-001'))!.data.battery, 55);
  });
});

describe('sync: location validation and unmatched readings', () => {
  let h: Harness; let auth: Record<string, string>;
  before(async () => { h = await startHarness(); await seed(h.db); auth = devAuth('VGA0001', await provisionOrgDevice(h)); });
  after(() => h.close());

  test('classifies codes and never drops unmatched readings', async () => {
    const r = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { records: [
      rec(1, { locCode: 'L1-002' }),
      rec(2, { locCode: undefined }),
      rec(3, { locCode: 'ZZZ-999' }),
      rec(4, { locCode: 'ZZZ-998', locListVer: 10 }),
      rec(5, { locCode: 'L1-003' }),
      rec(6, { locCode: 'LB-001' }),
      rec(7, { locCode: 'OB-001' }),
      rec(8, { locCode: 'pole1' }),
      rec(9, { locCode: 'F-01', adjusted: 250 }),
    ] } });
    assert.deepEqual(r.body.ack, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const get = async (s: number) => (await h.db.get(`orgs/forest/records/VGA0001_${s}`))!.data;
    assert.equal((await get(1)).locStatus, 'matched');
    assert.equal((await get(2)).locStatus, 'missing');
    assert.equal((await get(3)).locStatus, 'unknown');
    assert.equal((await get(4)).locStatus, 'stale');
    assert.equal((await get(5)).locStatus, 'inactive');
    assert.equal((await get(6)).locStatus, 'unassigned');
    assert.equal((await get(7)).locStatus, 'unknown', "another org's code is unknown here");
    const alias = await get(8);
    assert.equal(alias.locStatus, 'matched');
    assert.equal(alias.resolvedLocCode, 'L1-001');
    assert.equal((await get(9)).unusual, true, 'fence threshold (200) applied, not the default 300');
    assert.deepEqual(r.body.flagged.map((f: any) => f.seq), [2, 3, 4, 5, 6, 7]);
  });

  test("nothing is ever written into another organisation", async () => {
    assert.equal((await h.db.list('orgs/other/records')).length, 0);
    assert.equal((await h.db.list('orgs/other/syncs')).length, 0);
  });

  test('locationsUpdated tells the device to refresh when its list is out of date', async () => {
    const r = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { device: { locListVer: 11 }, records: [] } });
    assert.equal(r.body.locationsUpdated, true);
    assert.equal(r.body.locationVersion, 12);
  });

  test('a device removed from the dashboard gets 409 and keeps its readings', async () => {
    await h.db.delete('orgs/forest/devices/VG-001');
    const r = await h.req('POST', '/api/device/v1/sync', { headers: auth, body: { records: [rec(50)] } });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'device_record_missing');
  });
});
