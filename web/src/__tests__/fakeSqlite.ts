/**
 * A real SQLite engine behind the expo-sqlite async surface, for tests.
 *
 * This is deliberately NOT a hand-written stub. The bugs worth catching in the
 * data layer are all engine behaviours — `insert or replace` firing
 * `on delete cascade`, `on conflict do update` not firing it, transaction
 * rollback, unique-constraint upserts, foreign keys — and a stub that models
 * tables as JavaScript maps cannot exhibit any of them. It would agree with
 * whatever the code did. node:sqlite is the same engine the phone runs, so the
 * SQL in localSchema.ts and database.ts is executed exactly as written.
 *
 * The only adaptation is async-ness: expo-sqlite returns promises, node:sqlite
 * is synchronous. Wrapping sync calls in promises is faithful for everything
 * except true concurrency, which is why the transaction helper below is
 * explicitly not re-entrant — see the note there.
 */

import { createRequire } from 'node:module';

/**
 * Loaded through createRequire rather than `import ... from 'node:sqlite'`.
 *
 * Vite (which vitest runs on) resolves bare imports against its own list of
 * Node builtins. `node:sqlite` is newer than that list, so a static import is
 * stripped to "sqlite" and fails to resolve as a missing npm package — a
 * confusing error a long way from its cause. createRequire defers the lookup to
 * Node itself at runtime, where the module genuinely exists.
 */
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (path: string) => DatabaseSync;
};

interface DatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
  close(): void;
}

/**
 * The four statement methods, and nothing else — mirroring `SQLiteStatements`
 * in platform/workerDb.ts. This is what a transaction body is handed, and the
 * absence of `withTransactionAsync` here is what makes a nested BEGIN a
 * compile error in app code rather than something to catch at runtime.
 */
export interface FakeStatements {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: unknown[]): Promise<{ changes: number; lastInsertRowId: number }>;
  getAllAsync<T>(sql: string, ...params: unknown[]): Promise<T[]>;
  getFirstAsync<T>(sql: string, ...params: unknown[]): Promise<T | null>;
}

export interface FakeDb extends FakeStatements {
  withTransactionAsync(fn: (tx: FakeStatements) => Promise<void>): Promise<void>;
  closeAsync(): Promise<void>;
  /** Test-only: raw handle, for asserting on state the app has no accessor for. */
  _raw: DatabaseSync;
}

/**
 * node:sqlite rejects booleans and undefined as bound parameters. The app binds
 * `c.storagePath` and friends, which are legitimately null, and converts its own
 * booleans to 0/1 before binding — so anything arriving here as a boolean is a
 * conversion the app forgot, and anything arriving as undefined is a field it
 * meant to send and did not. Both are coerced rather than thrown on, because a
 * throw here would be reported as a test-harness failure rather than the app
 * bug it is; the tests assert on the stored value instead.
 */
function bind(params: unknown[]): unknown[] {
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    return p;
  });
}

export function openFakeDb(): FakeDb {
  const db = new DatabaseSync(':memory:');
  db.exec('pragma foreign_keys = ON');

  let inTransaction = false;

  const fake: FakeDb = {
    _raw: db,

    async execAsync(sql: string): Promise<void> {
      db.exec(sql);
    },

    async runAsync(sql: string, ...params: unknown[]) {
      const r = db.prepare(sql).run(...(bind(params) as never[]));
      return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) };
    },

    async getAllAsync<T>(sql: string, ...params: unknown[]): Promise<T[]> {
      return db.prepare(sql).all(...(bind(params) as never[])) as T[];
    },

    async getFirstAsync<T>(sql: string, ...params: unknown[]): Promise<T | null> {
      const r = db.prepare(sql).get(...(bind(params) as never[]));
      return (r as T) ?? null;
    },

    /**
     * The body is handed a statements-only handle, exactly as the real adapter
     * hands it one — it happens to be this same object, because nothing here is
     * queued, but the app must be written against the narrow type either way or
     * the fake would be agreeing with code the browser will deadlock on.
     *
     * Not re-entrant, on purpose. SQLite has no nested BEGIN, so a helper that
     * silently tolerated nesting would let a nested call's COMMIT close the
     * OUTER transaction early — the inner work would be durable and the outer
     * work that followed it would not, which is precisely the atomicity bug
     * commitUpload() exists to prevent. The narrow handle makes nesting from
     * inside a body impossible to write; this guard catches the other route,
     * a second transaction opened on the database handle while one is open.
     */
    async withTransactionAsync(fn: (tx: FakeStatements) => Promise<void>): Promise<void> {
      if (inTransaction) throw new Error('nested withTransactionAsync');
      inTransaction = true;
      db.exec('begin');
      try {
        await fn(fake);
        db.exec('commit');
      } catch (e) {
        db.exec('rollback');
        throw e;
      } finally {
        inTransaction = false;
      }
    },

    async closeAsync(): Promise<void> {
      db.close();
    },
  };

  return fake;
}
