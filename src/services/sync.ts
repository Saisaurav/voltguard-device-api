import type { Db, Data } from '../db/types.js';
import { AlreadyExistsError } from '../db/types.js';
import type { DeviceIdentity } from '../auth/deviceAuth.js';
import { badRequest } from '../http/errors.js';
import { RECORD_KNOWN, recordSchema, sanitiseExtra, syncEnvelopeSchema, zodDetails, deviceInfoSchema } from '../validation/schemas.js';
import { classifyLocation, loadLocationScope, type LocationScope, type LocStatus } from './locations.js';

export interface Rejection { index: number; seq: number | null; code: string; message: string; details?: unknown }

const KNOWN = new Set<string>(RECORD_KNOWN);
const FUTURE_TOLERANCE_MS = 24 * 3600 * 1000;

function thresholdFor(scope: LocationScope, code: string | null): number {
  const type = code ? String(scope.all.get(code)?.type ?? '') : '';
  return scope.thresholds.byType[type] ?? scope.thresholds.default;
}
const sameReading = (a: Data, b: Data) =>
  (a.timestamp instanceof Date ? a.timestamp.getTime() : a.timestamp) === (b.timestamp instanceof Date ? b.timestamp.getTime() : b.timestamp)
  && a.raw === b.raw && a.adjusted === b.adjusted;

/**
 * POST /sync. Idempotency key is (serial, seq): record doc ID = "{serial}_{seq}", written with
 * create(), so a retry can never produce a second copy. Each record succeeds or fails on its own.
 */
export async function handleSync(db: Db, id: DeviceIdentity, body: unknown, now: Date) {
  // Accept { device:{…}, records:[…] } or the device fields flattened at the top level.
  const env = syncEnvelopeSchema.safeParse(body);
  if (!env.success) throw badRequest('Invalid sync envelope', zodDetails(env.error));
  const top = env.data as Data;
  const devParsed = deviceInfoSchema.safeParse(top.device ?? Object.fromEntries(Object.entries(top).filter(([k]) => k !== 'records' && k !== 'syncId')));
  if (!devParsed.success) throw badRequest('Invalid device information', zodDetails(devParsed.error));
  const dev = devParsed.data as Data & { serial?: string; clock?: Data };
  if (dev.serial && String(dev.serial).toUpperCase() !== id.serial) throw badRequest('Body serial does not match the authenticated device');

  const { owner, serial } = id;
  const deviceDoc = await db.get(owner.devicePath);
  if (owner.type === 'org' && !deviceDoc) {
    // Never drop readings: the device keeps them and retries once the dashboard entry exists again.
    const e = badRequest('This device is no longer registered in its organisation');
    e.status = 409; e.code = 'device_record_missing';
    throw e;
  }
  const scope = await loadLocationScope(db, owner);
  const syncId = db.newId();
  const clockOk = dev.clock && typeof dev.clock.synced === 'boolean' ? (dev.clock.synced as boolean) : null;

  const rejected: Rejection[] = [];
  const toWrite: Array<{ seq: number; path: string; data: Data }> = [];
  const seenSeq = new Map<number, Data>();
  const rawRecords = env.data.records as unknown[];

  rawRecords.forEach((raw, index) => {
    const seqGuess = raw && typeof raw === 'object' && Number.isInteger((raw as Data).seq) ? ((raw as Data).seq as number) : null;
    const p = recordSchema.safeParse(raw);
    if (!p.success) { rejected.push({ index, seq: seqGuess, code: 'invalid_record', message: 'Record failed validation', details: zodDetails(p.error) }); return; }
    const r = p.data as Data & { seq: number; timestamp: Date; raw: number; adjusted: number };

    // unknown fields from newer firmware are preserved in `extra`
    const extra: Data = { ...((sanitiseExtra(r.extra ?? {}) as Data) || {}) };
    for (const [k, v] of Object.entries(r)) if (!KNOWN.has(k)) { const key = k.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64); if (!(key in extra) && !key.startsWith('__')) extra[key] = sanitiseExtra(v); }

    const loc = classifyLocation(scope, r.locCode, (r.locListVer as number | null | undefined) ?? (dev.locListVer as number | undefined));
    let timeUncertain = r.timeUncertain === true || clockOk === false;
    if (r.timestamp.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) timeUncertain = true;

    const data: Data = {
      deviceId: owner.deviceId,
      serial,
      seq: r.seq,
      timestamp: r.timestamp,
      baseline: r.baseline ?? null,
      raw: r.raw,
      adjusted: r.adjusted,
      peak: r.peak ?? null,
      mode: r.mode ?? 'Standard',
      samples: r.samples ?? null,
      battery: (r.battery as number | undefined) ?? (dev.battery as number | undefined) ?? null,
      firmware: (r.firmware as string | undefined) ?? (dev.firmwareVersion as string | undefined) ?? null,
      unstable: r.unstable === true,
      timeUncertain,
      locCode: loc.locCode,
      locListVer: (r.locListVer as number | null | undefined) ?? null,
      locStatus: loc.locStatus,
      resolvedLocCode: loc.resolvedLocCode,
      locResolvedVia: loc.via ?? null,
      unusual: loc.locStatus === 'matched' ? r.adjusted >= thresholdFor(scope, loc.resolvedLocCode) : r.adjusted >= scope.thresholds.default,
      extra,
      review: 'unreviewed',
      note: '',
      reviewedBy: null,
      reviewedByUid: null,
      reviewedAt: null,
      receivedAt: now,
      syncId,
    };
    const prev = seenSeq.get(r.seq);
    if (prev) {
      if (!sameReading(prev, data)) rejected.push({ index, seq: r.seq, code: 'seq_conflict', message: 'Same seq sent twice in one batch with different values' });
      return; // identical duplicate within the batch: acknowledged once
    }
    seenSeq.set(r.seq, data);
    toWrite.push({ seq: r.seq, path: `${owner.root}/records/${serial}_${r.seq}`, data });
  });

  const ack: number[] = [], duplicates: number[] = [], flagged: Array<{ seq: number; locStatus: LocStatus }> = [];
  const created: Data[] = [];
  await Promise.all(toWrite.map(async w => {
    try {
      await db.create(w.path, w.data);
      ack.push(w.seq); created.push(w.data);
      if (w.data.locStatus !== 'matched') flagged.push({ seq: w.seq, locStatus: w.data.locStatus as LocStatus });
    } catch (e) {
      if (!(e instanceof AlreadyExistsError)) throw e;
      const existing = await db.get(w.path);
      if (existing && sameReading(existing.data, w.data)) { ack.push(w.seq); duplicates.push(w.seq); }
      else rejected.push({ index: rawRecords.findIndex(x => (x as Data)?.seq === w.seq), seq: w.seq, code: 'seq_conflict', message: 'A different reading with this seq is already stored. Do not reuse sequence numbers.' });
    }
  }));
  ack.sort((a, b) => a - b); duplicates.sort((a, b) => a - b); flagged.sort((a, b) => a.seq - b.seq);

  await updateLocationStats(db, owner.root, created, now);

  // device status (battery/firmware/storage/lastSyncAt), even for a status-only sync with no records
  const lastTs = created.reduce<Date | null>((m, r) => (!m || (r.timestamp as Date) > m ? (r.timestamp as Date) : m), null);
  const devPatch: Data = { lastSyncAt: now, lastSyncId: syncId };
  if (typeof dev.battery === 'number') devPatch.battery = Math.round(dev.battery as number);
  if (dev.firmwareVersion) devPatch.firmware = dev.firmwareVersion;
  if (dev.hardwareVersion) devPatch.hardwareVersion = dev.hardwareVersion;
  if (typeof dev.storage === 'number') devPatch.storage = Math.round(dev.storage as number);
  if (dev.deviceStatus) devPatch.deviceStatus = dev.deviceStatus;
  if (clockOk !== null) devPatch.clockOk = clockOk;
  if (typeof dev.locListVer === 'number') devPatch.locListVer = dev.locListVer;
  if (typeof dev.pendingRecords === 'number') devPatch.pendingRecords = dev.pendingRecords;
  if (lastTs) devPatch.lastReadingAt = lastTs;
  await db.set(owner.devicePath, devPatch, { merge: true });

  const regPatch: Data = { lastSeenAt: now };
  if (dev.firmwareVersion) regPatch.firmwareVersion = dev.firmwareVersion;
  if (dev.hardwareVersion) regPatch.hardwareVersion = dev.hardwareVersion;
  await db.update(`deviceRegistry/${serial}`, regPatch);
  await db.update(`deviceRegistry/${serial}/credentials/${id.credentialId}`, { lastUsedAt: now });

  const deviceExtra: Data = {};
  for (const [k, v] of Object.entries(dev)) if (!['serial', 'firmwareVersion', 'hardwareVersion', 'battery', 'storage', 'deviceStatus', 'timestamp', 'clock', 'locListVer', 'pendingRecords'].includes(k)) deviceExtra[k] = v;
  await db.create(`${owner.root}/syncs/${syncId}`, {
    deviceId: owner.deviceId,
    serial,
    at: now,
    records: ack.length - duplicates.length, // existing field: number of new readings stored
    ok: rejected.length === 0,
    received: rawRecords.length,
    accepted: ack.length - duplicates.length,
    duplicates: duplicates.length,
    rejected: rejected.length,
    flagged: flagged.length,
    rejections: rejected.slice(0, 20).map(r => ({ index: r.index, seq: r.seq, code: r.code })),
    clientSyncId: (top.syncId as string | undefined) ?? null,
    firmwareVersion: dev.firmwareVersion ?? null,
    battery: dev.battery ?? null,
    storage: dev.storage ?? null,
    clockOk,
    deviceTime: dev.timestamp ?? null,
    deviceExtra: sanitiseExtra(deviceExtra),
  });

  const reported = typeof dev.locListVer === 'number' ? (dev.locListVer as number)
    : created.length ? Math.max(...created.map(r => (typeof r.locListVer === 'number' ? (r.locListVer as number) : -1))) : -1;
  return {
    ok: true,
    serverTime: now.toISOString(),
    syncId,
    ack,
    duplicates,
    rejected,
    flagged,
    locationsUpdated: reported !== scope.version && !(reported === -1 && scope.version === 0),
    locationVersion: scope.version,
    keyRotationRequired: id.registry.data.rotationRequested === true,
  };
}

/** Per-location counters used for patrol coverage, so the dashboard does not need to scan records. */
async function updateLocationStats(db: Db, root: string, created: Data[], now: Date) {
  const by = new Map<string, Data[]>();
  for (const r of created) if (r.locStatus === 'matched' && r.resolvedLocCode) by.set(r.resolvedLocCode as string, [...(by.get(r.resolvedLocCode as string) || []), r]);
  await Promise.all([...by].map(([code, rs]) => db.runTransaction(async tx => {
    const path = `${root}/locationStats/${code}`;
    const cur = (await tx.get(path))?.data || {};
    const latest = rs.reduce((m, r) => ((r.timestamp as Date) > (m.timestamp as Date) ? r : m));
    const unusual = rs.filter(r => r.unusual);
    const lastUnusual = unusual.reduce<Data | null>((m, r) => (!m || (r.timestamp as Date) > (m.timestamp as Date) ? r : m), null);
    const prevLast = cur.lastReadingAt instanceof Date ? cur.lastReadingAt : null;
    const prevUnusual = cur.lastUnusualAt instanceof Date ? cur.lastUnusualAt : null;
    const newer = !prevLast || (latest.timestamp as Date) > prevLast;
    tx.set(path, {
      code,
      readingCount: (Number(cur.readingCount) || 0) + rs.length,
      unusualCount: (Number(cur.unusualCount) || 0) + unusual.length,
      lastReadingAt: newer ? latest.timestamp : prevLast,
      lastDeviceId: newer ? latest.deviceId : cur.lastDeviceId ?? null,
      lastAdjusted: newer ? latest.adjusted : cur.lastAdjusted ?? null,
      lastUnusualAt: lastUnusual && (!prevUnusual || (lastUnusual.timestamp as Date) > prevUnusual) ? lastUnusual.timestamp : prevUnusual,
      maxPeak: Math.max(Number(cur.maxPeak) || 0, ...rs.map(r => Number(r.peak ?? r.adjusted) || 0)),
      updatedAt: now,
    }, { merge: true });
  })));
}
