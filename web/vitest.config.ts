/**
 * Test config, kept separate from vite.config.ts on purpose.
 *
 * The alias below must NOT reach a production build. `platform/sqlite` is the
 * real database on a phone; aliasing it to a stub that throws is only ever
 * correct under test, and a shared config is one careless merge away from
 * shipping it. Two files means the build cannot accidentally inherit it.
 *
 * `platform/sqlite` cannot be loaded in node: it constructs a Web Worker through
 * Vite's `?worker` import and then talks OPFS. Aliasing it is what lets
 * database.ts, outbox.ts and syncEngine.ts be tested at all — they are the
 * highest-risk code in the project.
 *
 * The stub is not an implementation. Tests inject a real SQLite engine through
 * `_setDb()`, so the SQL under test is executed by the same engine — node's
 * built-in SQLite — rather than being asserted against a mock. The alias only
 * satisfies the import.
 *
 * `environment: 'node'` is deliberate and is a real limitation. The browser
 * adapters that have no test are the ones that need a browser to have one:
 * OPFS, getUserMedia and DeviceMotion cannot be faked in node in a way that
 * would prove anything. They are verified by hand against a phone; the
 * checklist is in README.md and CAPTURE_PROTOCOL.md records which capture
 * claims rest on that rather than on a suite.
 *
 * The adapter's own logic is no longer in that category. `platform/workerDb.ts`
 * holds the queue and the transaction handling and is tested against a scripted
 * worker running node's SQLite; only the OPFS VFS underneath it is unproven
 * here. That split is why `platform/sqlite.ts` is now three functions long.
 */

import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const stub = fileURLToPath(new URL('./src/__tests__/sqliteStub.ts', import.meta.url));

// `virtual:pwa-register` is created by vite-plugin-pwa, which is not loaded
// here — the plugin is a build concern and running it under test would generate
// a service worker per run. The stub records the callbacks instead, which is
// what `updates.test.ts` drives the state machine through.
const pwa = fileURLToPath(new URL('./src/__tests__/pwaRegisterStub.ts', import.meta.url));

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/__tests__/**/*.test.ts'],
  },
  resolve: {
    // A regex, because the specifier is relative and differs by depth:
    // `../platform/sqlite` from db/, `./platform/sqlite` from src/. Matching on
    // the tail catches both without matching `platform/sqlite.worker`.
    alias: [
      { find: /(?:\.\.?\/)+platform\/sqlite$/, replacement: stub },
      { find: 'virtual:pwa-register', replacement: pwa },
    ],
  },
});
