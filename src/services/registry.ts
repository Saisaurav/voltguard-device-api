import type { Doc } from '../db/types.js';

/** Where a device's data lives. Org devices: orgs/{orgId}/…; personal devices: users/{uid}/… */
export type Owner =
  | { type: 'org'; orgId: string; deviceId: string; root: string; devicePath: string }
  | { type: 'user'; uid: string; deviceId: string; root: string; devicePath: string };

/**
 * Resolves ownership from deviceRegistry/{serial} only. The request body is never trusted for this,
 * so a device cannot choose an orgId. Legacy docs ({ ownerUid, registeredAt }) are personal devices.
 */
export function resolveOwner(registry: Doc): Owner | null {
  const d = registry.data;
  const serial = registry.id;
  const type = d.ownerType || (d.ownerUid ? 'user' : null);
  if (type === 'org' && typeof d.orgId === 'string' && d.orgId && typeof d.orgDeviceId === 'string' && d.orgDeviceId) {
    const root = `orgs/${d.orgId}`;
    return { type: 'org', orgId: d.orgId, deviceId: d.orgDeviceId, root, devicePath: `${root}/devices/${d.orgDeviceId}` };
  }
  if (type === 'user' && typeof d.ownerUid === 'string' && d.ownerUid) {
    const root = `users/${d.ownerUid}`;
    return { type: 'user', uid: d.ownerUid, deviceId: serial, root, devicePath: `${root}/devices/${serial}` };
  }
  return null;
}

export function ownerSummary(o: Owner) {
  return o.type === 'org' ? { ownerType: 'org' as const, orgId: o.orgId, deviceId: o.deviceId } : { ownerType: 'personal' as const, orgId: null, deviceId: o.deviceId };
}
