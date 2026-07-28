/**
 * Capture session tests.
 *
 * Sessions exist so that a systematic bias — one operator holding the phone
 * lower, one device with a different field of view, a protocol change mid-season
 * — can be attributed after the fact. Everything tested here follows from that:
 *
 *   - Opening must work offline, because a greenhouse has no signal and a
 *     session that needs the network would push every capture into no session at
 *     all, which is the state that makes bias unattributable.
 *   - A session left open across days groups nothing, so it expires.
 *   - An expired session is ENDED, not abandoned, or the server's count of
 *     rounds in progress grows without bound.
 *
 * These run against the real migrations through `freshDb()`, not a stub, because
 * `getOpenSession` and `endSession` are SQL and a hand-written double would
 * agree with whatever the SQL happened to do.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  ensureOpenSession,
  isStale,
  cacheIdentity,
  cachedIdentity,
  SESSION_MAX_AGE_MS,
  PROTOCOL_VERSION,
  type DeviceInfo,
} from '../capture/session';
import { createSession, getOpenSession, getMeta, setMeta } from '../db/database';
import { freshDb, session } from './fixtures';
import type { FakeDb } from './fakeSqlite';

const DEVICE: DeviceInfo = { appVersion: '0.1.0', deviceModel: 'iPhone15,2' };
const T0 = Date.parse('2026-07-28T08:00:00.000Z');

let db: FakeDb;

beforeEach(async () => {
  db = await freshDb();
});

describe('cacheIdentity', () => {
  it('stores the ids a session needs offline', async () => {
    await cacheIdentity('org-1', 'user-1');
    expect(await cachedIdentity()).toEqual({ orgId: 'org-1', operatorId: 'user-1' });
  });

  it('does not erase a good value when the lookup comes back null', async () => {
    // One sync against an expired token must not leave the device unable to
    // open a session at the bench tomorrow.
    await cacheIdentity('org-1', 'user-1');
    await cacheIdentity(null, null);
    expect(await cachedIdentity()).toEqual({ orgId: 'org-1', operatorId: 'user-1' });
  });

  it('updates each id independently', async () => {
    await cacheIdentity('org-1', 'user-1');
    await cacheIdentity(null, 'user-2');
    expect(await cachedIdentity()).toEqual({ orgId: 'org-1', operatorId: 'user-2' });
  });

  it('reports nulls when nothing has ever been cached', async () => {
    expect(await cachedIdentity()).toEqual({ orgId: null, operatorId: null });
  });
});

describe('isStale', () => {
  it('is false for a session opened moments ago', () => {
    expect(isStale(session({ startedAt: new Date(T0).toISOString() }), T0 + 60_000)).toBe(false);
  });

  it('is false one millisecond inside the limit', () => {
    const s = session({ startedAt: new Date(T0).toISOString() });
    expect(isStale(s, T0 + SESSION_MAX_AGE_MS - 1)).toBe(false);
  });

  it('is false exactly at the limit and true just past it', () => {
    // Pinning both sides, because a test on one side alone passes against `>`
    // and `>=` equally.
    const s = session({ startedAt: new Date(T0).toISOString() });
    expect(isStale(s, T0 + SESSION_MAX_AGE_MS)).toBe(false);
    expect(isStale(s, T0 + SESSION_MAX_AGE_MS + 1)).toBe(true);
  });

  it('is true for a session opened yesterday', () => {
    const s = session({ startedAt: new Date(T0).toISOString() });
    expect(isStale(s, T0 + 24 * 60 * 60 * 1000)).toBe(true);
  });

  it('is true for an unparseable timestamp', () => {
    expect(isStale(session({ startedAt: 'not a date' }), T0)).toBe(true);
  });

  it('is true for a session that claims to start in the future', () => {
    // A device whose clock has jumped is exactly the case where the session
    // should be reopened rather than trusted; treating a negative age as fresh
    // would keep the broken session in use indefinitely.
    const s = session({ startedAt: new Date(T0 + 60_000).toISOString() });
    expect(isStale(s, T0)).toBe(true);
  });

  it('is longer than a real bench round and shorter than the gap to the next', () => {
    expect(SESSION_MAX_AGE_MS).toBe(8 * 60 * 60 * 1000);
  });
});

describe('ensureOpenSession', () => {
  it('refuses when no organisation has ever been cached', async () => {
    const r = await ensureOpenSession(DEVICE, T0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toBe('no_identity');
  });

  it('does not create a session it cannot attribute', async () => {
    await ensureOpenSession(DEVICE, T0);
    expect(await getOpenSession()).toBeNull();
  });

  it('opens a session with no network, from the cache alone', async () => {
    await cacheIdentity('org-1', 'user-1');
    const r = await ensureOpenSession(DEVICE, T0);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.opened).toBe(true);
      expect(r.session.organisationId).toBe('org-1');
      expect(r.session.operatorId).toBe('user-1');
      expect(r.session.startedAt).toBe(new Date(T0).toISOString());
    }
  });

  it('opens without an operator, but never without an organisation', async () => {
    // The organisation decides which rows the data belongs to and RLS depends on
    // it. An unknown operator only weakens attribution.
    await cacheIdentity('org-1', null);
    const r = await ensureOpenSession(DEVICE, T0);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.session.operatorId).toBeNull();
  });

  it('stamps the protocol version, app version and device model', async () => {
    // The three things that make a mid-season step in the data explicable.
    await cacheIdentity('org-1', 'user-1');
    const r = await ensureOpenSession(DEVICE, T0);
    if (r.ok) {
      expect(r.session.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(r.session.appVersion).toBe('0.1.0');
      expect(r.session.deviceModel).toBe('iPhone15,2');
    }
  });

  it('persists the new session so a later call finds it', async () => {
    await cacheIdentity('org-1', 'user-1');
    const first = await ensureOpenSession(DEVICE, T0);
    const open = await getOpenSession();
    expect(first.ok && open?.id).toBe(first.ok ? first.session.id : null);
  });

  it('reuses a fresh session rather than opening a second', async () => {
    await cacheIdentity('org-1', 'user-1');
    const first = await ensureOpenSession(DEVICE, T0);
    const second = await ensureOpenSession(DEVICE, T0 + 60 * 60 * 1000);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.opened).toBe(false);
      expect(second.session.id).toBe(first.session.id);
    }
  });

  it('opens a new session once the old one has gone stale', async () => {
    await cacheIdentity('org-1', 'user-1');
    const first = await ensureOpenSession(DEVICE, T0);
    const second = await ensureOpenSession(DEVICE, T0 + SESSION_MAX_AGE_MS + 1);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.opened).toBe(true);
      expect(second.session.id).not.toBe(first.session.id);
    }
  });

  it('stamps ended_at on the stale session rather than abandoning it', async () => {
    // Asserted against the OLD row directly, not against what getOpenSession()
    // returns. That query is `where ended_at is null order by started_at desc
    // limit 1`, so it hands back the newest session whether or not the old one
    // was ever closed — an assertion phrased in terms of it cannot see an
    // abandoned row at all, and reads as passing while sessions leak.
    await cacheIdentity('org-1', 'user-1');
    const first = await ensureOpenSession(DEVICE, T0);
    if (!first.ok) throw new Error('expected the first session to open');
    await ensureOpenSession(DEVICE, T0 + SESSION_MAX_AGE_MS + 1);

    const row = await db.getFirstAsync<{ ended_at: string | null }>(
      'select ended_at from sessions where client_uuid = ?',
      first.session.id,
    );
    expect(row?.ended_at).toBeTruthy();
  });

  it('re-enqueues the ended session so the server learns the round finished', async () => {
    // Stamping ended_at locally and not telling the server leaves "sessions in
    // progress" a number that only ever grows. The outbox payload is the only
    // thing the server ever sees, so it is what gets asserted.
    await cacheIdentity('org-1', 'user-1');
    const first = await ensureOpenSession(DEVICE, T0);
    if (!first.ok) throw new Error('expected the first session to open');
    await ensureOpenSession(DEVICE, T0 + SESSION_MAX_AGE_MS + 1);

    const entry = await db.getFirstAsync<{ payload: string }>(
      "select payload from outbox where entity = 'session' and client_uuid = ?",
      first.session.id,
    );
    expect(entry).not.toBeNull();
    const payload = JSON.parse(entry!.payload) as { id: string; ended_at: string | null };
    expect(payload.id).toBe(first.session.id);
    expect(payload.ended_at).toBeTruthy();
  });

  it('leaves exactly one session open after the stale one is replaced', async () => {
    // The count is what an abandoned row shows up in. Two open sessions on the
    // device become two open sessions on the server.
    await cacheIdentity('org-1', 'user-1');
    const first = await ensureOpenSession(DEVICE, T0);
    const second = await ensureOpenSession(DEVICE, T0 + SESSION_MAX_AGE_MS + 1);
    const openRows = await db.getAllAsync<{ client_uuid: string }>(
      'select client_uuid from sessions where ended_at is null',
    );
    expect(openRows).toHaveLength(1);
    if (first.ok && second.ok) {
      expect(openRows[0]?.client_uuid).toBe(second.session.id);
      expect(openRows[0]?.client_uuid).not.toBe(first.session.id);
    }
  });

  it('replaces a session whose timestamp is unusable', async () => {
    await cacheIdentity('org-1', 'user-1');
    await createSession(session({ id: 'sess-bad', startedAt: 'not a date' }));
    const r = await ensureOpenSession(DEVICE, T0);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.opened).toBe(true);
      expect(r.session.id).not.toBe('sess-bad');
    }
  });

  it('carries the bench through when the device knows it', async () => {
    await cacheIdentity('org-1', 'user-1');
    const r = await ensureOpenSession({ ...DEVICE, benchId: 'bench-7' }, T0);
    if (r.ok) expect(r.session.benchId).toBe('bench-7');
  });

  it('records a null bench rather than inventing one', async () => {
    await cacheIdentity('org-1', 'user-1');
    const r = await ensureOpenSession(DEVICE, T0);
    if (r.ok) expect(r.session.benchId).toBeNull();
  });

  it('gives each session a distinct id', async () => {
    await cacheIdentity('org-1', 'user-1');
    const ids = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const r = await ensureOpenSession(DEVICE, T0 + i * (SESSION_MAX_AGE_MS + 1));
      if (r.ok) ids.add(r.session.id);
    }
    expect(ids.size).toBe(5);
  });

  it('reads the identity keys the sync engine writes', async () => {
    // The two halves of the offline handshake, asserted against the literal key
    // names: a rename on one side and not the other leaves the device unable to
    // open a session, with no error anywhere to explain why.
    await setMeta('organisation_id', 'org-9');
    const r = await ensureOpenSession(DEVICE, T0);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.session.organisationId).toBe('org-9');
    await cacheIdentity('org-9', 'user-9');
    expect(await getMeta('operator_id')).toBe('user-9');
  });
});

/**
 * The handover rules cannot see this door.
 *
 * `handoverDecision` correctly admits a new operator over an EMPTY queue —
 * there is nothing queued to misattribute. But the open session is not in the
 * queue. It sits in the sessions table with `ended_at` null and survives a
 * sign-out untouched, so without an identity check the newly admitted operator
 * inherits it and every capture they take is stamped with the previous
 * operator's id. Same corruption, different route, and this one leaves rows
 * that are internally consistent and simply name the wrong person.
 */
describe('ensureOpenSession and the operator it names', () => {
  it('does not hand a session to an operator it does not belong to', async () => {
    await cacheIdentity('org-1', 'anna');
    const anna = await ensureOpenSession(DEVICE, T0);
    expect(anna.ok).toBe(true);

    // Anna syncs, the queue drains, she signs out. Bram signs in four hours
    // later and is correctly admitted — nothing is queued.
    await cacheIdentity('org-1', 'bram');
    const bram = await ensureOpenSession(DEVICE, T0 + 4 * 60 * 60 * 1000);

    expect(bram.ok).toBe(true);
    if (bram.ok && anna.ok) {
      expect(bram.opened).toBe(true);
      expect(bram.session.id).not.toBe(anna.session.id);
      expect(bram.session.operatorId).toBe('bram');
    }
  });

  it('ends the previous operator session rather than abandoning it', async () => {
    // `endSession` stamps `ended_at` and re-enqueues, so the server learns the
    // round finished. Silently opening a second session would leave the first
    // open forever and make "sessions in progress" meaningless.
    await cacheIdentity('org-1', 'anna');
    const anna = await ensureOpenSession(DEVICE, T0);
    await cacheIdentity('org-1', 'bram');
    await ensureOpenSession(DEVICE, T0 + 60 * 1000);

    const rows = await db.getAllAsync<Record<string, unknown>>('select * from sessions');
    const annas = rows.find((r) => r.client_uuid === (anna.ok ? anna.session.id : ''));
    expect(annas?.ended_at).toBeTruthy();
  });

  it('does not hand a session across a change of organisation', async () => {
    await cacheIdentity('org-1', 'anna');
    const first = await ensureOpenSession(DEVICE, T0);
    // The same person, now in a different organisation. The operator matches;
    // the session must still not be reused, because its rows would be written
    // against an org this token cannot reach.
    await cacheIdentity('org-2', 'anna');
    const second = await ensureOpenSession(DEVICE, T0 + 60 * 1000);
    expect(second.ok && second.opened).toBe(true);
    if (second.ok) expect(second.session.organisationId).toBe('org-2');
    if (first.ok && second.ok) expect(second.session.id).not.toBe(first.session.id);
  });

  it('still reuses a session for the operator who opened it', async () => {
    // The check must not churn a new session on every capture. This is the
    // common path and it stays cheap.
    await cacheIdentity('org-1', 'anna');
    const first = await ensureOpenSession(DEVICE, T0);
    const second = await ensureOpenSession(DEVICE, T0 + 60 * 60 * 1000);
    expect(second.ok && second.opened).toBe(false);
    if (first.ok && second.ok) expect(second.session.id).toBe(first.session.id);
  });

  it('reuses a session on a device that has never cached an operator', async () => {
    // Only the org was ever cached — an old build, or a profile with no
    // operator id. The session's own operator came from that same empty cache,
    // so there is nothing to disagree with and ending it would open a fresh
    // session on every single capture.
    await cacheIdentity('org-1', null);
    const first = await ensureOpenSession(DEVICE, T0);
    const second = await ensureOpenSession(DEVICE, T0 + 60 * 1000);
    expect(second.ok && second.opened).toBe(false);
    if (first.ok && second.ok) expect(second.session.id).toBe(first.session.id);
  });
});
