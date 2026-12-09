import { z } from 'zod';

/**
 * Tolerant validation. Known fields are type-checked; unknown fields are never a reason to reject
 * a request. Unknown record fields are moved into `extra` so newer firmware keeps working.
 */
export const SERIAL_RE = /^[A-Z0-9][A-Z0-9-]{2,39}$/;
export const LOC_CODE_RE = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;
export const LOCATION_TYPES = ['division', 'line', 'pole', 'machine', 'fence', 'location', 'other'] as const;

export function normaliseSerial(s: unknown): string | null {
  const v = String(s ?? '').trim().toUpperCase();
  return SERIAL_RE.test(v) ? v : null;
}
export function normaliseLocCode(s: unknown): string | null {
  const v = String(s ?? '').trim().toUpperCase();
  return LOC_CODE_RE.test(v) ? v : null;
}

const version = z.string().trim().min(1).max(32).regex(/^[0-9A-Za-z.+_-]+$/, 'invalid version string');
const finite = z.number().finite();

/** Accepts ISO-8601 strings, or Unix epoch in seconds or milliseconds. */
export const timestampSchema = z.union([z.string(), z.number()]).transform((v, ctx) => {
  let ms: number;
  if (typeof v === 'number') ms = v < 1e11 ? v * 1000 : v;
  else ms = /^\d+$/.test(v) ? (Number(v) < 1e11 ? Number(v) * 1000 : Number(v)) : Date.parse(v);
  if (!Number.isFinite(ms) || ms < Date.UTC(2000, 0, 1) || ms > Date.UTC(2100, 0, 1)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid timestamp' });
    return z.NEVER;
  }
  return new Date(Math.round(ms));
});

export const provisionSchema = z.object({
  serial: z.string(),
  claimCode: z.string().min(8).max(32),
  firmwareVersion: version,
  hardwareVersion: version.optional(),
}).passthrough();

export const clockSchema = z.object({
  synced: z.boolean().optional(),
  source: z.string().max(32).optional(),
  driftMs: finite.optional(),
}).passthrough();

export const deviceInfoSchema = z.object({
  serial: z.string().optional(),
  firmwareVersion: version.optional(),
  hardwareVersion: version.optional(),
  battery: finite.min(0).max(100).optional(),
  storage: finite.min(0).max(100).optional(),
  deviceStatus: z.string().max(64).optional(),
  timestamp: timestampSchema.optional(),
  clock: clockSchema.optional(),
  locListVer: z.number().int().min(0).optional(),
  pendingRecords: z.number().int().min(0).optional(),
}).passthrough();

export const RECORD_KNOWN = ['seq', 'timestamp', 'baseline', 'raw', 'adjusted', 'peak', 'mode', 'samples', 'unstable', 'timeUncertain', 'locCode', 'locListVer', 'extra', 'battery', 'firmware'] as const;

export const recordSchema = z.object({
  seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  timestamp: timestampSchema,
  baseline: finite.optional(),
  raw: finite,
  adjusted: finite,
  peak: finite.optional(),
  mode: z.string().max(32).optional(),
  samples: z.number().int().min(0).max(1_000_000).optional(),
  unstable: z.boolean().optional(),
  timeUncertain: z.boolean().optional(),
  locCode: z.string().max(64).nullable().optional(),
  locListVer: z.number().int().min(0).nullable().optional(),
  extra: z.record(z.unknown()).optional(),
  battery: finite.min(0).max(100).optional(),
  firmware: version.optional(),
}).passthrough();
export type ParsedRecord = z.infer<typeof recordSchema>;

export const MAX_RECORDS_PER_SYNC = 100;
export const syncEnvelopeSchema = z.object({
  syncId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  device: z.record(z.unknown()).optional(), // validated separately with deviceInfoSchema
  records: z.array(z.unknown()).max(MAX_RECORDS_PER_SYNC, `at most ${MAX_RECORDS_PER_SYNC} records per sync`).default([]),
}).passthrough();

export const logsSchema = z.object({
  entries: z.array(z.object({
    timestamp: timestampSchema.optional(),
    level: z.enum(['debug', 'info', 'warn', 'error', 'fatal']).default('info'),
    event: z.string().min(1).max(64),
    message: z.string().max(1000).optional(),
    data: z.record(z.unknown()).optional(),
  }).passthrough()).min(1).max(50),
}).passthrough();

export const rotateRequestSchema = z.object({ confirm: z.literal(true) }).passthrough();

/** Size limits for JSON (UTF-8) bodies. */
export const LIMITS = { sync: 256 * 1024, logs: 64 * 1024, small: 8 * 1024 };

/** Limits and cleans an arbitrary JSON value stored in `extra` (depth, keys, string length). */
export function sanitiseExtra(v: unknown, depth = 0): unknown {
  if (v == null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return v.length > 1000 ? v.slice(0, 1000) : v;
  if (depth >= 4) return null;
  if (Array.isArray(v)) return v.slice(0, 50).map(x => sanitiseExtra(x, depth + 1));
  if (typeof v === 'object') {
    const o: Record<string, unknown> = {};
    let n = 0;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (n++ >= 50) break;
      const key = k.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || '_';
      if (key.startsWith('__')) continue;
      o[key] = sanitiseExtra(x, depth + 1);
    }
    return o;
  }
  return null;
}

export function zodDetails(e: z.ZodError) {
  return e.issues.slice(0, 20).map(i => ({ path: i.path.join('.'), message: i.message }));
}
