/**
 * A stand-in for `platform/sqlite.worker.ts`, running node's SQLite.
 *
 * This exists so `WorkerDb` — the queue and the transaction handling that every
 * write in the app goes through — can be tested against a real engine rather
 * than against a mock that would agree with whatever the code did.
 *
 * The message protocol and the parameter coercion are copied from the real
 * worker deliberately, not imported: the real worker's module body calls
 * `sqlite3InitModule` and installs an OPFS VFS, neither of which exists in node.
 * That copy is the risk this file carries, so the ops and the `coerce` rules
 * below must be kept in step with `platform/sqlite.worker.ts` — a divergence
 * here is a place where a green test says nothing.
 *
 * Replies are delivered on a timer rather than synchronously or on a microtask.
 * A real `postMessage` crosses a thread and is delivered as a task, so every
 * pending microtask in the main thread runs first; answering sooner than that
 * narrows the window other code has to interleave into, which is precisely the
 * window the queue exists to close. `until()` in workerDb.test.ts turns the
 * event loop rather than draining microtasks for the same reason.
 *
 * What is NOT simulated is the structured clone. Messages arrive as the same
 * object that was posted, so a value the real boundary would refuse — a
 * function, a DOM node — passes here. Every parameter the app binds is a
 * string, number, null or boolean, so nothing in this app is exposed to that;
 * it is written down because it is the kind of gap that stops being harmless
 * the moment someone binds something new.
 */

import { createRequire } from 'node:module';
import type { WorkerLike, WorkerReply } from '../platform/workerDb';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (path: string) => RawDb;
};

interface RawDb {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
  close(): void;
}

/** Identical to `coerce` in platform/sqlite.worker.ts. See the note above. */
function coerce(params: unknown[]): unknown[] {
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    return p;
  });
}

export interface FakeWorkerOptions {
  /**
   * Stall the reply to any message whose SQL matches, until `release()` is
   * called. This is how a test creates the window a second caller could
   * interleave into — without it, every reply lands on the next microtask and
   * the queue is never under any pressure to work.
   */
  stallOn?: RegExp;
}

export class FakeSqliteWorker implements WorkerLike {
  onmessage: ((e: { data: WorkerReply }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;

  /** Every `sql` seen, in the order the worker received it. */
  readonly seen: string[] = [];
  terminated = false;

  private db: RawDb | null = null;
  private opts: FakeWorkerOptions;
  private held: (() => void)[] = [];
  private dead = false;

  constructor(opts: FakeWorkerOptions = {}) {
    this.opts = opts;
  }

  /** Let every stalled message through, in the order it arrived. */
  release(): void {
    const held = this.held;
    this.held = [];
    for (const h of held) h();
  }

  /** Number of messages currently stalled. */
  get stalled(): number {
    return this.held.length;
  }

  /**
   * Simulate the worker thread dying — see `WorkerDb`'s `onerror`.
   *
   * Everything after this is silently dropped, including anything already
   * stalled, because that is what a terminated thread does. An earlier version
   * kept answering, which meant `WorkerDb` could post to a "dead" worker and
   * still get a reply — so the test could not see that the adapter had no dead
   * flag and would hang on the next call.
   */
  die(message = 'worker died'): void {
    this.dead = true;
    this.held = [];
    this.onerror?.({ message });
  }

  postMessage(message: unknown): void {
    if (this.dead || this.terminated) return;
    const msg = message as { id: number; op: string; sql?: string; params?: unknown[]; name?: string };
    if (msg.sql) this.seen.push(msg.sql);

    const deliver = () => {
      let reply: WorkerReply;
      try {
        reply = { id: msg.id, result: this.handle(msg) };
      } catch (err) {
        // A string, not an Error, exactly as the real worker does: a structured
        // clone of an Error across a worker boundary loses the sqlite result
        // code and arrives as a bare "Error" that says nothing.
        reply = { id: msg.id, error: String((err as Error)?.message ?? err) };
      }
      this.onmessage?.({ data: reply });
    };

    if (this.opts.stallOn && msg.sql && this.opts.stallOn.test(msg.sql)) {
      this.held.push(deliver);
      return;
    }
    setTimeout(deliver, 0);
  }

  terminate(): void {
    this.terminated = true;
  }

  private handle(msg: {
    op: string;
    sql?: string;
    params?: unknown[];
    name?: string;
  }): unknown {
    switch (msg.op) {
      // No pragmas here, matching the real worker. An earlier version turned
      // `foreign_keys` on at open, which meant a connection that never received
      // CONNECTION_PRAGMAS still enforced them — exactly the bug
      // `applyConnectionPragmas` exists to prevent, hidden by the fake.
      case 'open':
        this.db ??= new DatabaseSync(':memory:');
        return null;

      case 'exec':
        this.require().exec(msg.sql!);
        return null;

      case 'run': {
        const r = this.require()
          .prepare(msg.sql!)
          .run(...(coerce(msg.params ?? []) as never[]));
        return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) };
      }

      case 'all':
        return this.require()
          .prepare(msg.sql!)
          .all(...(coerce(msg.params ?? []) as never[]));

      case 'first': {
        const r = this.require()
          .prepare(msg.sql!)
          .get(...(coerce(msg.params ?? []) as never[]));
        return r ?? null;
      }

      case 'close':
        this.db?.close();
        this.db = null;
        return null;

      // Stricter than the real worker, which has a closed union for `op` and
      // would fall off its switch returning undefined. An op that reached here
      // would mean the adapter and the worker had gone out of step, and a named
      // error says that where a silent `undefined` would not.
      default:
        throw new Error(`unknown op ${msg.op}`);
    }
  }

  private require(): RawDb {
    if (!this.db) throw new Error('database used before open');
    return this.db;
  }
}
