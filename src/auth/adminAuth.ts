import type { Ctx } from '../http/router.js';
import { forbidden, unauthorized } from '../http/errors.js';
import type { Db } from '../db/types.js';

/** Verifies Firebase ID tokens. Injected so tests don't need Google credentials. */
export interface TokenVerifier {
  verifyIdToken(token: string): Promise<{ uid: string; email?: string; [claim: string]: unknown }>;
}
export interface AdminUser { uid: string; email?: string; platformAdmin: boolean }

export async function authenticateAdmin(ctx: Ctx, verifier: TokenVerifier): Promise<AdminUser> {
  const m = /^Bearer\s+(\S+)$/i.exec(String(ctx.req.headers['authorization'] || ''));
  if (!m) throw unauthorized();
  let t;
  try { t = await verifier.verifyIdToken(m[1]); } catch { throw unauthorized('Invalid or expired sign-in token'); }
  ctx.state.uid = t.uid;
  // Platform staff (factory registration) carry the custom claim vgPlatformAdmin=true, set with the Admin SDK.
  return { uid: t.uid, email: t.email, platformAdmin: t.vgPlatformAdmin === true };
}

export interface Membership { orgId: string; uid: string; role: 'Admin' | 'Manager' | 'Operator'; name: string; email?: string }

/** Same checks as firestore.rules isMember()/hasRole(): member doc exists and status is Active. */
export async function requireOrgRole(db: Db, orgId: string, user: AdminUser, roles: Membership['role'][]): Promise<Membership> {
  const m = await db.get(`orgs/${orgId}/members/${user.uid}`);
  if (!m || m.data.status !== 'Active' || !roles.includes(m.data.role as Membership['role'])) throw forbidden();
  return { orgId, uid: user.uid, role: m.data.role as Membership['role'], name: String(m.data.name || user.email || 'Unknown'), email: user.email };
}
