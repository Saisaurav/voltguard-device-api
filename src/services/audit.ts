import type { Db } from '../db/types.js';
import type { Owner } from './registry.js';

/**
 * Two audit trails:
 *  - deviceRegistry/{serial}/events: every security-relevant device event (server-only).
 *  - orgs/{orgId}/audit: the dashboard's existing audit log (same fields the Audit Log page reads).
 */
export async function recordEvent(db: Db, serial: string, event: string, by: { uid?: string; name?: string; ip?: string } = {}, details: Record<string, unknown> = {}, now = new Date()) {
  await db.create(`deviceRegistry/${serial}/events/${db.newId()}`, { event, at: now, byUid: by.uid ?? null, byName: by.name ?? null, ip: by.ip ?? null, details });
}

export async function orgAudit(db: Db, owner: Owner | { type: 'org'; orgId: string }, entry: { uid: string; user: string; action: string; resource: string; desc: string }, now = new Date()) {
  if (owner.type !== 'org') return;
  await db.create(`orgs/${owner.orgId}/audit/${db.newId()}`, { t: now, cat: 'Device', source: 'device-api', ...entry });
}
