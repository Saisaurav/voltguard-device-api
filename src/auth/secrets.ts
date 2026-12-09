import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Device keys: "vgk_<credentialId>_<secret>", secret = 32 random bytes (base64url).
 * Stored as HMAC-SHA256(pepper, secret). The secret is high-entropy, so a keyed fast hash is the
 * appropriate construction (a slow password hash adds latency on every request with no benefit).
 * The pepper lives only in Secret Manager; a database leak alone cannot be used to verify guesses.
 */
const B32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1 (easy to read and type on an encoder)

export function hmac(pepper: string, purpose: string, value: string): string {
  return createHmac('sha256', pepper).update(purpose + ':' + value).digest('hex');
}
export function safeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function newCredentialId(): string {
  return randomBytes(9).toString('base64url').replace(/[-_]/g, 'x');
}
export function generateDeviceKey(): { credentialId: string; secret: string; key: string; prefix: string } {
  const credentialId = newCredentialId();
  const secret = randomBytes(32).toString('base64url');
  const key = `vgk_${credentialId}_${secret}`;
  return { credentialId, secret, key, prefix: key.slice(0, 4 + credentialId.length + 5) };
}
export function parseDeviceKey(key: string): { credentialId: string; secret: string } | null {
  const m = /^vgk_([A-Za-z0-9]{12})_([A-Za-z0-9_-]{43})$/.exec(key || '');
  return m ? { credentialId: m[1], secret: m[2] } : null;
}
export const hashDeviceSecret = (pepper: string, credentialId: string, secret: string) => hmac(pepper, 'device-key:' + credentialId, secret);

/** Claim codes: 12 characters from a 32-symbol alphabet (60 bits), shown as XXXX-XXXX-XXXX, single use, expiring. */
export function generateClaimCode(): string {
  const bytes = randomBytes(12);
  let s = '';
  for (let i = 0; i < 12; i++) s += B32[bytes[i] & 31];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
export function normaliseClaimCode(code: string): string {
  return String(code || '').toUpperCase().replace(/[\s-]/g, '');
}
export const hashClaimCode = (pepper: string, serial: string, code: string) => hmac(pepper, 'claim:' + serial, normaliseClaimCode(code));
