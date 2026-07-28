/**
 * The expo-sqlite surface, backed by a worker.
 *
 * `db/database.ts` and `db/outbox.ts` are the two files that decide whether a
 * grower's morning survives a killed process, and they are the two files most
 * carefully reasoned about in this codebase. They are imported unchanged from
 * the native build. The entire job of this module and `workerDb.ts` is to
 * present the six methods they were written against — `execAsync`, `runAsync`,
 * `getAllAsync`, `getFirstAsync`, `withTransactionAsync`, `closeAsync` — with
 * the same semantics, so that the tests that cover them keep covering the code
 * that runs in the browser.
 *
 * ## Why this file is nearly empty
 *
 * Everything except the two lines that touch the browser lives in
 * `workerDb.ts`. The `?worker` import below cannot be resolved in node, so
 * whatever sits in this file is untestable by construction — and the queueing
 * and transaction logic, which used to sit here, was the part most worth
 * testing. Keeping this file down to the worker construction and the storage
 * probe means the interesting half now has a suite
 * (`__tests__/workerDb.test.ts`) and this half is short enough to read in one
 * go and verify by eye.
 *
 * Under vitest this module is aliased away entirely; see `sqliteStub.ts`.
 */

import SqliteWorker from './sqlite.worker?worker';
import { openWorkerDb, type SQLiteDatabase, type WorkerLike } from './workerDb';

export type { RunResult, SQLiteDatabase, SQLiteStatements } from './workerDb';

export async function openDatabaseAsync(name: string): Promise<SQLiteDatabase> {
  // The DOM `Worker` satisfies `WorkerLike` structurally. The cast is only
  // because `onmessage` is declared with a `this` type that does not survive
  // the narrowing; no part of the shape is being asserted away.
  return openWorkerDb(new SqliteWorker() as unknown as WorkerLike, name);
}

/**
 * Whether this browser can store a database at all.
 *
 * Called by the shell before anything else, because the honest failure here is
 * a screen that says storage is unavailable — not a capture screen that works
 * for an hour and then turns out to have written nothing. Private browsing on
 * iOS is the realistic case: `navigator.storage.getDirectory` is present and
 * throws on use.
 */
export async function storageAvailable(): Promise<boolean> {
  try {
    if (!navigator.storage?.getDirectory) return false;
    await navigator.storage.getDirectory();
    return true;
  } catch {
    return false;
  }
}
