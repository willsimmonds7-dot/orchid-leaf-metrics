/**
 * The queueing and transaction logic that sits in front of the SQLite worker.
 *
 * Split out of `platform/sqlite.ts` for one reason: that module imports the
 * worker through Vite's `?worker`, which cannot be loaded in node, so
 * everything in it was untestable — including this, which is the part most
 * worth testing. `db/database.ts` and `db/outbox.ts` are only correct if
 * `withTransactionAsync` is genuinely indivisible, and nothing proved that it
 * was.
 *
 * `sqlite.ts` now supplies a real `Worker`; the tests supply a scripted one.
 * Neither knows about the other.
 *
 * The reference for these semantics is `__tests__/fakeSqlite.ts`, not the
 * expo-sqlite documentation: the fake is what the app's suite asserts against,
 * so any divergence between this file and the fake is a place where a green
 * test says nothing.
 *
 * ## Serialisation, and how the transaction body is kept apart from it
 *
 * Every call on the database handle goes through one FIFO queue, and
 * `withTransactionAsync` holds that queue for its whole body. So two
 * transactions can never interleave, and a stray single statement can never
 * land between a transaction's BEGIN and its COMMIT — the failure that matters
 * here, because `commitUpload` and `setCaptureScale` are each two statements
 * and are only correct if nothing gets in between.
 *
 * The body cannot go through the queue, because the queue is being held by the
 * very job the body is running inside. It is therefore handed its own handle —
 * `SQLiteStatements`, the four statement methods and nothing else — which
 * writes straight to the worker, skipping the queue by construction rather
 * than by a flag.
 *
 * An earlier version had no scoped handle and instead let `enqueue` skip the
 * queue whenever a depth counter was raised. That is subtly wrong and it was
 * wrong in production terms, not just in theory: the counter is global, so ANY
 * caller arriving after BEGIN resolved skipped the queue too. `syncEngine`
 * awaits a Storage upload and then calls `commitUpload`; a `setCaptureScale`
 * from the measure screen landing in that window was swept into the sync
 * engine's transaction and rolled back with it, or blew up as a spurious
 * nested BEGIN. The scoped handle is what makes "in the transaction" a
 * property of the handle you were given rather than of what time it is.
 *
 * The cost, stated plainly: a body that ignores its `tx` and closes over the
 * outer handle instead will queue behind the transaction that is waiting for
 * it, and deadlock. That is why the body is HANDED the handle — the type makes
 * the right call the obvious one — and why `SQLiteStatements` has no
 * `withTransactionAsync`, so nesting is a compile error rather than something
 * to discover at runtime.
 */

export interface RunResult {
  changes: number;
  lastInsertRowId: number;
}

/**
 * What a transaction body may do: statements, and nothing else.
 *
 * No `withTransactionAsync`, because SQLite has no nested BEGIN and an inner
 * COMMIT would close the outer transaction early, leaving every statement
 * after it unprotected while looking protected. No `closeAsync`, because
 * closing the database from inside its own transaction is not a thing anyone
 * means to do.
 */
export interface SQLiteStatements {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: unknown[]): Promise<RunResult>;
  getAllAsync<T = unknown>(sql: string, ...params: unknown[]): Promise<T[]>;
  getFirstAsync<T = unknown>(sql: string, ...params: unknown[]): Promise<T | null>;
}

export interface SQLiteDatabase extends SQLiteStatements {
  withTransactionAsync(fn: (tx: SQLiteStatements) => Promise<void>): Promise<void>;
  closeAsync(): Promise<void>;
}

/** What the worker sends back. One reply per `id`, and exactly one. */
export interface WorkerReply {
  id: number;
  result?: unknown;
  error?: string;
}

/**
 * The part of `Worker` this class uses.
 *
 * Structural rather than the DOM `Worker`, so a test can pass a plain object
 * without a cast — a cast would let the fake drift away from the real interface
 * silently, which is the one thing a fake must not be allowed to do.
 */
export interface WorkerLike {
  onmessage: ((e: { data: WorkerReply }) => void) | null;
  onerror: ((e: { message: string }) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

type Pending = { resolve: (v: never) => void; reject: (e: Error) => void };

export class WorkerDb implements SQLiteDatabase {
  private worker: WorkerLike;
  private pending = new Map<number, Pending>();
  private nextId = 1;

  /** Tail of the FIFO. Awaiting it means "everything queued before me is done". */
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;

  /**
   * Set when the worker thread dies. Every later call is refused with it.
   *
   * Without this the promises in flight are rejected but the handle still looks
   * healthy, so the next call posts to a thread that is gone and never settles
   * — and because that call is on the queue, the tail never settles either and
   * every subsequent call hangs behind it. A storage failure would present as a
   * blank screen with nothing in the log, which is the worst way for one to
   * present.
   */
  private failure: string | null = null;

  /**
   * The handle a transaction body is given.
   *
   * These bypass the queue deliberately: the queue is held by the transaction
   * that is awaiting this body, so going through it would deadlock. This is the
   * ONLY route that skips the queue, and it is reachable only from inside
   * `withTransactionAsync`.
   */
  private readonly tx: SQLiteStatements = {
    execAsync: (sql: string) => this.send({ op: 'exec', sql }).then(() => undefined),
    runAsync: (sql: string, ...params: unknown[]) =>
      this.send({ op: 'run', sql, params }) as Promise<RunResult>,
    getAllAsync: <T,>(sql: string, ...params: unknown[]) =>
      this.send({ op: 'all', sql, params }) as Promise<T[]>,
    getFirstAsync: <T,>(sql: string, ...params: unknown[]) =>
      this.send({ op: 'first', sql, params }) as Promise<T | null>,
  };

  constructor(worker: WorkerLike) {
    this.worker = worker;
    this.worker.onmessage = (e) => {
      const p = this.pending.get(e.data.id);
      if (!p) return;
      this.pending.delete(e.data.id);
      if (e.data.error !== undefined) p.reject(new Error(e.data.error));
      else (p.resolve as (v: unknown) => void)(e.data.result);
    };
    // A worker that dies takes every in-flight promise with it. Without this,
    // those promises never settle and the app hangs on a blank screen with no
    // error anywhere — the worst possible presentation of a storage failure.
    this.worker.onerror = (e) => {
      this.failure = `sqlite worker failed: ${e.message}`;
      this.failAll(new Error(this.failure));
    };
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  /** One round trip. Does no queueing of its own — callers do that. */
  private send(msg: Record<string, unknown>): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('database is closed'));
    // A fresh Error rather than the stored one, so the stack points at the call
    // that was refused rather than at the death that happened minutes earlier.
    if (this.failure) return Promise.reject(new Error(this.failure));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: never) => void, reject });
      this.worker.postMessage({ ...msg, id });
    });
  }

  /**
   * Run `job` with the queue held.
   *
   * The invariant is that `tail` never rejects, which is what the `catch` is
   * for. It is not swallowing anything: `run` is what the caller gets, and the
   * error still arrives there. Without it, one failed statement would reject
   * the tail and every later, unrelated call would be rejected with it — a
   * single bad write welding the database shut for the rest of the day.
   *
   * `__tests__/workerDb.test.ts` proves that by rejecting one call and then
   * making another. It is worth knowing that an earlier version wrote
   * `this.tail.then(job, job)` as well, which recovers from a rejected tail a
   * second way; with both in place, deleting either one alone left the suite
   * green. The redundancy is gone rather than commented, so that the one line
   * carrying the property is the one line a test can speak about.
   */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.tail.then(job);
    this.tail = run.catch(() => {});
    return run;
  }

  execAsync(sql: string): Promise<void> {
    return this.enqueue(() => this.tx.execAsync(sql));
  }

  runAsync(sql: string, ...params: unknown[]): Promise<RunResult> {
    return this.enqueue(() => this.tx.runAsync(sql, ...params));
  }

  getAllAsync<T = unknown>(sql: string, ...params: unknown[]): Promise<T[]> {
    return this.enqueue(() => this.tx.getAllAsync<T>(sql, ...params));
  }

  getFirstAsync<T = unknown>(sql: string, ...params: unknown[]): Promise<T | null> {
    return this.enqueue(() => this.tx.getFirstAsync<T>(sql, ...params));
  }

  async withTransactionAsync(fn: (tx: SQLiteStatements) => Promise<void>): Promise<void> {
    return this.enqueue(async () => {
      await this.send({ op: 'exec', sql: 'BEGIN' });
      try {
        await fn(this.tx);
        await this.send({ op: 'exec', sql: 'COMMIT' });
      } catch (e) {
        // The rollback is guarded because the failure may BE the connection.
        // If ROLLBACK also throws, the original error is what the caller needs
        // to see; replacing it with "cannot rollback" would hide the cause.
        try {
          await this.send({ op: 'exec', sql: 'ROLLBACK' });
        } catch {
          /* the original error is the useful one */
        }
        throw e;
      }
    });
  }

  async closeAsync(): Promise<void> {
    if (this.closed) return;
    // A worker that has already died cannot answer, and waiting for it would
    // leave `closed` false forever — the handle stuck half-open, refusing
    // nothing and doing nothing. Terminating is still right.
    if (!this.failure) await this.enqueue(() => this.send({ op: 'close' }));
    this.closed = true;
    this.worker.terminate();
    this.failAll(new Error('database is closed'));
  }

  /** Only called by `openWorkerDb`, before the handle is exposed. */
  async _open(name: string): Promise<void> {
    await this.send({ op: 'open', name });
  }
}

/** Open a database on a worker that has already been constructed. */
export async function openWorkerDb(worker: WorkerLike, name: string): Promise<SQLiteDatabase> {
  const db = new WorkerDb(worker);
  await db._open(name);
  return db;
}
