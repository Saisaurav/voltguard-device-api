import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { MemoryDb } from '../src/db/memory.js';
import { RateLimiter } from '../src/http/rateLimit.js';
import type { Db } from '../src/db/types.js';

export interface Harness {
  db: MemoryDb;
  url: string;
  clock: { t: number };
  server: Server;
  config: Config;
  close(): Promise<void>;
  req(method: string, path: string, opts?: { body?: unknown; headers?: Record<string, string>; raw?: string }): Promise<{ status: number; body: any; headers: Headers }>;
}

/**
 * Starts the real HTTP app on a random port, backed by the in-memory Db.
 * Admin tokens in tests are "uid:<uid>" (or "staff:<uid>" for platform admins).
 */
export async function startHarness(overrides: Partial<Config> = {}, db: MemoryDb = new MemoryDb()): Promise<Harness> {
  const config = { ...loadConfig({ NODE_ENV: 'test', DEVICE_KEY_PEPPER: 'test-pepper-0123456789abcdef0123456789abcdef', ALLOWED_ORIGINS: 'https://voltguard.example' }), ...overrides };
  const clock = { t: Date.UTC(2026, 11, 8, 12, 0, 0) };
  const handler = createApp({
    config,
    db: db as Db,
    now: () => new Date(clock.t),
    limiter: new RateLimiter(() => clock.t),
    log: () => undefined,
    signer: { sign: async (p, ttl) => `https://storage.example/${p}?sig=test&ttl=${ttl}` },
    verifier: {
      verifyIdToken: async (t: string) => {
        const m = /^(uid|staff):(.+)$/.exec(t);
        if (!m) throw new Error('bad token');
        return { uid: m[2], email: `${m[2]}@example.com`, vgPlatformAdmin: m[1] === 'staff' };
      },
    },
  });
  const server = createServer(handler);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    db, url, clock, server, config,
    close: () => new Promise(r => server.close(() => r())),
    async req(method, path, opts = {}) {
      const headers: Record<string, string> = { ...(opts.headers || {}) };
      let body: string | undefined;
      if (opts.raw !== undefined) body = opts.raw;
      else if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers['content-type'] ??= 'application/json'; }
      const res = await fetch(url + path, { method, headers, body });
      const text = await res.text();
      let parsed: any = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
      return { status: res.status, body: parsed, headers: res.headers };
    },
  };
}

export const NOW = new Date(Date.UTC(2026, 11, 8, 12, 0, 0));

/** Seeds two organisations (forest, other), members, devices and a location hierarchy. */
export async function seed(db: MemoryDb) {
  const set = (p: string, d: Record<string, unknown>) => db.set(p, d);
  await set('orgs/forest', { name: 'Forest Department', locationVersion: 12, settings: { offlineDays: 7, lowBattery: 20, locationThresholds: { default: 300, byType: { fence: 200 } }, device: { syncIntervalSec: 600, displayBrightness: 3 } }, firmware: { current: '1.5.0' } });
  await set('orgs/forest/members/admin1', { role: 'Admin', status: 'Active', name: 'Asha Admin' });
  await set('orgs/forest/members/mgr1', { role: 'Manager', status: 'Active', name: 'Manu Manager' });
  await set('orgs/forest/members/gone1', { role: 'Admin', status: 'Suspended', name: 'Old Admin' });
  await set('orgs/forest/devices/VG-001', { serial: 'VGA0001', name: 'Unit 1', state: 'active', team: 'North' });
  await set('orgs/forest/devices/VG-002', { serial: 'VGA0002', name: 'Unit 2', state: 'active' });
  const loc = (code: string, name: string, type: string, parentCode: string | null, extra: Record<string, unknown> = {}) =>
    set(`orgs/forest/locations/${code}`, { code, name, type, parentCode, mapId: 'main', x: 0.5, y: 0.5, active: true, ...extra });
  await loc('DIV-N', 'North Division', 'division', null);
  await loc('LINE-A', 'Line A', 'line', 'DIV-N');
  await loc('L1-001', 'Pole 001', 'pole', 'LINE-A');
  await loc('L1-002', 'Pole 002', 'pole', 'LINE-A');
  await loc('L1-003', 'Pole 003', 'pole', 'LINE-A', { active: false });
  await loc('F-01', 'Fence 1', 'fence', 'LINE-A');
  await loc('LINE-B', 'Line B', 'line', 'DIV-N');
  await loc('LB-001', 'Pole 001', 'pole', 'LINE-B');
  await loc('MR', 'Machine Room', 'location', null);
  await loc('M-001', 'Machine 001', 'machine', 'MR');
  await set('orgs/forest/devices/VG-001/assignments/a1', { kind: 'line', code: 'LINE-A' });
  await set('orgs/forest/devices/VG-002/assignments/a1', { kind: 'location', code: 'M-001' });
  await set('orgs/forest/locationAliases/POLE1', { targetCode: 'L1-001' });

  await set('orgs/other', { name: 'Other Org', locationVersion: 3, settings: {} });
  await set('orgs/other/members/admin2', { role: 'Admin', status: 'Active', name: 'Other Admin' });
  await set('orgs/other/devices/VG-001', { serial: 'VGB0001', name: 'Other unit' });
  await set('orgs/other/devices/DUP', { serial: 'VGA0001', name: 'Tries to reuse a serial' });
  await set('orgs/other/locations/OB-001', { code: 'OB-001', name: 'Other pole', type: 'pole', parentCode: null, active: true });
  await set('orgs/other/devices/VG-001/assignments/a1', { kind: 'location', code: 'OB-001' });

  await set('users/cust1', { name: 'Customer', accountType: 'personal', orgId: null });
}

export const adminAuth = (uid = 'admin1') => ({ authorization: `Bearer uid:${uid}` });
export const devAuth = (serial: string, key: string) => ({ 'x-device-serial': serial, authorization: `Bearer ${key}` });

/** Admin issues a claim code and the device provisions with it. Returns the device key. */
export async function provisionOrgDevice(h: Harness, deviceId = 'VG-001', serial = 'VGA0001', orgId = 'forest', admin = 'admin1') {
  const c = await h.req('POST', `/api/admin/v1/orgs/${orgId}/devices/${deviceId}/claim-code`, { headers: adminAuth(admin), body: {} });
  if (c.status !== 201) throw new Error('claim-code failed ' + JSON.stringify(c.body));
  const p = await h.req('POST', '/api/device/v1/provision', { body: { serial, claimCode: c.body.claimCode, firmwareVersion: '1.4.2', hardwareVersion: 'B' } });
  if (p.status !== 201) throw new Error('provision failed ' + JSON.stringify(p.body));
  return p.body.deviceKey as string;
}

export const rec = (seq: number, extra: Record<string, unknown> = {}) => ({
  seq, timestamp: new Date(NOW.getTime() - (1000 - seq) * 60_000).toISOString(), baseline: 12, raw: 180 + seq, adjusted: 168 + seq, peak: 190 + seq, mode: 'Standard', samples: 32, unstable: false, timeUncertain: false, locCode: 'L1-001', locListVer: 12, ...extra,
});
