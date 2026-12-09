import type { Db, Data, Doc, TxOps } from '../db/types.js';
import { ApiError, conflict, forbidden, notFound } from '../http/errors.js';
import { generateClaimCode, generateDeviceKey, hashClaimCode, hashDeviceSecret, safeEqualHex, normaliseClaimCode } from '../auth/secrets.js';
import { resolveOwner, type Owner } from './registry.js';

const ROTATION_GRACE_MS = 24 * 3600 * 1000;
const invalidClaim = () => new ApiError(403, 'invalid_claim', 'Serial number or claim code is not valid');

export interface Actor { uid?: string; name?: string; ip?: string }

/** Writes a new credential, revoking (or putting into grace) existing ones. Call inside a transaction. */
async function issueCredential(tx: TxOps, db: Db, pepper: string, serial: string, reg: Data, now: Date, mode: 'provision' | 'rotate', actor: Actor, existingCreds: Doc[]) {
  const k = generateDeviceKey();
  tx.create(`deviceRegistry/${serial}/credentials/${k.credentialId}`, {
    keyHash: hashDeviceSecret(pepper, k.credentialId, k.secret),
    keyPrefix: k.prefix,
    status: 'active',
    createdAt: now,
    createdBy: actor.uid ?? 'device',
    reason: mode,
    lastUsedAt: null,
  });
  for (const c of existingCreds) {
    if (c.data.status !== 'active') continue;
    if (mode === 'rotate' && c.id === reg.activeCredentialId) {
      // keep the old key valid briefly in case the device never received the new one
      tx.update(c.path, { graceUntil: new Date(now.getTime() + ROTATION_GRACE_MS), supersededAt: now });
    } else {
      tx.update(c.path, { status: 'revoked', revokedAt: now, revokedBy: actor.uid ?? 'system', revokedReason: mode === 'rotate' ? 'superseded' : 'reprovisioned' });
    }
  }
  void db;
  return k;
}

/** POST /provision. Claim codes are single use, expire, and lock after too many wrong attempts. */
export async function provision(db: Db, pepper: string, maxAttempts: number, input: { serial: string; claimCode: string; firmwareVersion: string; hardwareVersion?: string }, now: Date, ip: string) {
  const { serial } = input;
  const creds = await db.list(`deviceRegistry/${serial}/credentials`, { where: [['status', '==', 'active']] });
  const outcome = await db.runTransaction(async tx => {
    const reg = await tx.get(`deviceRegistry/${serial}`);
    if (!reg) return { error: invalidClaim() };
    const d = reg.data;
    if (d.status === 'disabled') return { error: new ApiError(403, 'device_disabled', 'This device has been disabled by an administrator') };
    const owner = resolveOwner(reg);
    if (!d.claimCodeHash || !owner) return { error: invalidClaim() };
    const attempts = typeof d.failedClaimAttempts === 'number' ? d.failedClaimAttempts : 0;
    if (attempts >= maxAttempts) return { error: new ApiError(403, 'claim_locked', 'Too many failed attempts. Ask an administrator for a new claim code.') };
    if (!normaliseClaimCode(input.claimCode) || !safeEqualHex(hashClaimCode(pepper, serial, input.claimCode), String(d.claimCodeHash))) {
      tx.update(reg.path, { failedClaimAttempts: attempts + 1, lastFailedClaimAt: now });
      return { error: invalidClaim(), failed: true };
    }
    const exp = d.claimCodeExpiresAt instanceof Date ? d.claimCodeExpiresAt : null;
    if (!exp || exp.getTime() < now.getTime()) return { error: new ApiError(403, 'claim_code_expired', 'Claim code has expired. Ask an administrator for a new one.') };

    const deviceDoc = await tx.get(owner.devicePath);
    if (owner.type === 'org' && (!deviceDoc || deviceDoc.data.serial !== serial)) return { error: invalidClaim() };

    const k = await issueCredential(tx, db, pepper, serial, d, now, 'provision', { ip }, creds);
    tx.update(reg.path, {
      status: 'active',
      activeCredentialId: k.credentialId,
      claimCodeHash: null,
      claimCodeExpiresAt: null,
      failedClaimAttempts: 0,
      claimedAt: now,
      rotationRequested: false,
      firmwareVersion: input.firmwareVersion,
      hardwareVersion: input.hardwareVersion ?? d.hardwareVersion ?? null,
      lastSeenAt: now,
    });
    const devPatch: Data = { serial, firmware: input.firmwareVersion, provisionedAt: now };
    if (input.hardwareVersion) devPatch.hardwareVersion = input.hardwareVersion;
    if (owner.type === 'user' && !deviceDoc) Object.assign(devPatch, { name: serial, registeredAt: now, battery: null, lastSyncAt: null, pendingRecords: 0 });
    tx.set(owner.devicePath, devPatch, { merge: true });
    return { key: k, owner, registry: { ...d, activeCredentialId: k.credentialId, rotationRequested: false, firmwareVersion: input.firmwareVersion } };
  });
  if ('error' in outcome && outcome.error) throw outcome.error;
  return outcome as { key: ReturnType<typeof generateDeviceKey>; owner: Owner; registry: Data };
}

/** Device-initiated rotation (POST /key/rotate). The old key keeps working for 24 h. */
export async function rotateByDevice(db: Db, pepper: string, serial: string, currentCredentialId: string, now: Date) {
  const creds = await db.list(`deviceRegistry/${serial}/credentials`, { where: [['status', '==', 'active']] });
  return db.runTransaction(async tx => {
    const reg = await tx.get(`deviceRegistry/${serial}`);
    if (!reg || reg.data.status !== 'active') throw new ApiError(401, 'unauthorized', 'Missing or invalid credentials');
    if (reg.data.activeCredentialId !== currentCredentialId) throw new ApiError(409, 'key_already_rotated', 'Use the most recent device key to rotate');
    const k = await issueCredential(tx, db, pepper, serial, reg.data, now, 'rotate', {}, creds);
    tx.update(reg.path, { activeCredentialId: k.credentialId, rotationRequested: false, lastRotatedAt: now });
    return k;
  });
}

/* ------------------------- admin operations ------------------------- */

export interface AdminTarget { serial: string; kind: 'org' | 'user'; orgId?: string; deviceId?: string; uid?: string }

/** Issues a claim code for an org device. Prevents one serial being claimed by two owners. */
export async function issueClaimCode(db: Db, pepper: string, t: AdminTarget, opts: { ttlDays: number; requireKnown: boolean }, actor: Actor, now: Date) {
  const code = generateClaimCode();
  const expiresAt = new Date(now.getTime() + opts.ttlDays * 86_400_000);
  await db.runTransaction(async tx => {
    const reg = await tx.get(`deviceRegistry/${t.serial}`);
    const d = reg?.data || {};
    if (!reg && opts.requireKnown) throw notFound('This serial number is not in the VoltGuard registry');
    const owner = reg ? resolveOwner(reg) : null;
    if (owner) {
      const same = t.kind === 'org'
        ? owner.type === 'org' && owner.orgId === t.orgId && owner.deviceId === t.deviceId
        : owner.type === 'user' && owner.uid === t.uid;
      if (!same) throw conflict('serial_in_use', 'This serial number is already registered to another device or account');
    }
    const ownerFields: Data = t.kind === 'org'
      ? { ownerType: 'org', orgId: t.orgId, orgDeviceId: t.deviceId, ownerUid: null }
      : { ownerType: 'user', ownerUid: t.uid, orgId: null, orgDeviceId: null };
    tx.set(`deviceRegistry/${t.serial}`, {
      ...ownerFields,
      status: d.status === 'active' || d.status === 'disabled' ? d.status : 'unclaimed',
      claimCodeHash: hashClaimCode(pepper, t.serial, code),
      claimCodeExpiresAt: expiresAt,
      claimCodeIssuedBy: actor.uid ?? null,
      claimCodeIssuedAt: now,
      failedClaimAttempts: 0,
      ...(reg ? {} : { createdAt: now, registeredAt: now }),
    }, { merge: true });
  });
  return { claimCode: code, expiresAt: expiresAt.toISOString() };
}

/** Personal claim: the serial must be pre-registered (manufactured) and unowned, or a legacy registration by the same user. */
export async function claimPersonal(db: Db, pepper: string, serial: string, uid: string, ownershipCode: string | undefined, opts: { ttlDays: number }, now: Date) {
  const reg = await db.get(`deviceRegistry/${serial}`);
  if (!reg) throw new ApiError(403, 'invalid_claim', 'Serial number or ownership code is not valid');
  const owner = resolveOwner(reg);
  if (owner && !(owner.type === 'user' && owner.uid === uid)) throw new ApiError(403, 'invalid_claim', 'Serial number or ownership code is not valid');
  if (!owner) {
    const h = reg.data.ownershipCodeHash;
    if (typeof h === 'string' && h) {
      if (!ownershipCode || !safeEqualHex(hashClaimCode(pepper, serial, ownershipCode), h)) throw new ApiError(403, 'invalid_claim', 'Serial number or ownership code is not valid');
    }
  }
  const res = await issueClaimCode(db, pepper, { serial, kind: 'user', uid }, { ttlDays: opts.ttlDays, requireKnown: true }, { uid }, now);
  await db.set(`users/${uid}/devices/${serial}`, { name: serial, registeredAt: now }, { merge: true });
  await db.update(`deviceRegistry/${serial}`, { ownershipCodeHash: null, registeredAt: now });
  return res;
}

export async function requestRotation(db: Db, serial: string, actor: Actor, now: Date) {
  const reg = await db.get(`deviceRegistry/${serial}`);
  if (!reg || !reg.data.activeCredentialId) throw conflict('not_provisioned', 'The device has no active key yet');
  await db.update(reg.path, { rotationRequested: true, rotationRequestedAt: now, rotationRequestedBy: actor.uid ?? null });
}

/** Revokes every key immediately. The device must be re-provisioned with a new claim code. */
export async function revokeAll(db: Db, serial: string, actor: Actor, now: Date, reason = 'revoked') {
  const creds = await db.list(`deviceRegistry/${serial}/credentials`, { where: [['status', '==', 'active']] });
  await db.runTransaction(async tx => {
    const reg = await tx.get(`deviceRegistry/${serial}`);
    if (!reg) throw notFound();
    for (const c of creds) tx.update(c.path, { status: 'revoked', revokedAt: now, revokedBy: actor.uid ?? null, revokedReason: reason });
    tx.update(reg.path, { activeCredentialId: null, status: reg.data.status === 'disabled' ? 'disabled' : 'revoked', rotationRequested: false, claimCodeHash: null, claimCodeExpiresAt: null });
  });
  return creds.length;
}

export async function setDisabled(db: Db, serial: string, disabled: boolean, actor: Actor, now: Date) {
  await db.runTransaction(async tx => {
    const reg = await tx.get(`deviceRegistry/${serial}`);
    if (!reg) throw notFound();
    const status = disabled ? 'disabled' : reg.data.activeCredentialId ? 'active' : 'unclaimed';
    tx.update(reg.path, { status, [disabled ? 'disabledAt' : 'enabledAt']: now, [disabled ? 'disabledBy' : 'enabledBy']: actor.uid ?? null });
  });
}

/** Releases a serial from its owner (e.g. device returned or transferred): revokes keys and clears ownership. */
export async function release(db: Db, serial: string, actor: Actor, now: Date) {
  await revokeAll(db, serial, actor, now, 'released');
  await db.update(`deviceRegistry/${serial}`, { ownerType: null, ownerUid: null, orgId: null, orgDeviceId: null, status: 'unclaimed', releasedAt: now, releasedBy: actor.uid ?? null });
}

/** Non-secret status for the dashboard (the registry itself is unreadable from browsers). */
export async function keyStatus(db: Db, serial: string) {
  const [reg, creds] = await Promise.all([db.get(`deviceRegistry/${serial}`), db.list(`deviceRegistry/${serial}/credentials`)]);
  if (!reg) return { serial, registered: false };
  const d = reg.data;
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : null);
  return {
    serial,
    registered: true,
    status: d.status ?? (d.ownerUid ? 'legacy' : 'unclaimed'),
    claimCodePending: !!d.claimCodeHash && d.claimCodeExpiresAt instanceof Date && (d.claimCodeExpiresAt as Date).getTime() > Date.now(),
    claimCodeExpiresAt: iso(d.claimCodeExpiresAt),
    claimedAt: iso(d.claimedAt),
    lastSeenAt: iso(d.lastSeenAt),
    firmwareVersion: d.firmwareVersion ?? null,
    hardwareVersion: d.hardwareVersion ?? null,
    rotationRequested: d.rotationRequested === true,
    credentials: creds
      .map(c => ({ id: c.id, prefix: c.data.keyPrefix, status: c.data.status, current: c.id === d.activeCredentialId, createdAt: iso(c.data.createdAt), lastUsedAt: iso(c.data.lastUsedAt), revokedAt: iso(c.data.revokedAt), graceUntil: iso(c.data.graceUntil) }))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
  };
}

/** Platform staff: pre-register manufactured serials. Returns one-time ownership codes for the box label. */
export async function registerSerials(db: Db, pepper: string, serials: string[], withOwnershipCodes: boolean, actor: Actor, now: Date) {
  const out: Array<{ serial: string; status: 'created' | 'exists'; ownershipCode?: string }> = [];
  for (const serial of serials) {
    const code = withOwnershipCodes ? generateClaimCode() : undefined;
    try {
      await db.create(`deviceRegistry/${serial}`, {
        status: 'unclaimed', ownerType: null, ownerUid: null, orgId: null, orgDeviceId: null,
        ownershipCodeHash: code ? hashClaimCode(pepper, serial, code) : null,
        createdAt: now, createdBy: actor.uid ?? null, manufactured: true,
      });
      out.push({ serial, status: 'created', ...(code ? { ownershipCode: code } : {}) });
    } catch {
      out.push({ serial, status: 'exists' });
    }
  }
  return out;
}

export function assertOwnedBy(reg: Doc | null, t: AdminTarget) {
  const o = reg ? resolveOwner(reg) : null;
  const ok = o && (t.kind === 'org' ? o.type === 'org' && o.orgId === t.orgId && o.deviceId === t.deviceId : o.type === 'user' && o.uid === t.uid);
  if (!ok) throw forbidden('This device is not registered to you');
}
