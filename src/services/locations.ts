import { createHash } from 'node:crypto';
import type { Db, Data } from '../db/types.js';
import type { Owner } from './registry.js';
import { normaliseLocCode } from '../validation/schemas.js';

export interface LocationOut {
  code: string;
  name: string;
  type: string;
  parentCode: string | null;
  /** false for ancestors that are included only so the device can show the hierarchy. */
  selectable: boolean;
}
export interface LocationScope {
  version: number;
  locations: LocationOut[];
  permitted: Set<string>;
  all: Map<string, Data>;
  aliases: Map<string, string>;
  thresholds: { default: number; byType: Record<string, number> };
  rootData: Data;
  etag: string;
}

export const DEFAULT_THRESHOLD = 300; // same value as HIGH_ADJ in the dashboard's data.js

export function thresholdsFrom(settings: unknown): LocationScope['thresholds'] {
  const t = (settings && typeof settings === 'object' ? (settings as Data).locationThresholds : null) as Data | null;
  const def = typeof t?.default === 'number' && t.default > 0 ? t.default : DEFAULT_THRESHOLD;
  const byType: Record<string, number> = {};
  if (t?.byType && typeof t.byType === 'object') {
    for (const [k, v] of Object.entries(t.byType as Data)) if (typeof v === 'number' && v > 0) byType[k] = v;
  }
  return { default: def, byType };
}

/**
 * Builds the list of locations a device may use:
 *  - org device: every active location in the subtree of each assignment (division, line or single
 *    location), plus their ancestors marked selectable:false. No assignments → empty list.
 *  - personal device: every active location the user has defined (usually none).
 */
export async function loadLocationScope(db: Db, owner: Owner): Promise<LocationScope> {
  const [rootDoc, locDocs, aliasDocs, assignDocs] = await Promise.all([
    db.get(owner.root),
    db.list(`${owner.root}/locations`),
    db.list(`${owner.root}/locationAliases`),
    owner.type === 'org' ? db.list(`${owner.devicePath}/assignments`) : Promise.resolve([]),
  ]);
  const rootData = rootDoc?.data || {};
  const version = typeof rootData.locationVersion === 'number' ? rootData.locationVersion : 0;

  const all = new Map<string, Data>();
  const children = new Map<string, string[]>();
  for (const d of locDocs) {
    const code = normaliseLocCode(d.data.code ?? d.id);
    if (!code || code !== d.id) continue; // doc ID is the code; ignore malformed docs
    all.set(code, d.data);
  }
  for (const [code, d] of all) {
    const p = typeof d.parentCode === 'string' ? d.parentCode : null;
    if (p && all.has(p)) children.set(p, [...(children.get(p) || []), code]);
  }
  const isActive = (c: string) => all.get(c)?.active !== false;

  const permitted = new Set<string>();
  const walk = (code: string, seen: Set<string>) => {
    if (seen.has(code) || !all.has(code)) return;
    seen.add(code);
    if (!isActive(code)) return; // an inactive parent hides its subtree
    permitted.add(code);
    for (const c of children.get(code) || []) walk(c, seen);
  };
  if (owner.type === 'user') {
    for (const code of all.keys()) if (isActive(code)) permitted.add(code);
  } else {
    for (const a of assignDocs) {
      const code = normaliseLocCode(a.data.code);
      if (code) walk(code, new Set());
    }
  }
  const ancestors = new Set<string>();
  for (const code of permitted) {
    let p = all.get(code)?.parentCode as string | null | undefined;
    const seen = new Set<string>([code]);
    while (p && all.has(p) && !seen.has(p)) {
      seen.add(p);
      if (!permitted.has(p)) ancestors.add(p);
      p = all.get(p)?.parentCode as string | null | undefined;
    }
  }
  const locations: LocationOut[] = [...permitted, ...ancestors].sort().map(code => {
    const d = all.get(code)!;
    const parent = typeof d.parentCode === 'string' && all.has(d.parentCode) ? d.parentCode : null;
    return { code, name: String(d.name ?? code).slice(0, 64), type: String(d.type ?? 'location'), parentCode: parent, selectable: permitted.has(code) };
  });
  const aliases = new Map<string, string>();
  for (const a of aliasDocs) {
    const target = normaliseLocCode(a.data.targetCode);
    if (target) aliases.set(a.id, target);
  }
  const hash = createHash('sha256').update(JSON.stringify({ version, locations })).digest('base64url').slice(0, 22);
  return { version, locations, permitted, all, aliases, thresholds: thresholdsFrom(rootData.settings), rootData, etag: `W/"${version}-${hash}"` };
}

export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const strip = (s: string) => s.trim().replace(/^W\//, '');
  return header.split(',').some(t => t.trim() === '*' || strip(t) === strip(etag));
}

export type LocStatus = 'matched' | 'missing' | 'unknown' | 'stale' | 'inactive' | 'unassigned';

/** Classifies a reading's location code. Unmatched readings are still stored, never dropped. */
export function classifyLocation(scope: LocationScope, rawCode: unknown, locListVer: number | null | undefined): {
  locCode: string | null; locStatus: LocStatus; resolvedLocCode: string | null; via?: 'alias';
} {
  if (rawCode == null || rawCode === '') return { locCode: null, locStatus: 'missing', resolvedLocCode: null };
  const code = normaliseLocCode(rawCode);
  if (!code) return { locCode: String(rawCode).slice(0, 64), locStatus: 'unknown', resolvedLocCode: null };
  if (scope.permitted.has(code)) return { locCode: code, locStatus: 'matched', resolvedLocCode: code };
  const target = scope.aliases.get(code);
  if (target && scope.permitted.has(target)) return { locCode: code, locStatus: 'matched', resolvedLocCode: target, via: 'alias' };
  const known = scope.all.get(code);
  if (known) return { locCode: code, locStatus: known.active === false ? 'inactive' : 'unassigned', resolvedLocCode: null };
  if (typeof locListVer === 'number' && locListVer < scope.version) return { locCode: code, locStatus: 'stale', resolvedLocCode: null };
  return { locCode: code, locStatus: 'unknown', resolvedLocCode: null };
}
