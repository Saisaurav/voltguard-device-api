import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { AppContext } from '../app.js';
import type { Router, Ctx } from '../http/router.js';
import { badRequest } from '../http/errors.js';
import { readJson } from '../http/body.js';
import { authenticateDevice } from '../auth/deviceAuth.js';
import { LIMITS, normaliseSerial, provisionSchema, zodDetails } from '../validation/schemas.js';
import { provision, rotateByDevice } from '../services/keys.js';
import { buildConfig } from '../services/deviceConfig.js';
import { etagMatches, loadLocationScope } from '../services/locations.js';
import { handleSync } from '../services/sync.js';
import { handleLogs } from '../services/logs.js';
import { firmwareManifest } from '../services/firmware.js';
import { recordEvent } from '../services/audit.js';

const BASE = '/api/device/v1';

function loadOpenApi(): unknown {
  // dist/src/routes → package root
  const here = dirname(fileURLToPath(import.meta.url));
  for (const p of [join(here, '../../../openapi.json'), join(here, '../../openapi.json'), join(process.cwd(), 'openapi.json')]) {
    if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8'));
  }
  return null;
}

export function deviceRoutes(r: Router, app: AppContext) {
  const { db, config, limiter } = app;
  const openapi = loadOpenApi();

  const authed = async (ctx: Ctx) => {
    limiter.check('ip-dev:' + ctx.ip, config.rl.device * 5);
    const id = await authenticateDevice(ctx, db, config.keyPepper, app.now());
    limiter.check('dev:' + id.serial, config.rl.device);
    return id;
  };

  r.get(`${BASE}/openapi.json`, async () => (openapi ? { body: openapi, headers: { 'Cache-Control': 'public, max-age=300' } } : { status: 404, body: { ok: false, error: { code: 'not_found', message: 'Not found' } } }));

  r.get(`${BASE}/time`, async ctx => {
    limiter.check('time:' + ctx.ip, config.rl.time);
    const now = app.now();
    return { body: { serverTime: now.toISOString(), epochMs: now.getTime(), epoch: Math.floor(now.getTime() / 1000) } };
  });

  r.post(`${BASE}/provision`, async ctx => {
    limiter.check('prov-ip:' + ctx.ip, config.rl.provision);
    const body = await readJson(ctx.req, LIMITS.small);
    const p = provisionSchema.safeParse(body);
    if (!p.success) throw badRequest('Invalid provisioning request', zodDetails(p.error));
    const serial = normaliseSerial(p.data.serial);
    if (!serial) throw badRequest('Invalid serial number');
    limiter.check('prov-serial:' + serial, Math.max(1, Math.floor(config.rl.provision / 2)));
    const now = app.now();
    const out = await provision(db, config.keyPepper, config.maxClaimAttempts, { serial, claimCode: p.data.claimCode, firmwareVersion: p.data.firmwareVersion, hardwareVersion: p.data.hardwareVersion }, now, ctx.ip)
      .catch(async e => { await recordEvent(db, serial, 'provision_failed', { ip: ctx.ip }, { code: e?.code ?? 'error' }, now).catch(() => undefined); throw e; });
    ctx.state.serial = serial;
    await recordEvent(db, serial, 'provisioned', { ip: ctx.ip }, { credentialId: out.key.credentialId, firmwareVersion: p.data.firmwareVersion }, now);
    const cfg = await buildConfig(db, serial, out.owner, out.registry, now);
    return {
      status: 201,
      body: { ok: true, deviceKey: out.key.key, credentialId: out.key.credentialId, keyPrefix: out.key.prefix, config: cfg, serverTime: now.toISOString() },
    };
  });

  r.get(`${BASE}/config`, async ctx => {
    const id = await authed(ctx);
    return { body: await buildConfig(db, id.serial, id.owner, id.registry.data, app.now()) };
  });

  r.get(`${BASE}/locations`, async ctx => {
    const id = await authed(ctx);
    const scope = await loadLocationScope(db, id.owner);
    const headers = { ETag: scope.etag, 'Cache-Control': 'private, no-cache' };
    if (etagMatches(ctx.req.headers['if-none-match'] as string | undefined, scope.etag)) return { status: 304, headers };
    return { headers, body: { version: scope.version, etag: scope.etag, count: scope.locations.length, locations: scope.locations, serverTime: app.now().toISOString() } };
  });

  r.post(`${BASE}/sync`, async ctx => {
    const id = await authed(ctx);
    const body = await readJson(ctx.req, LIMITS.sync);
    return { body: await handleSync(db, id, body, app.now()) };
  });

  r.post(`${BASE}/logs`, async ctx => {
    const id = await authed(ctx);
    const body = await readJson(ctx.req, LIMITS.logs);
    return { body: await handleLogs(db, id, body, app.now()) };
  });

  r.get(`${BASE}/firmware`, async ctx => {
    const id = await authed(ctx);
    const reported = ctx.query.get('current');
    if (reported && !/^[0-9A-Za-z.+_-]{1,32}$/.test(reported)) throw badRequest('Invalid current version');
    const dev = await db.get(id.owner.devicePath);
    return { body: await firmwareManifest(db, id.owner, dev?.data ?? null, reported, app.signer, config.firmwareUrlTtlSec, app.now()) };
  });

  r.post(`${BASE}/key/rotate`, async ctx => {
    const id = await authed(ctx);
    const now = app.now();
    const k = await rotateByDevice(db, config.keyPepper, id.serial, id.credentialId, now);
    await recordEvent(db, id.serial, 'key_rotated_by_device', { ip: ctx.ip }, { credentialId: k.credentialId }, now);
    return { body: { ok: true, deviceKey: k.key, credentialId: k.credentialId, keyPrefix: k.prefix, previousKeyValidUntil: new Date(now.getTime() + 24 * 3600 * 1000).toISOString(), serverTime: now.toISOString() } };
  });
}
