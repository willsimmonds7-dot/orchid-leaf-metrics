/**
 * Outbox queue.
 *
 * The unique (entity, client_uuid) constraint means re-editing a row before it
 * syncs replaces the queued payload rather than queueing a second copy. Without
 * that, a grower who corrects a polygon three times offline would push three
 * versions on reconnect and the server would end up with whichever arrived last
 * — which is not necessarily the newest.
 *
 * Backoff is exponential with jitter. The jitter matters more than it looks: a
 * whole team walks out of the greenhouse at the same time, so without it every
 * device retries in lockstep and the failures synchronise.
 *
 * These take `SQLiteStatements`, not `SQLiteDatabase`: none of them opens a
 * transaction, and `enqueue` is called from inside one, where the handle it is
 * given is the transaction's rather than the database's. Narrowing the
 * parameter is what lets that call typecheck without also letting anything here
 * open a nested transaction.
 */

import type * as SQLite from '../platform/sqlite';
import { ENTITY_ORDER } from './localSchema';
import type { OutboxItem } from '../types';

/** Give up after this many attempts and surface the row for manual attention. */
export const MAX_ATTEMPTS = 12;

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 30 * 60 * 1000;

export function backoffMs(attempts: number): number {
  const exp = Math.min(BASE_DELAY_MS * 2 ** attempts, MAX_DELAY_MS);
  return Math.round(exp * (0.5 + Math.random() * 0.5));
}

export async function enqueue(
  db: SQLite.SQLiteStatements,
  entity: OutboxItem['entity'],
  clientUuid: string,
  payload: unknown,
): Promise<void> {
  await db.runAsync(
    `insert into outbox (entity, client_uuid, payload, attempts, next_attempt_at, created_at)
     values (?,?,?,0,0,?)
     on conflict (entity, client_uuid) do update set
       payload = excluded.payload,
       attempts = 0,
       last_error = null,
       next_attempt_at = 0`,
    entity,
    clientUuid,
    JSON.stringify(payload),
    Date.now(),
  );
}

/**
 * Ready rows, ordered by dependency rank then age.
 *
 * The ORDER BY is load-bearing, not cosmetic: a capture inserted before its
 * session would fail the server-side foreign key, get counted as an error, and
 * back off — turning a pure ordering problem into a stall. Sorting by
 * ENTITY_ORDER means parents always precede their children in one drain pass.
 */
export async function ready(db: SQLite.SQLiteStatements, limit = 50): Promise<OutboxItem[]> {
  const rows = await db.getAllAsync<Record<string, any>>(
    `select * from outbox where next_attempt_at <= ? and attempts < ? order by created_at asc`,
    Date.now(),
    MAX_ATTEMPTS,
  );
  const items = rows.map(rowToItem);
  items.sort((a, b) => {
    const ra = ENTITY_ORDER[a.entity] ?? 99;
    const rb = ENTITY_ORDER[b.entity] ?? 99;
    if (ra !== rb) return ra - rb;
    return a.createdAt - b.createdAt;
  });
  return items.slice(0, limit);
}

/**
 * client_uuids of every queued row that is NOT ready this cycle — either backed
 * off or dead.
 *
 * The drain needs this to seed its blocked set. Blocking children only on
 * parents it actually saw fail is not enough: a parent that is mid-backoff or
 * already dead does not appear in ready() at all, so its children look
 * unblocked, get attempted against a parent the server has never heard of, fail
 * with a foreign-key error, and burn an attempt. Because backoff is jittered,
 * parent and child desynchronise almost immediately, so the children march to
 * MAX_ATTEMPTS and die of a problem that was never theirs.
 */
export async function notReady(db: SQLite.SQLiteStatements): Promise<string[]> {
  const rows = await db.getAllAsync<{ client_uuid: string }>(
    'select client_uuid from outbox where next_attempt_at > ? or attempts >= ?',
    Date.now(),
    MAX_ATTEMPTS,
  );
  return rows.map((r) => r.client_uuid);
}

function rowToItem(r: Record<string, any>): OutboxItem {
  return {
    id: r.id,
    entity: r.entity,
    clientUuid: r.client_uuid,
    payload: r.payload,
    attempts: r.attempts,
    lastError: r.last_error,
    nextAttemptAt: r.next_attempt_at,
    createdAt: r.created_at,
  };
}

export async function succeed(db: SQLite.SQLiteStatements, id: number): Promise<void> {
  await db.runAsync('delete from outbox where id = ?', id);
}

export async function fail(
  db: SQLite.SQLiteStatements,
  item: OutboxItem,
  error: string,
): Promise<void> {
  const attempts = item.attempts + 1;
  await db.runAsync(
    'update outbox set attempts = ?, last_error = ?, next_attempt_at = ? where id = ?',
    attempts,
    error.slice(0, 500),
    Date.now() + backoffMs(attempts),
    item.id,
  );
}

/**
 * Rows that have exhausted MAX_ATTEMPTS. These are shown in a settings screen
 * rather than retried silently forever: after twelve failures the cause is
 * almost never transient, and a queue that hides a permanent failure behind an
 * ever-growing backoff looks identical to a queue that is working.
 */
export async function dead(db: SQLite.SQLiteStatements): Promise<OutboxItem[]> {
  const rows = await db.getAllAsync<Record<string, any>>(
    'select * from outbox where attempts >= ? order by created_at asc',
    MAX_ATTEMPTS,
  );
  return rows.map(rowToItem);
}

export async function retryDead(db: SQLite.SQLiteStatements): Promise<void> {
  await db.runAsync(
    'update outbox set attempts = 0, next_attempt_at = 0, last_error = null where attempts >= ?',
    MAX_ATTEMPTS,
  );
}

export async function depth(db: SQLite.SQLiteStatements): Promise<number> {
  const r = await db.getFirstAsync<{ n: number }>('select count(*) as n from outbox');
  return r?.n ?? 0;
}
