import type { AppContext } from '../app.js';
import type { Router, Ctx } from '../http/router.js';
import { badRequest, forbidden, notFound } from '../http/errors.js';
import { readJson } from '../http/body.js';
import { authenticateAdmin, requireOrgRole, type AdminUser } from '../auth/adminAuth.js';
import { LIMITS, normaliseSerial } from '../validation/schemas.js';
import { safeId } from '../db/types.js';
import { assertOwnedBy, claimPersonal, issueClaimCode, keyStatus, registerSerials, release, requestRotation, revokeAll, setDisabled, type AdminTarget, type Actor } from '../services/keys.js';
import { orgAudit, recordEvent } from '../services/audit.js';

const BASE = '/api/admin/v1';

/**
 * Admin API for the dashboard. Authenticated with the user's Firebase ID token; org operations
 * require an Active Admin membership (same rule as firestore.rules). Never returns stored secrets.
 */
export function adminRoutes(r: Router, app: AppContext) {
  const { db, config, limiter, verifier } = app;

  const user = async (ctx: Ctx) => {
    limiter.check('adm-ip:' + ctx.ip, config.rl.admin * 2);
    const u = await authenticateAdmin(ctx, verifier);
    limiter.check('adm:' + u.uid, config.rl.admin);
    return u;
  };

  /** Resolves /orgs/:orgId/devices/:deviceId → serial, after checking the caller is an Admin. */
  const orgTarget = async (ctx: Ctx, u: AdminUser) => {
    const { orgId, deviceId } = ctx.params;
    if (!safeId(orgId) || !safeId(deviceId)) throw notFound();
    const m = await requireOrgRole(db, orgId, u, ['Admin']);
    const dev = await db.get(`orgs/${orgId}/devices/${deviceId}`);
    if (!dev) throw notFound('Device not found');
    const serial = normaliseSerial(dev.data.serial);
    if (!serial) throw badRequest('The device has no valid serial number. Edit the device and set its serial first.');
    const t: AdminTarget = { serial, kind: 'org', orgId, deviceId };
    const actor: Actor = { uid: u.uid, name: m.name, ip: ctx.ip };
    return { t, actor, m };
  };
  const meTarget = async (ctx: Ctx, u: AdminUser) => {
    const serial = normaliseSerial(ctx.params.serial);
    if (!serial) throw notFound();
    const t: AdminTarget = { serial, kind: 'user', uid: u.uid };
    assertOwnedBy(await db.get(`deviceRegistry/${serial}`), t);
    return { t, actor: { uid: u.uid, name: u.email, ip: ctx.ip } as Actor };
  };

  const audit = async (t: AdminTarget, actor: Actor, action: string, desc: string) => {
    const now = app.now();
    await recordEvent(db, t.serial, action, actor, { orgId: t.orgId ?? null, deviceId: t.deviceId ?? null }, now);
    if (t.kind === 'org') await orgAudit(db, { type: 'org', orgId: t.orgId! }, { uid: actor.uid!, user: actor.name || 'Unknown', action, resource: t.deviceId!, desc }, now);
  };

  // ---- organisation devices ----
  r.get(`${BASE}/orgs/:orgId/devices/:deviceId/key-status`, async ctx => {
    const u = await user(ctx);
    const { t } = await orgTarget(ctx, u);
    const reg = await db.get(`deviceRegistry/${t.serial}`);
    if (reg) { try { assertOwnedBy(reg, t); } catch { return { body: { serial: t.serial, registered: true, status: 'owned_elsewhere' } }; } }
    return { body: await keyStatus(db, t.serial) };
  });

  r.post(`${BASE}/orgs/:orgId/devices/:deviceId/claim-code`, async ctx => {
    const u = await user(ctx);
    const { t, actor } = await orgTarget(ctx, u);
    const out = await issueClaimCode(db, config.keyPepper, t, { ttlDays: config.claimCodeTtlDays, requireKnown: config.requireKnownSerials }, actor, app.now());
    await audit(t, actor, 'Issued claim code', `Issued a device claim code for ${t.deviceId} (${t.serial})`);
    return { status: 201, body: { ok: true, serial: t.serial, ...out } };
  });

  const orgAction = (path: string, fn: (t: AdminTarget, actor: Actor) => Promise<unknown>, action: string, desc: (t: AdminTarget) => string) =>
    r.post(`${BASE}/orgs/:orgId/devices/:deviceId/${path}`, async ctx => {
      const u = await user(ctx);
      const { t, actor } = await orgTarget(ctx, u);
      await confirm(ctx);
      assertOwnedBy(await db.get(`deviceRegistry/${t.serial}`), t);
      const result = await fn(t, actor);
      await audit(t, actor, action, desc(t));
      return { body: { ok: true, serial: t.serial, ...(result && typeof result === 'object' ? result : {}) } };
    });
  orgAction('rotate-key', (t, a) => requestRotation(db, t.serial, a, app.now()), 'Requested key rotation', t => `Requested a key rotation for ${t.deviceId}`);
  orgAction('revoke', async (t, a) => ({ revoked: await revokeAll(db, t.serial, a, app.now()) }), 'Revoked device keys', t => `Revoked all keys for ${t.deviceId}; the device must be re-provisioned`);
  orgAction('disable', (t, a) => setDisabled(db, t.serial, true, a, app.now()), 'Disabled device', t => `Disabled ${t.deviceId}`);
  orgAction('enable', (t, a) => setDisabled(db, t.serial, false, a, app.now()), 'Enabled device', t => `Re-enabled ${t.deviceId}`);
  orgAction('release', (t, a) => release(db, t.serial, a, app.now()), 'Released serial', t => `Released serial ${t.serial} from ${t.deviceId}`);

  // ---- personal devices (customer portal) ----
  r.post(`${BASE}/me/devices/claim`, async ctx => {
    const u = await user(ctx);
    const body = (await readJson(ctx.req, LIMITS.small)) as { serial?: unknown; ownershipCode?: unknown };
    const serial = normaliseSerial(body?.serial);
    if (!serial) throw badRequest('Invalid serial number');
    limiter.check('claim:' + u.uid, 10);
    const out = await claimPersonal(db, config.keyPepper, serial, u.uid, typeof body.ownershipCode === 'string' ? body.ownershipCode : undefined, { ttlDays: config.claimCodeTtlDays }, app.now());
    await recordEvent(db, serial, 'claimed_personal', { uid: u.uid, ip: ctx.ip }, {}, app.now());
    return { status: 201, body: { ok: true, serial, ...out } };
  });
  r.get(`${BASE}/me/devices/:serial/key-status`, async ctx => {
    const u = await user(ctx);
    const { t } = await meTarget(ctx, u);
    return { body: await keyStatus(db, t.serial) };
  });
  r.post(`${BASE}/me/devices/:serial/claim-code`, async ctx => {
    const u = await user(ctx);
    const { t, actor } = await meTarget(ctx, u);
    const out = await issueClaimCode(db, config.keyPepper, t, { ttlDays: config.claimCodeTtlDays, requireKnown: true }, actor, app.now());
    await audit(t, actor, 'claim_code_issued', 'Personal claim code issued');
    return { status: 201, body: { ok: true, serial: t.serial, ...out } };
  });
  const meAction = (path: string, fn: (t: AdminTarget, a: Actor) => Promise<unknown>) =>
    r.post(`${BASE}/me/devices/:serial/${path}`, async ctx => {
      const u = await user(ctx);
      const { t, actor } = await meTarget(ctx, u);
      await confirm(ctx);
      const result = await fn(t, actor);
      await audit(t, actor, path, `Personal device ${path}`);
      return { body: { ok: true, serial: t.serial, ...(result && typeof result === 'object' ? result : {}) } };
    });
  meAction('rotate-key', (t, a) => requestRotation(db, t.serial, a, app.now()));
  meAction('revoke', async (t, a) => ({ revoked: await revokeAll(db, t.serial, a, app.now()) }));
  meAction('disable', (t, a) => setDisabled(db, t.serial, true, a, app.now()));
  meAction('enable', (t, a) => setDisabled(db, t.serial, false, a, app.now()));

  // ---- platform staff: register manufactured serials ----
  r.post(`${BASE}/platform/serials`, async ctx => {
    const u = await user(ctx);
    if (!u.platformAdmin) throw forbidden();
    const body = (await readJson(ctx.req, 64 * 1024)) as { serials?: unknown; ownershipCodes?: unknown };
    if (!Array.isArray(body?.serials) || body.serials.length === 0 || body.serials.length > 500) throw badRequest('serials must be an array of 1-500 serial numbers');
    const serials = body.serials.map(normaliseSerial);
    if (serials.some(s => !s)) throw badRequest('One or more serial numbers are invalid');
    const results = await registerSerials(db, config.keyPepper, [...new Set(serials as string[])], body.ownershipCodes !== false, { uid: u.uid, ip: ctx.ip }, app.now());
    return { status: 201, body: { ok: true, results } };
  });
}

/** Destructive admin actions require { "confirm": true } so a stray request cannot trigger them. */
async function confirm(ctx: Ctx) {
  const body = (await readJson(ctx.req, LIMITS.small).catch(() => null)) as { confirm?: unknown } | null;
  if (!body || body.confirm !== true) throw badRequest('Send {"confirm": true} to perform this action');
}
