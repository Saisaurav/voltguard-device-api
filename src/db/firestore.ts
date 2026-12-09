import type { Firestore, Transaction, DocumentSnapshot } from 'firebase-admin/firestore';
import { Timestamp } from 'firebase-admin/firestore';
import { AlreadyExistsError, NotFoundError, type Data, type Db, type Doc, type ListOptions, type TxOps } from './types.js';

/** Converts Firestore Timestamps to Dates recursively, so the service only deals with Dates. */
function fromFs(v: unknown): unknown {
  if (v instanceof Timestamp) return v.toDate();
  if (Array.isArray(v)) return v.map(fromFs);
  if (v && typeof v === 'object' && v.constructor === Object) {
    const o: Data = {};
    for (const [k, x] of Object.entries(v as Data)) o[k] = fromFs(x);
    return o;
  }
  return v;
}
/** Removes undefined values (Firestore rejects them unless ignoreUndefinedProperties is set). */
function clean(d: Data): Data {
  const o: Data = {};
  for (const [k, v] of Object.entries(d)) {
    if (v === undefined) continue;
    o[k] = v && typeof v === 'object' && v.constructor === Object ? clean(v as Data) : v;
  }
  return o;
}
function snap(s: DocumentSnapshot): Doc | null {
  return s.exists ? { id: s.id, path: s.ref.path, data: fromFs(s.data()) as Data } : null;
}
function isAlreadyExists(e: unknown) {
  const c = (e as { code?: unknown })?.code;
  return c === 6 || c === 'already-exists' || c === 'ALREADY_EXISTS';
}
function isNotFound(e: unknown) {
  const c = (e as { code?: unknown })?.code;
  return c === 5 || c === 'not-found' || c === 'NOT_FOUND';
}

export class FirestoreDb implements Db {
  constructor(private fs: Firestore) {}
  async get(path: string) { return snap(await this.fs.doc(path).get()); }
  async getMany(paths: string[]) {
    if (!paths.length) return [];
    const snaps = await this.fs.getAll(...paths.map(p => this.fs.doc(p)));
    return snaps.map(snap);
  }
  async create(path: string, data: Data) {
    try { await this.fs.doc(path).create(clean(data)); } catch (e) { if (isAlreadyExists(e)) throw new AlreadyExistsError(path); throw e; }
  }
  async set(path: string, data: Data, opts?: { merge?: boolean }) { await this.fs.doc(path).set(clean(data), { merge: !!opts?.merge }); }
  async update(path: string, data: Data) {
    try { await this.fs.doc(path).update(clean(data)); } catch (e) { if (isNotFound(e)) throw new NotFoundError(path); throw e; }
  }
  async delete(path: string) { await this.fs.doc(path).delete(); }
  async list(collectionPath: string, opts: ListOptions = {}) {
    let q: FirebaseFirestore.Query = this.fs.collection(collectionPath);
    for (const [f, op, v] of opts.where || []) q = q.where(f, op, v);
    if (opts.orderBy) q = q.orderBy(opts.orderBy[0], opts.orderBy[1]);
    if (opts.limit) q = q.limit(opts.limit);
    const r = await q.get();
    return r.docs.map(d => snap(d)!);
  }
  newId() { return this.fs.collection('_').doc().id; }
  async runTransaction<T>(fn: (tx: TxOps) => Promise<T>): Promise<T> {
    try {
      return await this.fs.runTransaction(async (t: Transaction) => {
        const tx: TxOps = {
          get: async p => snap(await t.get(this.fs.doc(p))),
          create: (p, d) => { t.create(this.fs.doc(p), clean(d)); },
          set: (p, d, o) => { t.set(this.fs.doc(p), clean(d), { merge: !!o?.merge }); },
          update: (p, d) => { t.update(this.fs.doc(p), clean(d)); },
          delete: p => { t.delete(this.fs.doc(p)); },
        };
        return fn(tx);
      });
    } catch (e) {
      if (isAlreadyExists(e)) throw new AlreadyExistsError('transaction');
      throw e;
    }
  }
  async batch(writes: Array<{ op: 'set' | 'create' | 'update' | 'delete'; path: string; data?: Data; merge?: boolean }>) {
    const b = this.fs.batch();
    for (const w of writes) {
      const ref = this.fs.doc(w.path);
      if (w.op === 'set') b.set(ref, clean(w.data || {}), { merge: !!w.merge });
      else if (w.op === 'create') b.create(ref, clean(w.data || {}));
      else if (w.op === 'update') b.update(ref, clean(w.data || {}));
      else b.delete(ref);
    }
    try { await b.commit(); } catch (e) { if (isAlreadyExists(e)) throw new AlreadyExistsError('batch'); throw e; }
  }
}
