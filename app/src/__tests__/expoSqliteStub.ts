/**
 * Stands in for `expo-sqlite` under vitest, which cannot load it: expo-sqlite is
 * a thin JS wrapper over a native module and its import chain pulls in
 * expo-modules-core, which only resolves inside a React Native bundler.
 *
 * Deliberately not a working implementation. Tests install a real SQLite engine
 * through `_setDb()` instead (see fakeSqlite.ts), so nothing should ever reach
 * `openDatabaseAsync` — and if something does, that means the test is silently
 * running against no database at all rather than the one it set up. Throwing
 * makes that a loud failure with a name attached.
 *
 * The type-only `SQLiteDatabase` import in the app is erased at compile time and
 * never reaches this file.
 */

export async function openDatabaseAsync(name: string): Promise<never> {
  throw new Error(
    `expo-sqlite is stubbed under test; openDatabaseAsync('${name}') was reached, ` +
      'which means _setDb() was not called or was reset mid-test',
  );
}

export type SQLiteDatabase = unknown;
