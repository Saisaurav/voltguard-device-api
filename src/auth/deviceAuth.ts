import type { Ctx } from '../http/router.js';
import { ApiError, unauthorized } from '../http/errors.js';
import type { Db, Doc } from '../db/types.js';
import { hashDeviceSecret, parseDeviceKey, safeEqualHex } from './secrets.js';
import { normaliseSerial } from '../validation/schemas.js';
import { resolveOwner, type Owner } from '../services/registry.js';

export interface DeviceIdentity {
  serial: string;
  credentialId: string;
  registry: Doc;
  owner: Owner;
}

/**
 * Authenticates a device request:
 *   X-Device-Serial: <serial>
 *   Authorization: Bearer vgk_<credentialId>_<secret>
 * Every failure returns the same 401 so callers cannot probe which part was wrong.
 */
export async function authenticateDevice(ctx: Ctx, db: Db, pepper: string, now: Date): Promise<DeviceIdentity> {
  const auth = String(ctx.req.headers['authorization'] || '');
  const serial = normaliseSerial(String(ctx.req.headers['x-device-serial'] || ''));
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  const parsed = m ? parseDeviceKey(m[1]) : null;
  if (!serial || !parsed) throw unauthorized();

  const [registry, cred] = await db.getMany([
    `deviceRegistry/${serial}`,
    `deviceRegistry/${serial}/credentials/${parsed.credentialId}`,
  ]);
  if (!registry || !cred) throw unauthorized();
  const expected = String(cred.data.keyHash || '');
  if (!safeEqualHex(hashDeviceSecret(pepper, parsed.credentialId, parsed.secret), expected)) throw unauthorized();
  if (cred.data.status !== 'active') throw unauthorized();
  // A rotated-out key stays valid only until its grace deadline.
  if (registry.data.activeCredentialId !== parsed.credentialId) {
    const graceUntil = cred.data.graceUntil instanceof Date ? cred.data.graceUntil : null;
    if (!graceUntil || graceUntil.getTime() < now.getTime()) throw unauthorized();
  }
  if (registry.data.status === 'disabled') throw new ApiError(403, 'device_disabled', 'This device has been disabled by an administrator');
  if (registry.data.status !== 'active') throw unauthorized();

  const owner = resolveOwner(registry);
  if (!owner) throw new ApiError(403, 'device_unassigned', 'This device is not assigned to an account');
  ctx.state.serial = serial;
  return { serial, credentialId: parsed.credentialId, registry, owner };
}
