/**
 * Minimal document-store interface used by the service. The production adapter wraps Firestore
 * (Admin SDK); tests use an in-memory implementation with the same semantics, including
 * create() failing on an existing document. Timestamps are plain JS Dates in both directions.
 */
export type Data = Record<string, unknown>;
export interface Doc { id: string; path: string; data: Data }

export type WhereOp = '==' | 'in' | '<' | '<=' | '>' | '>=' | '!=';
export interface ListOptions {
  where?: Array<[string, WhereOp, unknown]>;
  orderBy?: [string, 'asc' | 'desc'];
  limit?: number;
}

export class AlreadyExistsError extends Error { constructor(path: string) { super(`already exists: ${path}`); } }
export class NotFoundError extends Error { constructor(path: string) { super(`not found: ${path}`); } }

export interface TxOps {
  get(path: string): Promise<Doc | null>;
  create(path: string, data: Data): void;
  set(path: string, data: Data, opts?: { merge?: boolean }): void;
  update(path: string, data: Data): void;
  delete(path: string): void;
}

export interface Db {
  get(path: string): Promise<Doc | null>;
  getMany(paths: string[]): Promise<Array<Doc | null>>;
  create(path: string, data: Data): Promise<void>;
  set(path: string, data: Data, opts?: { merge?: boolean }): Promise<void>;
  update(path: string, data: Data): Promise<void>;
  delete(path: string): Promise<void>;
  list(collectionPath: string, opts?: ListOptions): Promise<Doc[]>;
  newId(): string;
  /** Reads must happen before writes inside fn (Firestore rule). Writes are applied atomically. */
  runTransaction<T>(fn: (tx: TxOps) => Promise<T>): Promise<T>;
  /** Atomic multi-document write without reads. */
  batch(writes: Array<{ op: 'set' | 'create' | 'update' | 'delete'; path: string; data?: Data; merge?: boolean }>): Promise<void>;
}

/** Splits "a/b/c/d" into collection path "a/b/c" and id "d". */
export function splitPath(path: string): { parent: string; id: string } {
  const i = path.lastIndexOf('/');
  return { parent: path.slice(0, i), id: path.slice(i + 1) };
}

/** Firestore document IDs may not contain "/" and must not be "." or "..". */
export function safeId(s: string): boolean {
  return typeof s === 'string' && s.length > 0 && s.length <= 128 && !s.includes('/') && s !== '.' && s !== '..' && !/^__.*__$/.test(s);
}
