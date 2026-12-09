import type { Db, Data } from '../db/types.js';
import { ownerSummary, type Owner } from './registry.js';
import { thresholdsFrom } from './locations.js';

export const CONFIG_SCHEMA_VERSION = 1;

/**
 * Device configuration. Extensible: org-wide values come from orgs/{orgId}.settings.device and
 * per-device overrides from the device document's `config` map; both are passed through as-is under
 * `device`, so new firmware settings need no API change.
 */
export async function buildConfig(db: Db, serial: string, owner: Owner, registry: Data, now: Date) {
  const [rootDoc, deviceDoc] = await Promise.all([db.get(owner.root), db.get(owner.devicePath)]);
  const root = rootDoc?.data || {};
  const dev = deviceDoc?.data || {};
  const settings = (root.settings as Data) || {};
  const orgDevice = (settings.device && typeof settings.device === 'object' ? settings.device : {}) as Data;
  const devCfg = (dev.config && typeof dev.config === 'object' ? dev.config : {}) as Data;
  const syncIntervalSec = num(devCfg.syncIntervalSec) ?? num(orgDevice.syncIntervalSec) ?? 900;
  const assignments = owner.type === 'org' ? await db.list(`${owner.devicePath}/assignments`) : [];
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    serial,
    ...ownerSummary(owner),
    name: (dev.name as string) || serial,
    state: (dev.state as string) || 'active',
    syncIntervalSec: Math.min(Math.max(syncIntervalSec, 60), 86_400),
    thresholds: thresholdsFrom(settings),
    settings: {
      offlineDays: num(settings.offlineDays) ?? 7,
      lowBattery: num(settings.lowBattery) ?? 20,
      timezone: typeof settings.tz === 'string' ? settings.tz : null,
    },
    firmware: { current: (dev.firmware as string) || (registry.firmwareVersion as string) || null, target: owner.type === 'org' ? (((root.firmware as Data)?.current as string) || null) : null, updateRequested: dev.fwRequested === true },
    locations: { version: typeof root.locationVersion === 'number' ? root.locationVersion : 0, assigned: assignments.map(a => ({ kind: a.data.kind, code: a.data.code })) },
    keyRotationRequired: registry.rotationRequested === true,
    device: { ...orgDevice, ...devCfg },
    serverTime: now.toISOString(),
  };
}
function num(v: unknown): number | undefined { return typeof v === 'number' && Number.isFinite(v) ? v : undefined; }
