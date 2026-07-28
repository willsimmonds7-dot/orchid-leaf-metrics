/**
 * Stands in for `platform/sqlite` under vitest, which cannot load it: that
 * module constructs a Web Worker through Vite's `?worker` import, and neither
 * the worker nor OPFS exists in a node process.
 *
 * Deliberately not a working implementation. Tests install a real SQLite engine
 * through `_setDb()` instead (see fakeSqlite.ts), so nothing should ever reach
 * `openDatabaseAsync` — and if something does, that means the test is silently
 * running against no database at all rather than the one it set up. Throwing
 * makes that a loud failure with a name attached.
 *
 * This is the reason `fakeSqlite.ts` matters more than it looks: it, not the
 * browser adapter, is what every database and outbox assertion actually runs
 * against. Any behaviour the real adapter has that the fake does not — parameter
 * coercion, transaction nesting, the shape of a run result — is behaviour with
 * no test. Both files say so, and they have to be changed together.
 */

export async function openDatabaseAsync(name: string): Promise<never> {
  throw new Error(
    `platform/sqlite is stubbed under test; openDatabaseAsync('${name}') was reached, ` +
      'which means _setDb() was not called or was reset mid-test',
  );
}

export async function storageAvailable(): Promise<boolean> {
  return false;
}

export type SQLiteDatabase = unknown;
export type SQLiteStatements = unknown;
export type RunResult = { changes: number; lastInsertRowId: number };
