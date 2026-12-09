import type { Db, Data } from '../db/types.js';
import type { DeviceIdentity } from '../auth/deviceAuth.js';
import { badRequest } from '../http/errors.js';
import { logsSchema, sanitiseExtra, zodDetails } from '../validation/schemas.js';

/** POST /logs: diagnostics stored at {root}/deviceLogs. Errors also update the device for health alerts. */
export async function handleLogs(db: Db, id: DeviceIdentity, body: unknown, now: Date) {
  const p = logsSchema.safeParse(body);
  if (!p.success) throw badRequest('Invalid log batch', zodDetails(p.error));
  const { owner, serial } = id;
  const writes = p.data.entries.map(e => {
    const { timestamp, level, event, message, data, ...rest } = e as Data & { level: string; event: string };
    return {
      op: 'create' as const,
      path: `${owner.root}/deviceLogs/${db.newId()}`,
      data: {
        deviceId: owner.deviceId, serial, at: (timestamp as Date | undefined) ?? now, receivedAt: now,
        level, event: String(event).slice(0, 64), message: typeof message === 'string' ? message.slice(0, 1000) : null,
        data: sanitiseExtra({ ...((data as Data) || {}), ...rest }),
      },
    };
  });
  await db.batch(writes);
  const errors = writes.filter(w => w.data.level === 'error' || w.data.level === 'fatal');
  if (errors.length) {
    const last = errors[errors.length - 1].data;
    await db.set(owner.devicePath, { lastErrorAt: last.at, lastErrorEvent: last.event, lastErrorMessage: last.message }, { merge: true });
  }
  return { ok: true, stored: writes.length, serverTime: now.toISOString() };
}
