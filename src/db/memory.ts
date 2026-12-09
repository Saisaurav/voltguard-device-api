import { randomUUID } from 'node:crypto';
import { AlreadyExistsError, NotFoundError, splitPath, type Data, type Db, type Doc, type ListOptions, type TxOps } from './types.js';

function clone<T>(v: T): T {
  if (v instanceof Date) return new Date(v.getTime()) as unknown as T;
  if (Array.isArray(v)) return v.map(clone) as unknown as T;
  if (v && typeof v === 'object') {
    const o: Data = {};
    for (const [k, x] of Object.entries(v as Data)) if (x !== undefined) o[k] = clone(x);
    return o as T;
  }
  return v;
}
function deepMerge(a: Data, b: Data): Data {
  const out: Data = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && out[k] && typeof out[k] === 'object' && !(out[k] instanceof Date)) {
      out[k] = deepMerge(out[k] as Data, v as Data);
    } else out[k] = clone(v);
  }
  return out;
}
function getField(d: Data, field: string): unknown {
  return field.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Data)[k] : undefined), d);
}
function cmp(a: unknown, b: unknown): number {
  const x = a instanceof Date ? a.getTime() : a, y = b instanceof Date ? b.getTime() : b;
  if (x === y) return 0;
  if (x == null) return -1;
  if (y == null) return 1;
  return (x as number) < (y as number) ? -1 : 1;
}
/** update() semantics: dotted keys set nested fields. */
function applyUpdate(d: Data, patch: Data): Data {
  const out = clone(d);
  for (const [k, v] of Object.entries(patch)) {
    const parts = k.split('.');
    let o = out;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!o[parts[i]] || typeof o[parts[i]] !== 'object') o[parts[i]] = {};
      o = o[parts[i]] as Data;
    }
    if (v === undefined) delete o[parts[parts.length - 1]];
    else o[parts[parts.length - 1]] = clone(v);
  }
  return out;
}

/** In-memory Db with Firestore-like semantics. Transactions are serialised. */
export class MemoryDb implements Db {
  docs = new Map<string, Data>();
  private lock: Promise<unknown> = Promise.resolve();

  private toDoc(path: string): Doc | null {
    const d = this.docs.get(path);
    return d ? { id: splitPath(path).id, path, data: clone(d) } : null;
  }
  async get(path: string) { return this.toDoc(path); }
  async getMany(paths: string[]) { return paths.map(p => this.toDoc(p)); }
  async create(path: string, data: Data) {
    return this.exclusive(async () => {
      if (this.docs.has(path)) throw new AlreadyExistsError(path);
      this.docs.set(path, clone(data));
    });
  }
  async set(path: string, data: Data, opts?: { merge?: boolean }) {
    return this.exclusive(async () => this.setNow(path, data, opts));
  }
  private setNow(path: string, data: Data, opts?: { merge?: boolean }) {
    const prev = this.docs.get(path);
    this.docs.set(path, opts?.merge && prev ? deepMerge(prev, data) : clone(data));
  }
  async update(path: string, data: Data) {
    return this.exclusive(async () => {
      const prev = this.docs.get(path);
      if (!prev) throw new NotFoundError(path);
      this.docs.set(path, applyUpdate(prev, data));
    });
  }
  async delete(path: string) { this.docs.delete(path); }
  async list(collectionPath: string, opts: ListOptions = {}) {
    const depth = collectionPath.split('/').length + 1;
    let out: Doc[] = [];
    for (const [p, d] of this.docs) {
      if (p.startsWith(collectionPath + '/') && p.split('/').length === depth) out.push({ id: splitPath(p).id, path: p, data: clone(d) });
    }
    for (const [f, op, v] of opts.where || []) {
      out = out.filter(doc => {
        const x = getField(doc.data, f);
        switch (op) {
          case '==': return cmp(x, v) === 0 && x !== undefined;
          case '!=': return x !== undefined && cmp(x, v) !== 0;
          case 'in': return (v as unknown[]).some(y => cmp(x, y) === 0);
          case '<': return x != null && cmp(x, v) < 0;
          case '<=': return x != null && cmp(x, v) <= 0;
          case '>': return x != null && cmp(x, v) > 0;
          case '>=': return x != null && cmp(x, v) >= 0;
        }
        return false;
      });
    }
    if (opts.orderBy) {
      const [f, dir] = opts.orderBy;
      out.sort((a, b) => cmp(getField(a.data, f), getField(b.data, f)) * (dir === 'desc' ? -1 : 1));
    } else out.sort((a, b) => (a.id < b.id ? -1 : 1));
    if (opts.limit) out = out.slice(0, opts.limit);
    return out;
  }
  newId() { return randomUUID().replace(/-/g, '').slice(0, 20); }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  async runTransaction<T>(fn: (tx: TxOps) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      const writes: Array<() => void> = [];
      const tx: TxOps = {
        get: async p => this.toDoc(p),
        create: (p, d) => writes.push(() => { if (this.docs.has(p)) throw new AlreadyExistsError(p); this.docs.set(p, clone(d)); }),
        set: (p, d, o) => writes.push(() => this.setNow(p, d, o)),
        update: (p, d) => writes.push(() => { const prev = this.docs.get(p); if (!prev) throw new NotFoundError(p); this.docs.set(p, applyUpdate(prev, d)); }),
        delete: p => writes.push(() => { this.docs.delete(p); }),
      };
      const result = await fn(tx);
      // atomic apply: snapshot and roll back on failure
      const snapshot = new Map(this.docs);
      try { writes.forEach(w => w()); } catch (e) { this.docs = snapshot; throw e; }
      return result;
    });
  }
  async batch(writes: Array<{ op: 'set' | 'create' | 'update' | 'delete'; path: string; data?: Data; merge?: boolean }>) {
    await this.runTransaction(async tx => {
      for (const w of writes) {
        if (w.op === 'set') tx.set(w.path, w.data || {}, { merge: w.merge });
        else if (w.op === 'create') tx.create(w.path, w.data || {});
        else if (w.op === 'update') tx.update(w.path, w.data || {});
        else tx.delete(w.path);
      }
    });
  }
}
