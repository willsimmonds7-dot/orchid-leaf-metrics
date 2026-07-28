import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

/**
 * The data layer imports `expo-sqlite`, whose import chain reaches
 * expo-modules-core and only resolves inside a React Native bundler. Aliasing it
 * to a stub is what lets database.ts, outbox.ts and syncEngine.ts be tested at
 * all — they are the highest-risk code in the project and were previously the
 * only code with no coverage.
 *
 * The stub is not an implementation. Tests inject a real SQLite engine through
 * `_setDb()`, so the SQL under test is executed by the same engine the phone
 * runs; the alias only satisfies the import.
 */
export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.test.ts'],
  },
  resolve: {
    alias: {
      'expo-sqlite': fileURLToPath(
        new URL('./src/__tests__/expoSqliteStub.ts', import.meta.url),
      ),
    },
  },
});
