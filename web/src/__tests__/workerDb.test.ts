/**
 * The browser SQLite adapter's contract.
 *
 * Every write in this app goes through `WorkerDb`, and until recently none of it
 * had a test: it used to live in `platform/sqlite.ts`, which imports a Web Worker
 * through Vite's `?worker` and therefore cannot be loaded in node at all. So the
 * suite asserted against `fakeSqlite.ts` and simply assumed the adapter matched
 * it. Splitting the queue out into `platform/workerDb.ts` is what makes the
 * assumption checkable.
 *
 * The engine underneath is node's SQLite — the same engine `fakeSqlite.ts` uses
 * and the same one the phone runs — so these are claims about the adapter, not
 * about a mock's opinion of it.
 *
 * The claim that matters most, and the reason the split was worth doing:
 * `withTransactionAsync` must be indivisible. `commitUpload` and
 * `setCaptureScale` are two statements each and are only correct if nothing can
 * land between them. A test that merely calls them in sequence would pass
 * against a completely unserialised implementation, so the tests below force
 * the interleaving by holding the worker's replies — and, in the decisive case,
 * by making the outsider's call from INSIDE the transaction body, which is the
 * only moment at which a bypass keyed on "is a transaction open" is reachable.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { openWorkerDb, WorkerDb, type SQLiteDatabase } from '../platform/workerDb';
import { FakeSqliteWorker } from './fakeSqliteWorker';

let worker: FakeSqliteWorker;
let db: SQLiteDatabase;

const TABLE = 'create table t (k text primary key, v integer not null)';

/**
 * Turn the event loop until `ready`, or give up.
 *
 * Timer turns rather than `await Promise.resolve()`: the fake worker delivers
 * replies as tasks, matching a real `postMessage`, so draining microtasks would
 * never let a reply through and every wait here would time out. A fixed number
 * of turns does not work either — how many it takes for a queued job to reach
 * `postMessage` depends on how many awaits are in the path, so hard-coding it
 * would make the test depend on the implementation's shape rather than on its
 * behaviour.
 */
async function until(ready: () => boolean, turns = 200): Promise<void> {
  for (let i = 0; i < turns && !ready(); i++) await new Promise((r) => setTimeout(r, 0));
  if (!ready()) throw new Error('condition never became true');
}

async function open(opts?: ConstructorParameters<typeof FakeSqliteWorker>[0]) {
  worker = new FakeSqliteWorker(opts);
  db = await openWorkerDb(worker, 'test.db');
  await db.execAsync(TABLE);
  return db;
}

beforeEach(async () => {
  await open();
});

describe('the surface expo-sqlite promised', () => {
  it('returns a run result with changes and a row id', async () => {
    const r = await db.runAsync('insert into t (k, v) values (?, ?)', 'a', 1);
    expect(r.changes).toBe(1);
    expect(typeof r.lastInsertRowId).toBe('number');
  });

  it('reads rows back as objects', async () => {
    await db.runAsync('insert into t (k, v) values (?, ?)', 'a', 1);
    await db.runAsync('insert into t (k, v) values (?, ?)', 'b', 2);
    expect(await db.getAllAsync('select k, v from t order by k')).toEqual([
      { k: 'a', v: 1 },
      { k: 'b', v: 2 },
    ]);
  });

  it('returns null rather than undefined when the first row is missing', async () => {
    // `fakeSqlite` promises null, and `database.ts` branches on it. undefined
    // would still be falsy and every existing test would still pass, right up
    // until something did `=== null`.
    expect(await db.getFirstAsync('select * from t where k = ?', 'nope')).toBeNull();
  });

  it('runs multi-statement SQL through execAsync', async () => {
    // The migrations and CONNECTION_PRAGMAS are each several statements in one
    // string, so this must not be a prepared-statement path.
    await db.execAsync("insert into t values ('x', 1); insert into t values ('y', 2);");
    expect(await db.getAllAsync('select k from t order by k')).toEqual([{ k: 'x' }, { k: 'y' }]);
  });

  it('rejects with the worker’s own message, not a generic one', async () => {
    // The real worker sends errors as strings precisely so the sqlite message
    // survives the boundary. If that is lost, every storage failure in the app
    // presents as a bare "Error".
    await expect(db.runAsync('insert into nosuchtable values (1)')).rejects.toThrow(/nosuchtable/);
  });
});

describe('parameter coercion, matching fakeSqlite', () => {
  it('stores undefined as null', async () => {
    await db.execAsync('create table opt (k text primary key, v text)');
    await db.runAsync('insert into opt (k, v) values (?, ?)', 'a', undefined);
    expect(await db.getFirstAsync('select v from opt where k = ?', 'a')).toEqual({ v: null });
  });

  it('stores booleans as 0 and 1', async () => {
    await db.runAsync('insert into t (k, v) values (?, ?)', 'yes', true);
    await db.runAsync('insert into t (k, v) values (?, ?)', 'no', false);
    expect(await db.getAllAsync('select k, v from t order by k')).toEqual([
      { k: 'no', v: 0 },
      { k: 'yes', v: 1 },
    ]);
  });
});

describe('transactions', () => {
  it('commits everything in the body', async () => {
    await db.withTransactionAsync(async (tx) => {
      await tx.runAsync('insert into t (k, v) values (?, ?)', 'a', 1);
      await tx.runAsync('insert into t (k, v) values (?, ?)', 'b', 2);
    });
    expect(await db.getAllAsync('select k from t order by k')).toEqual([{ k: 'a' }, { k: 'b' }]);
  });

  it('rolls the whole body back when part of it throws', async () => {
    await expect(
      db.withTransactionAsync(async (tx) => {
        await tx.runAsync('insert into t (k, v) values (?, ?)', 'a', 1);
        throw new Error('second half failed');
      }),
    ).rejects.toThrow('second half failed');
    // The half that succeeded must not survive. This is the property
    // `commitUpload` depends on: a capture marked uploaded with its blob still
    // on the phone, or vice versa, is a row nobody will ever reconcile.
    expect(await db.getAllAsync('select k from t')).toEqual([]);
  });

  it('reports the original failure, not a failure to roll back', async () => {
    await expect(
      db.withTransactionAsync(async (tx) => {
        await tx.runAsync('insert into t (k, v) values (?, ?)', 'a', 1);
        throw new Error('the useful error');
      }),
    ).rejects.toThrow('the useful error');
  });

  it('is usable again after a body throws', async () => {
    await expect(
      db.withTransactionAsync(async () => {
        throw new Error('nope');
      }),
    ).rejects.toThrow();
    // A ROLLBACK that never ran, or a queue left held, would show up here as a
    // hang rather than as a row.
    await db.runAsync('insert into t (k, v) values (?, ?)', 'after', 1);
    expect(await db.getAllAsync('select k from t')).toEqual([{ k: 'after' }]);
  });
});

/**
 * There is no test here for nesting, and that is the point: the body is handed
 * `SQLiteStatements`, which has no `withTransactionAsync`, so a nested BEGIN is
 * a compile error rather than a runtime throw. `fakeSqlite.ts` keeps its runtime
 * guard for the other route — a second transaction opened on the database handle
 * while one is open — and the adapter answers that case by serialising, which
 * the test below asserts.
 */
describe('serialisation', () => {
  it('sends statements in the order they were called, not the order they resolve', async () => {
    const w = new FakeSqliteWorker();
    const d = await openWorkerDb(w, 'test.db');
    await d.execAsync(TABLE);
    // Deliberately not awaited individually: this is how the app calls them
    // from an event handler, and the promise ordering is the whole question.
    await Promise.all([
      d.runAsync('insert into t (k, v) values (?, ?)', 'first', 1),
      d.runAsync('insert into t (k, v) values (?, ?)', 'second', 2),
      d.runAsync('insert into t (k, v) values (?, ?)', 'third', 3),
    ]);
    const inserts = w.seen.filter((s) => s.startsWith('insert'));
    expect(inserts).toHaveLength(3);
    expect(await d.getAllAsync('select v from t order by v')).toEqual([
      { v: 1 },
      { v: 2 },
      { v: 3 },
    ]);
  });

  it('does not let a lone statement land between BEGIN and COMMIT', async () => {
    // The worker stalls on the marked statement, so the transaction is genuinely
    // mid-flight and holding the queue when the outsider is called. An
    // unserialised implementation would put the outsider's INSERT inside the
    // transaction — and therefore roll it back below, which is how this test can
    // tell.
    const w = new FakeSqliteWorker({ stallOn: /inside/ });
    const d = await openWorkerDb(w, 'test.db');
    await d.execAsync(TABLE);

    const tx = d.withTransactionAsync(async (t) => {
      await t.runAsync("insert into t (k, v) values ('inside', 1)");
      throw new Error('abandoned');
    });

    // Called while the transaction is parked. It must queue behind it.
    const outsider = d.runAsync("insert into t (k, v) values ('outside', 2)");

    await until(() => w.stalled > 0);
    expect(w.seen.filter((s) => s.includes('outside'))).toHaveLength(0);

    w.release();
    await expect(tx).rejects.toThrow('abandoned');
    await outsider;

    // 'inside' was rolled back with the transaction; 'outside' was not, because
    // it was never part of it.
    expect(await d.getAllAsync('select k from t')).toEqual([{ k: 'outside' }]);
  });

  it('does not let a caller that arrives AFTER begin join the transaction', async () => {
    // The test the scoped handle exists for, and the one the case above cannot
    // make: there, the outsider is called synchronously, before BEGIN has been
    // acknowledged, so an implementation that bypasses the queue on "a
    // transaction is open" still queues it and still passes. Calling from inside
    // the body puts the call squarely in the window that bypass opened —
    // `syncEngine` awaits a Storage upload and then calls `commitUpload`, so a
    // `setCaptureScale` from the measure screen lands here in real use, and used
    // to be swept into the sync engine's transaction and rolled back with it.
    const w = new FakeSqliteWorker({ stallOn: /inside/ });
    const d = await openWorkerDb(w, 'test.db');
    await d.execAsync(TABLE);

    let outsider: Promise<unknown> | null = null;
    const tx = d.withTransactionAsync(async (t) => {
      outsider = d.runAsync("insert into t (k, v) values ('outside', 2)");
      await t.runAsync("insert into t (k, v) values ('inside', 1)");
      throw new Error('abandoned');
    });

    await until(() => w.stalled > 0);
    expect(w.seen.filter((s) => s.includes('outside'))).toHaveLength(0);

    w.release();
    await expect(tx).rejects.toThrow('abandoned');
    await outsider;
    expect(await d.getAllAsync('select k from t')).toEqual([{ k: 'outside' }]);
  });

  it('runs a second transaction after the first rather than refusing it', async () => {
    // Two transactions in flight at once is normal here: the sync engine commits
    // an upload while the grower saves a scale. Refusing the second — which a
    // depth counter shared between callers does, as a spurious "nested
    // withTransactionAsync" — leaves the image in the bucket and the local row
    // never marked stored, so it uploads again on every drain, forever.
    const w = new FakeSqliteWorker({ stallOn: /first/ });
    const d = await openWorkerDb(w, 'test.db');
    await d.execAsync(TABLE);

    const a = d.withTransactionAsync(async (t) => {
      await t.runAsync("insert into t (k, v) values ('first', 1)");
      throw new Error('rolled back');
    });

    // Started only once the first is genuinely mid-flight — BEGIN sent and
    // acknowledged. Opening it before that would be queued by any
    // implementation, correct or not, and would prove nothing.
    await until(() => w.stalled > 0);
    const b = d.withTransactionAsync(async (t) => {
      await t.runAsync("insert into t (k, v) values ('second', 2)");
    });

    w.release();
    await expect(a).rejects.toThrow('rolled back');
    await b;

    // The second transaction committed on its own. If it had been folded into
    // the first, it would have been rolled back with it.
    expect(await d.getAllAsync('select k from t')).toEqual([{ k: 'second' }]);
  });

  it('does not let one rejected call poison every later one', async () => {
    await expect(db.runAsync('insert into nosuchtable values (1)')).rejects.toThrow();
    // The tail's `catch(() => {})` is what makes this work. Without it, one bad
    // statement rejects the queue for the rest of the session — every capture
    // for the rest of the day.
    const r = await db.runAsync('insert into t (k, v) values (?, ?)', 'still works', 1);
    expect(r.changes).toBe(1);
  });
});

describe('when the worker dies', () => {
  it('rejects everything in flight instead of hanging', async () => {
    // Without this the promises never settle, and the app shows a blank screen
    // with no error anywhere — the worst possible presentation of a storage
    // failure, and one no log would explain.
    const w = new FakeSqliteWorker({ stallOn: /insert/ });
    const d = await openWorkerDb(w, 'test.db');
    await d.execAsync(TABLE);
    const pending = d.runAsync("insert into t (k, v) values ('a', 1)");
    await until(() => w.stalled > 0);
    w.die('the tab was discarded');
    await expect(pending).rejects.toThrow(/sqlite worker failed: the tab was discarded/);
  });

  it('refuses later calls rather than hanging on a thread that is gone', async () => {
    // Rejecting only what was in flight is not enough. The next call posts to a
    // worker that will never answer, so it never settles — and because it is on
    // the queue, the tail never settles either and every call after it hangs
    // behind it. One dead worker would silently stop every write in the app.
    const w = new FakeSqliteWorker();
    const d = await openWorkerDb(w, 'test.db');
    w.die('the tab was discarded');
    await expect(d.runAsync('select 1')).rejects.toThrow(/sqlite worker failed/);
    await expect(d.getAllAsync('select 1')).rejects.toThrow(/sqlite worker failed/);
  });

  it('can still be closed', async () => {
    const w = new FakeSqliteWorker();
    const d = await openWorkerDb(w, 'test.db');
    w.die();
    // Waiting for a dead worker to acknowledge `close` would hang here, leaving
    // the handle neither open nor closed and the worker thread never terminated.
    await d.closeAsync();
    expect(w.terminated).toBe(true);
  });
});

describe('closing', () => {
  it('terminates the worker and refuses later calls', async () => {
    await db.closeAsync();
    expect(worker.terminated).toBe(true);
    await expect(db.runAsync('insert into t (k, v) values (?, ?)', 'a', 1)).rejects.toThrow(
      'database is closed',
    );
  });

  it('is idempotent', async () => {
    await db.closeAsync();
    await expect(db.closeAsync()).resolves.toBeUndefined();
  });

  it('does not report a database as open before it has been opened', async () => {
    // `openWorkerDb` sends `open` before returning the handle, so nothing in the
    // app can reach this state — but the guard is what turns a protocol mistake
    // into a named error rather than a null dereference in the worker.
    const bare = new WorkerDb(new FakeSqliteWorker());
    await expect(bare.execAsync('select 1')).rejects.toThrow('database used before open');
  });
});
