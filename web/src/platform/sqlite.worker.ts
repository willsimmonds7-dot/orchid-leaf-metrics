/**
 * SQLite, in a worker, on OPFS.
 *
 * ## Why a worker at all
 *
 * Two reasons, and the second is the load-bearing one.
 *
 * The obvious one: a migration, or `recentPlants`'s group-by across a few
 * thousand rows, is tens of milliseconds of synchronous C. On the main thread
 * that is tens of milliseconds during which the camera preview does not repaint.
 *
 * The one that actually forces it: OPFS synchronous access handles. Every OPFS
 * VFS in sqlite-wasm needs `createSyncAccessHandle`, and that API's availability
 * on the main thread has moved around between Safari releases. In a dedicated
 * worker it has been available everywhere OPFS itself is. Putting the database
 * here means the app does not depend on which side of that change the grower's
 * phone happens to be on.
 *
 * ## Why the SAHPool VFS rather than the plain `opfs` one
 *
 * The plain `opfs` VFS proxies its file I/O through Atomics.wait on a
 * SharedArrayBuffer, so it requires the page to be cross-origin isolated. The
 * SAHPool VFS pre-opens a pool of access handles and needs neither, which means
 * the app works when served from a host that will not set COOP/COEP, and works
 * inside an embedded browser view that ignores them. `vite.config.ts` sets those
 * headers anyway, but nothing here depends on them arriving.
 *
 * The cost of SAHPool is that a fixed number of files must be reserved up front,
 * and that the pool is exclusive to one tab — a second tab opening the same pool
 * gets an error rather than a corrupted database, which is the right side of
 * that trade for an app whose entire premise is not losing data.
 *
 * ## WAL
 *
 * `CONNECTION_PRAGMAS` asks for `journal_mode = WAL`. It will not be granted:
 * WAL needs shared memory between connections and no OPFS VFS provides it, so
 * SQLite silently keeps the rollback journal instead. This is deliberately not
 * treated as an error. WAL was wanted for concurrent readers, and there is
 * exactly one connection here — the pragma is issued because one place should
 * answer "what state is this connection in", and the answer on the web is
 * "journalled, not WAL". Durability is unaffected; only concurrency is, and
 * there is none to lose.
 */

import sqlite3InitModule, { type Database, type Sqlite3Static } from '@sqlite.org/sqlite-wasm';

type Req =
  | { id: number; op: 'open'; name: string }
  | { id: number; op: 'exec'; sql: string }
  | { id: number; op: 'run'; sql: string; params: unknown[] }
  | { id: number; op: 'all'; sql: string; params: unknown[] }
  | { id: number; op: 'first'; sql: string; params: unknown[] }
  | { id: number; op: 'close' };

let sqlite3: Sqlite3Static | null = null;
let db: Database | null = null;

/**
 * Reserved OPFS files.
 *
 * The pool is a fixed set of pre-opened handles, and SQLite needs more than one
 * file at a time: the database, plus a rollback journal for the duration of
 * every write transaction, plus temporary files for a spilled sort. Ten is far
 * more than this schema will use and the unused handles cost a few bytes each;
 * running out mid-write would surface as SQLITE_CANTOPEN inside a transaction,
 * which is a much worse thing to be economical about.
 */
const POOL_CAPACITY = 10;

/**
 * Bind-parameter coercion, kept identical to `__tests__/fakeSqlite.ts`.
 *
 * `undefined` becomes null and booleans become 0/1. Both matter: the callers in
 * `database.ts` pass optional fields straight through, and sqlite-wasm rejects
 * both types rather than coercing them. If this ever diverges from fakeSqlite's
 * `bind()`, the test suite stops describing the code that runs in the browser.
 */
type Bindable = string | number | bigint | null | Uint8Array;

function coerce(params: unknown[]): Bindable[] {
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    // The cast is where the types stop helping. Parameters arrive through
    // structured clone as `unknown`, and the only thing that can restore a
    // narrower type is a runtime check on every value of every write. The
    // callers are all in database.ts and all pass scalars; anything else
    // reaches sqlite-wasm and throws there, naming the offending value, which
    // is a better error than one this function could invent.
    return p as Bindable;
  });
}

/**
 * The SAHPool installer is not in the package's published type definitions, and
 * casting is the honest way to say so rather than pretending the types cover it.
 * If a future release types it, this alias can go and the call will still
 * compile — that is what makes the cast safe to leave in.
 */
interface SahPoolUtil {
  OpfsSAHPoolDb: new (filename: string) => Database;
}
type WithSahPool = Sqlite3Static & {
  installOpfsSAHPoolVfs(opts: { name?: string; initialCapacity?: number }): Promise<SahPoolUtil>;
};

async function open(name: string): Promise<void> {
  if (db) return;
  sqlite3 = await sqlite3InitModule();
  const pool = await (sqlite3 as WithSahPool).installOpfsSAHPoolVfs({
    name: 'orchid-sahpool',
    initialCapacity: POOL_CAPACITY,
  });
  // Leading slash: the pool namespaces its own files, and a bare name is
  // resolved relative to a cwd that does not exist in a worker.
  db = new pool.OpfsSAHPoolDb(`/${name}`);
}

function requireDb(): Database {
  if (!db) throw new Error('database used before open');
  return db;
}

async function handle(msg: Req): Promise<unknown> {
  switch (msg.op) {
    case 'open':
      await open(msg.name);
      return null;

    case 'exec':
      // Multi-statement SQL: the migrations and CONNECTION_PRAGMAS are both
      // several statements in one string, so this must not be a prepared
      // statement path.
      requireDb().exec(msg.sql);
      return null;

    case 'run': {
      const d = requireDb();
      d.exec({ sql: msg.sql, bind: coerce(msg.params) });
      return {
        changes: d.changes(),
        // Meaningless for these tables — every primary key is a client uuid —
        // but the expo-sqlite surface promises it, and returning a wrong number
        // is worse than returning the real one nobody reads.
        lastInsertRowId: Number(sqlite3!.capi.sqlite3_last_insert_rowid(d)),
      };
    }

    case 'all':
      return requireDb().exec({
        sql: msg.sql,
        bind: coerce(msg.params),
        rowMode: 'object',
        returnValue: 'resultRows',
      });

    case 'first': {
      const rows = requireDb().exec({
        sql: msg.sql,
        bind: coerce(msg.params),
        rowMode: 'object',
        returnValue: 'resultRows',
      });
      return rows.length ? rows[0] : null;
    }

    case 'close': {
      db?.close();
      db = null;
      return null;
    }
  }
}

self.onmessage = async (e: MessageEvent<Req>) => {
  const msg = e.data;
  try {
    const result = await handle(msg);
    self.postMessage({ id: msg.id, result });
  } catch (err: any) {
    // Errors are sent as a plain string, not as the Error object. A structured
    // clone of an Error crossing a worker boundary loses the sqlite result code
    // that is attached as an own property, and arrives as a bare "Error" that
    // says nothing. The message is the part that identifies the failure.
    self.postMessage({ id: msg.id, error: String(err?.message ?? err) });
  }
};
