/**
 * Outbox queue tests.
 *
 * The queue's job is to make a lost network response harmless. Its failure
 * modes are all quiet: a row that is retried forever, a row that is never
 * retried, a child that dies of its parent's problem. Each test below names one.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  enqueue,
  ready,
  notReady,
  succeed,
  fail,
  dead,
  retryDead,
  depth,
  backoffMs,
  MAX_ATTEMPTS,
} from '../db/outbox';
import { _setDb } from '../db/database';
import { freshDb } from './fixtures';
import type { FakeDb } from './fakeSqlite';
import type { OutboxItem } from '../types';

let db: FakeDb;
const D = () => db as never;

beforeEach(async () => {
  db = await freshDb();
});

afterEach(async () => {
  _setDb(null);
  await db.closeAsync();
});

async function itemFor(uuid: string): Promise<OutboxItem> {
  const all = await ready(D());
  const found = all.find((i) => i.clientUuid === uuid);
  if (!found) throw new Error(`${uuid} not ready`);
  return found;
}

describe('enqueue', () => {
  it('replaces the payload rather than queueing a second copy', async () => {
    await enqueue(D(), 'annotation', 'a1', { polygon: 'v1' });
    await enqueue(D(), 'annotation', 'a1', { polygon: 'v2' });

    expect(await depth(D())).toBe(1);
    const [item] = await ready(D());
    expect(JSON.parse(item.payload).polygon).toBe('v2');
  });

  /**
   * A grower correcting a polygon is new information, so the row must be
   * treated as fresh. Without this the corrected polygon would inherit the
   * backoff and attempt count of the version that was failing, and could be
   * declared dead without ever having been sent in its corrected form.
   */
  it('resets attempts and backoff when a row is re-edited', async () => {
    await enqueue(D(), 'annotation', 'a1', { v: 1 });
    const item = await itemFor('a1');
    await fail(D(), { ...item, attempts: 5 }, 'network down');

    await enqueue(D(), 'annotation', 'a1', { v: 2 });

    const r = await db.getFirstAsync<{ attempts: number; next_attempt_at: number; last_error: string | null }>(
      'select attempts, next_attempt_at, last_error from outbox where client_uuid = ?',
      'a1',
    );
    expect(r?.attempts).toBe(0);
    expect(r?.next_attempt_at).toBe(0);
    expect(r?.last_error).toBeNull();
  });

  it('keeps the same uuid in two entities apart', async () => {
    await enqueue(D(), 'capture', 'x', { a: 1 });
    await enqueue(D(), 'annotation', 'x', { a: 2 });
    expect(await depth(D())).toBe(2);
  });
});

describe('ready', () => {
  /**
   * The ordering is load-bearing. A capture that reaches the server before its
   * session fails the foreign key, is counted as an error, and backs off — so a
   * pure ordering problem becomes a stall that lasts minutes.
   */
  it('returns parents before children regardless of insertion order', async () => {
    await enqueue(D(), 'measurement', 'm1', {});
    await enqueue(D(), 'annotation', 'a1', {});
    await enqueue(D(), 'capture', 'c1', {});
    await enqueue(D(), 'session', 's1', {});

    expect((await ready(D())).map((i) => i.entity)).toEqual([
      'session',
      'capture',
      'annotation',
      'measurement',
    ]);
  });

  it('excludes rows still in backoff and rows that have died', async () => {
    await enqueue(D(), 'session', 'live', {});
    await enqueue(D(), 'session', 'backoff', {});
    await enqueue(D(), 'session', 'dead', {});
    await db.runAsync('update outbox set next_attempt_at = ? where client_uuid = ?', Date.now() + 60_000, 'backoff');
    await db.runAsync('update outbox set attempts = ? where client_uuid = ?', MAX_ATTEMPTS, 'dead');

    expect((await ready(D())).map((i) => i.clientUuid)).toEqual(['live']);
  });
});

describe('notReady', () => {
  /**
   * This is what seeds the drain's blocked set, and it is the reason children
   * do not die of a parent's problem. A parent mid-backoff or already dead
   * never appears in ready() at all, so without notReady() its children look
   * unblocked. They get sent against a parent the server has never seen, fail
   * on the foreign key, and burn an attempt. Because backoff is jittered the
   * parent and child desynchronise immediately, so the child reaches
   * MAX_ATTEMPTS first and dies of something that was never its fault.
   */
  it('reports both backed-off and dead rows, which ready() omits entirely', async () => {
    await enqueue(D(), 'session', 'live', {});
    await enqueue(D(), 'session', 'backoff', {});
    await enqueue(D(), 'session', 'dead', {});
    await db.runAsync('update outbox set next_attempt_at = ? where client_uuid = ?', Date.now() + 60_000, 'backoff');
    await db.runAsync('update outbox set attempts = ? where client_uuid = ?', MAX_ATTEMPTS, 'dead');

    expect((await notReady(D())).sort()).toEqual(['backoff', 'dead']);
  });

  it('is empty when everything is ready, so it never blocks a healthy queue', async () => {
    await enqueue(D(), 'session', 's1', {});
    await enqueue(D(), 'capture', 'c1', {});
    expect(await notReady(D())).toEqual([]);
  });

  it('together with ready() partitions the queue with no row in both or neither', async () => {
    for (const u of ['a', 'b', 'c', 'd']) await enqueue(D(), 'session', u, {});
    await db.runAsync('update outbox set next_attempt_at = ? where client_uuid = ?', Date.now() + 1_000, 'b');
    await db.runAsync('update outbox set attempts = ? where client_uuid = ?', MAX_ATTEMPTS, 'c');
    // Backed off AND dead: must not be double-counted or fall through a gap.
    await db.runAsync(
      'update outbox set attempts = ?, next_attempt_at = ? where client_uuid = ?',
      MAX_ATTEMPTS,
      Date.now() + 1_000,
      'd',
    );

    const r = (await ready(D())).map((i) => i.clientUuid);
    const n = await notReady(D());
    expect([...r, ...new Set(n)].sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(r.filter((x) => n.includes(x))).toEqual([]);
  });
});

describe('fail and backoff', () => {
  it('increments attempts and pushes the row into the future', async () => {
    await enqueue(D(), 'session', 's1', {});
    const item = await itemFor('s1');
    const before = Date.now();
    await fail(D(), item, 'boom');

    const r = await db.getFirstAsync<{ attempts: number; next_attempt_at: number; last_error: string }>(
      'select attempts, next_attempt_at, last_error from outbox where client_uuid = ?',
      's1',
    );
    expect(r?.attempts).toBe(1);
    expect(r?.next_attempt_at).toBeGreaterThan(before);
    expect(r?.last_error).toBe('boom');
    expect(await ready(D())).toEqual([]);
  });

  it('truncates the error so one huge server response cannot bloat the queue table', async () => {
    await enqueue(D(), 'session', 's1', {});
    await fail(D(), await itemFor('s1'), 'x'.repeat(10_000));
    const r = await db.getFirstAsync<{ last_error: string }>(
      'select last_error from outbox where client_uuid = ?',
      's1',
    );
    expect(r?.last_error).toHaveLength(500);
  });
});

describe('backoffMs', () => {
  it('grows exponentially and then stops, so a row is never parked for hours', async () => {
    const cap = 30 * 60 * 1000;
    for (let a = 0; a <= 20; a++) {
      const v = backoffMs(a);
      expect(v).toBeGreaterThan(0);
      expect(v).toBeLessThanOrEqual(cap);
    }
    const early = Math.max(...Array.from({ length: 50 }, () => backoffMs(1)));
    const later = Math.min(...Array.from({ length: 50 }, () => backoffMs(6)));
    expect(later).toBeGreaterThan(early);
  });

  /**
   * A whole team walks out of the greenhouse at the same moment, so without
   * jitter every device retries in lockstep and the failures synchronise into a
   * thundering herd against the same endpoint.
   */
  it('is jittered, so devices that failed together do not retry together', () => {
    const s = new Set(Array.from({ length: 40 }, () => backoffMs(8)));
    expect(s.size).toBeGreaterThan(20);
  });

  it('never returns less than half the nominal delay', () => {
    for (let a = 0; a < 8; a++) {
      const nominal = Math.min(2_000 * 2 ** a, 30 * 60 * 1000);
      for (let i = 0; i < 25; i++) {
        expect(backoffMs(a)).toBeGreaterThanOrEqual(Math.floor(nominal * 0.5));
      }
    }
  });
});

describe('dead and retryDead', () => {
  /**
   * After twelve failures the cause is almost never transient. A queue that
   * hides a permanent failure behind an ever-growing backoff is
   * indistinguishable from a queue that is working, which is the worst possible
   * property for the thing holding a grower's unsynced measurements.
   */
  it('surfaces exhausted rows and can put them back', async () => {
    await enqueue(D(), 'session', 's1', {});
    await db.runAsync('update outbox set attempts = ? where client_uuid = ?', MAX_ATTEMPTS, 's1');

    expect((await dead(D())).map((i) => i.clientUuid)).toEqual(['s1']);
    expect(await ready(D())).toEqual([]);

    await retryDead(D());
    expect(await dead(D())).toEqual([]);
    expect((await ready(D())).map((i) => i.clientUuid)).toEqual(['s1']);
  });

  it('does not consider a row one attempt short of the limit to be dead', async () => {
    await enqueue(D(), 'session', 's1', {});
    await db.runAsync('update outbox set attempts = ? where client_uuid = ?', MAX_ATTEMPTS - 1, 's1');
    expect(await dead(D())).toEqual([]);
  });
});

describe('succeed', () => {
  it('removes the row so it is never sent twice', async () => {
    await enqueue(D(), 'session', 's1', {});
    const item = await itemFor('s1');
    await succeed(D(), item.id);
    expect(await depth(D())).toBe(0);
  });
});
