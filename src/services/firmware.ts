import type { Db, Data } from '../db/types.js';
import type { Owner } from './registry.js';

/** Signs a short-lived download URL for a Storage object (V4 signed URL). Injected for tests. */
export interface UrlSigner { sign(storagePath: string, ttlSec: number): Promise<string> }

/** Compares dotted numeric versions ("1.4.10" > "1.4.2"). Non-numeric suffixes compare as strings. */
export function compareVersions(a: string, b: string): number {
  const pa = String(a).split(/[.+-]/), pb = String(b).split(/[.+-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0', y = pb[i] ?? '0';
    const nx = /^\d+$/.test(x) ? Number(x) : NaN, ny = /^\d+$/.test(y) ? Number(y) : NaN;
    if (!Number.isNaN(nx) && !Number.isNaN(ny)) { if (nx !== ny) return nx < ny ? -1 : 1; }
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const SHA256_RE = /^[a-f0-9]{64}$/;

/**
 * Firmware manifest.
 *  - Target version: orgs/{orgId}.firmware.current (the existing dashboard field) for org devices,
 *    otherwise config/firmware.latest (platform default, also used for personal devices).
 *  - Release metadata: firmwareReleases/{version} { sha256, signature, signatureAlg, keyId, size,
 *    storagePath | url, mandatoryBelow?, notes?, releasedAt }.
 * A release with no SHA-256 or no signature is never offered. The device must verify the signature
 * with its embedded public key before flashing; the server does not make firmware "trusted".
 */
export async function firmwareManifest(db: Db, owner: Owner, deviceDoc: Data | null, reportedVersion: string | null, signer: UrlSigner | null, ttlSec: number, now: Date) {
  const [rootDoc, platform] = await Promise.all([db.get(owner.root), db.get('config/firmware')]);
  const orgFw = owner.type === 'org' ? ((rootDoc?.data.firmware as Data | undefined)?.current as string | undefined) : undefined;
  const latest = (orgFw || (platform?.data.latest as string | undefined) || null) as string | null;
  const current = reportedVersion || (deviceDoc?.firmware as string | undefined) || null;

  const base = { currentVersion: current, latestVersion: latest, updateAvailable: false, required: false, download: null as null | Data, blockedReason: null as string | null, serverTime: now.toISOString() };
  if (!latest) return base;
  const newer = !current || compareVersions(latest, current) > 0;
  if (!newer) return base;

  const rel = await db.get(`firmwareReleases/${latest}`);
  if (!rel) return { ...base, blockedReason: 'release_metadata_missing' };
  const r = rel.data;
  if (typeof r.sha256 !== 'string' || !SHA256_RE.test(r.sha256) || typeof r.signature !== 'string' || !r.signature) {
    return { ...base, blockedReason: 'release_unsigned' };
  }
  let url: string | null = null;
  let expiresAt: string | null = null;
  if (typeof r.storagePath === 'string' && r.storagePath && signer) {
    url = await signer.sign(r.storagePath, ttlSec);
    expiresAt = new Date(now.getTime() + ttlSec * 1000).toISOString();
  } else if (typeof r.url === 'string' && /^https:\/\//.test(r.url)) {
    url = r.url;
  }
  if (!url) return { ...base, blockedReason: 'download_unavailable' };

  const mandatory = typeof r.mandatoryBelow === 'string' && current ? compareVersions(current, r.mandatoryBelow) < 0 : false;
  return {
    ...base,
    updateAvailable: true,
    required: mandatory || deviceDoc?.fwRequested === true,
    download: {
      version: latest,
      url,
      expiresAt,
      size: typeof r.size === 'number' ? r.size : null,
      sha256: r.sha256,
      signature: r.signature,
      signatureAlg: (r.signatureAlg as string) || 'ed25519',
      keyId: (r.keyId as string) || null,
      notes: typeof r.notes === 'string' ? r.notes.slice(0, 2000) : null,
    },
  };
}
