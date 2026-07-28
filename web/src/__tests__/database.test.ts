/**
 * Data-layer tests.
 *
 * These run the shipping SQL against a real SQLite engine (see fakeSqlite.ts).
 * Every test here corresponds to a way the device can silently lose a grower's
 * work; none of them check that a getter returns what a setter set.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  createSession,
  endSession,
  getOpenSession,
  insertCapture,
  insertAnnotation,
  insertMeasurement,
  commitUpload,
  commitAbandon,
  capturesPendingUpload,
  abandonedCaptures,
  bumpUploadAttempts,
  setCaptureUploadState,
  annotationsForCapture,
  lastMeasurementForPlant,
  cachePlants,
  findPlant,
  plantsOnBench,
  markSynced,
  pendingCounts,
  getCapture,
  _setDb,
} from '../db/database';
import { depth } from '../db/outbox';
import {
  freshDb,
  seedChain,
  session,
  capture,
  annotation,
  measurement,
} from './fixtures';
import type { FakeDb } from './fakeSqlite';

let db: FakeDb;

beforeEach(async () => {
  db = await freshDb();
});

afterEach(async () => {
  _setDb(null);
  await db.closeAsync();
});

async function outboxPayload(entity: string, uuid: string): Promise<any | null> {
  const r = await db.getFirstAsync<{ payload: string }>(
    'select payload from outbox where entity = ? and client_uuid = ?',
    entity,
    uuid,
  );
  return r ? JSON.parse(r.payload) : null;
}

describe('re-saving a row does not destroy its children', () => {
  /**
   * The bug this replaces: `insert or replace` is SQLite's REPLACE, which is
   * DELETE-then-INSERT. With `pragma foreign_keys = ON` the DELETE fires the
   * `on delete cascade` on annotations and measurements, so re-saving a capture
   * — which happens whenever a grower re-taps or the scale is recomputed —
   * silently wiped the label and the measurement hanging off it while the
   * server kept them. The device and server would then disagree permanently,
   * and nothing would report it.
   */
  it('re-inserting a capture keeps its annotation and measurement', async () => {
    await seedChain();
    expect(await annotationsForCapture('cap-1')).toHaveLength(1);

    await insertCapture(capture({ pxPerMm: 7.1, scaleMethod: 'fiducial' }));

    expect(await annotationsForCapture('cap-1')).toHaveLength(1);
    expect(await lastMeasurementForPlant('plant-1')).not.toBeNull();
    const c = await getCapture('cap-1');
    expect(c?.pxPerMm).toBe(7.1);
    expect(c?.scaleMethod).toBe('fiducial');
  });

  it('re-creating a session keeps its whole capture subtree', async () => {
    await seedChain();
    await createSession(session({ benchId: 'bench-2' }));

    expect(await getCapture('cap-1')).not.toBeNull();
    expect(await annotationsForCapture('cap-1')).toHaveLength(1);
    expect(await lastMeasurementForPlant('plant-1')).not.toBeNull();
  });

  it('re-inserting an annotation keeps its measurement', async () => {
    await seedChain();
    await insertAnnotation(annotation({ wasCorrected: true, source: 'grower_corrected' }));

    expect(await lastMeasurementForPlant('plant-1')).not.toBeNull();
    const [a] = await annotationsForCapture('cap-1');
    expect(a.wasCorrected).toBe(true);
    expect(a.source).toBe('grower_corrected');
  });
});

describe('the row and its outbox entry are written together', () => {
  it('a failed insert leaves neither the row nor a queued payload', async () => {
    // No session exists, so the capture's foreign key fails inside the
    // transaction. If the row and the enqueue were separate statements, the
    // queue could end up holding a payload for a row that does not exist.
    await expect(insertCapture(capture({ sessionId: 'nope' }))).rejects.toThrow();

    expect(await getCapture('cap-1')).toBeNull();
    expect(await depth(db as never)).toBe(0);
  });

  it('re-editing before sync replaces the payload instead of queueing a second', async () => {
    await createSession(session());
    await insertCapture(capture());
    await insertCapture(capture({ pxPerMm: 9.9 }));

    const rows = await db.getAllAsync<{ n: number }>(
      `select count(*) as n from outbox where entity = 'capture'`,
    );
    expect(rows[0].n).toBe(1);
    expect((await outboxPayload('capture', 'cap-1')).px_per_mm).toBe(9.9);
  });

  it('the capture payload carries the denormalised metrics the export filters on', async () => {
    await createSession(session());
    await insertCapture(capture());
    const p = await outboxPayload('capture', 'cap-1');

    // export_coco.py rejects a capture whose blur_score, highlight_fraction or
    // centre_occupancy is null. If the payload stopped sending them the export
    // would drop every capture and report it as a quality problem.
    expect(p.blur_score).toBe(900);
    expect(p.highlight_fraction).toBe(0.03);
    expect(p.centre_occupancy).toBe(0.45);
    expect(p.session_client_uuid).toBe('sess-1');
  });

  it('the annotation payload carries the tap, which is the whole assist metric', async () => {
    await seedChain();
    const p = await outboxPayload('annotation', 'ann-1');
    expect(p.tap_x).toBe(2140);
    expect(p.tap_y).toBe(2850);
    expect(p.capture_client_uuid).toBe('cap-1');
  });
});

describe('commitUpload', () => {
  /**
   * The stall this prevents: as two separate statements there is a window where
   * the capture is 'stored' — so capturesPendingUpload() never returns it again
   * — while its queued payload still has storage_path null, so drainOutbox()
   * skips it without burning an attempt. The row is then never retried, never
   * dead, and never visible anywhere.
   */
  it('moves the row and its payload to stored together', async () => {
    await createSession(session());
    await insertCapture(capture());
    await commitUpload('cap-1', 'org-1/sess-1/cap-1.jpg');

    const c = await getCapture('cap-1');
    expect(c?.uploadState).toBe('stored');
    expect(c?.storagePath).toBe('org-1/sess-1/cap-1.jpg');

    const p = await outboxPayload('capture', 'cap-1');
    expect(p.upload_state).toBe('stored');
    expect(p.storage_path).toBe('org-1/sess-1/cap-1.jpg');
  });

  it('leaves nothing half-applied if the payload rewrite throws', async () => {
    await createSession(session());
    await insertCapture(capture());
    // Corrupt the queued payload so JSON.parse throws inside the transaction,
    // after the capture row has already been updated.
    await db.runAsync(
      `update outbox set payload = 'not json' where entity = 'capture' and client_uuid = ?`,
      'cap-1',
    );

    await expect(commitUpload('cap-1', 'org-1/sess-1/cap-1.jpg')).rejects.toThrow();

    const c = await getCapture('cap-1');
    expect(c?.uploadState).toBe('pending');
    expect(c?.storagePath).toBeNull();
  });

  it('is harmless once the outbox row has already drained', async () => {
    await createSession(session());
    await insertCapture(capture());
    await db.runAsync(`delete from outbox where entity = 'capture'`);

    await expect(commitUpload('cap-1', 'k.jpg')).resolves.toBeUndefined();
    expect((await getCapture('cap-1'))?.uploadState).toBe('stored');
  });
});

describe('commitAbandon', () => {
  it('gives up on the image but keeps the record syncing', async () => {
    await seedChain();
    await commitAbandon('cap-1', 'local file missing');

    const c = await getCapture('cap-1');
    expect(c?.uploadState).toBe('abandoned');

    const p = await outboxPayload('capture', 'cap-1');
    expect(p.upload_state).toBe('abandoned');
    expect(p.storage_path).toBeNull();

    // Still queued, and its descendants still queued behind it. Dropping the
    // capture would discard a real measurement over one lost JPEG.
    expect(await depth(db as never)).toBe(4);
  });

  it('records the reason and makes the row immediately retryable', async () => {
    await createSession(session());
    await insertCapture(capture());
    await db.runAsync(
      `update outbox set next_attempt_at = ?, last_error = 'old'
        where entity = 'capture' and client_uuid = 'cap-1'`,
      Date.now() + 600_000,
    );

    await commitAbandon('cap-1', 'upload gave up after 8 tries');

    const r = await db.getFirstAsync<{ next_attempt_at: number; last_error: string }>(
      `select next_attempt_at, last_error from outbox where entity = 'capture' and client_uuid = 'cap-1'`,
    );
    expect(r?.next_attempt_at).toBe(0);
    expect(r?.last_error).toContain('upload gave up');
  });

  it('surfaces the capture in abandonedCaptures and drops it from the upload queue', async () => {
    await createSession(session());
    await insertCapture(capture());
    await commitAbandon('cap-1', 'gone');

    expect((await abandonedCaptures()).map((c) => c.clientUuid)).toEqual(['cap-1']);
    expect(await capturesPendingUpload()).toHaveLength(0);
  });
});

describe('capturesPendingUpload', () => {
  it("includes 'uploading', which means a previous run was killed mid-flight", async () => {
    await createSession(session());
    await insertCapture(capture());
    await setCaptureUploadState('cap-1', 'uploading');
    expect((await capturesPendingUpload()).map((c) => c.clientUuid)).toEqual(['cap-1']);
  });

  it("excludes 'stored' and 'abandoned', the two terminal states", async () => {
    await createSession(session());
    await insertCapture(capture({ clientUuid: 'cap-a' }));
    await insertCapture(capture({ clientUuid: 'cap-b' }));
    await commitUpload('cap-a', 'k.jpg');
    await commitAbandon('cap-b', 'gone');
    expect(await capturesPendingUpload()).toHaveLength(0);
  });

  it('returns oldest first, so a backlog drains in capture order', async () => {
    await createSession(session());
    await insertCapture(capture({ clientUuid: 'cap-late', capturedAt: '2026-07-28T09:00:00Z' }));
    await insertCapture(capture({ clientUuid: 'cap-early', capturedAt: '2026-07-28T07:00:00Z' }));
    expect((await capturesPendingUpload()).map((c) => c.clientUuid)).toEqual([
      'cap-early',
      'cap-late',
    ]);
  });
});

describe('upload attempt counting', () => {
  it('survives the state changes that happen between attempts', async () => {
    await createSession(session());
    await insertCapture(capture());
    expect(await bumpUploadAttempts('cap-1')).toBe(1);
    await setCaptureUploadState('cap-1', 'failed');
    expect(await bumpUploadAttempts('cap-1')).toBe(2);
    // insertCapture's ON CONFLICT must not reset the counter, or a grower
    // re-tapping a plant would grant the image unlimited upload retries.
    await insertCapture(capture());
    expect(await bumpUploadAttempts('cap-1')).toBe(3);
  });
});

describe('sessions', () => {
  it('getOpenSession finds the unended one and stops finding it after endSession', async () => {
    await createSession(session());
    expect((await getOpenSession())?.id).toBe('sess-1');
    await endSession('sess-1');
    expect(await getOpenSession()).toBeNull();
  });

  it('endSession re-queues the session with its ended_at', async () => {
    await createSession(session());
    await endSession('sess-1');
    const p = await outboxPayload('session', 'sess-1');
    expect(p.ended_at).toBeTruthy();
    expect(p.organisation_id).toBe('org-1');
  });
});

describe('plant cache', () => {
  const plants = [
    { id: 'p1', batchId: 'b1', benchId: 'bench-1', code: 'A-101', tagPayload: null, status: 'active' as const },
    { id: 'p2', batchId: 'b1', benchId: 'bench-1', code: 'A-1010', tagPayload: 'QR-XYZ', status: 'active' as const },
    { id: 'p3', batchId: 'b1', benchId: 'bench-2', code: 'B-200', tagPayload: null, status: 'discarded' as const },
  ];

  it('prefers an exact tag match, so the QR rollout is purely additive', async () => {
    await cachePlants(plants, { b1: 'BATCH-1' });
    const r = await findPlant('QR-XYZ');
    expect(r.map((p) => p.id)).toEqual(['p2']);
  });

  it('falls back to a code substring, shortest first', async () => {
    await cachePlants(plants);
    expect((await findPlant('A-101')).map((p) => p.code)).toEqual(['A-101', 'A-1010']);
  });

  it('hides discarded plants from search and from the bench list', async () => {
    await cachePlants(plants);
    expect(await findPlant('B-200')).toHaveLength(0);
    expect((await plantsOnBench('bench-2')).map((p) => p.id)).toEqual([]);
  });

  it('re-caching updates in place rather than accumulating duplicates', async () => {
    await cachePlants(plants);
    await cachePlants([{ ...plants[0], code: 'A-999' }]);
    expect((await findPlant('A-999')).map((p) => p.id)).toEqual(['p1']);
    const n = await db.getFirstAsync<{ n: number }>('select count(*) as n from plants_cache');
    expect(n?.n).toBe(3);
  });
});

describe('markSynced', () => {
  it('rejects an unknown entity instead of interpolating it into SQL', async () => {
    await expect(markSynced('captures; drop table captures', 'x')).rejects.toThrow(
      /unknown entity/,
    );
  });

  it('sets the flag on the right table', async () => {
    await seedChain();
    await markSynced('measurement', 'meas-1');
    const r = await db.getFirstAsync<{ synced: number }>(
      'select synced from measurements where client_uuid = ?',
      'meas-1',
    );
    expect(r?.synced).toBe(1);
  });
});

describe('pendingCounts', () => {
  it('reports the queue broken down by entity', async () => {
    await seedChain();
    await insertCapture(capture({ clientUuid: 'cap-2' }));
    expect(await pendingCounts()).toEqual({
      session: 1,
      capture: 2,
      annotation: 1,
      measurement: 1,
    });
  });
});

describe('measurement round trip', () => {
  it('preserves the ground-truth flag, which the model evaluation depends on', async () => {
    await createSession(session());
    await insertCapture(capture());
    await insertAnnotation(annotation());
    await insertMeasurement(measurement({ isGroundTruth: true, method: 'caliper' }));
    const m = await lastMeasurementForPlant('plant-1');
    expect(m?.isGroundTruth).toBe(true);
    expect(m?.method).toBe('caliper');
    expect((await outboxPayload('measurement', 'meas-1')).is_ground_truth).toBe(true);
  });

  it('returns the newest measurement for a plant, not the newest inserted', async () => {
    await createSession(session());
    await insertCapture(capture());
    await insertAnnotation(annotation());
    await insertMeasurement(measurement({ clientUuid: 'm-new', measuredAt: '2026-07-28T10:00:00Z', lengthPx: 300 }));
    await insertMeasurement(measurement({ clientUuid: 'm-old', measuredAt: '2026-07-20T10:00:00Z', lengthPx: 100 }));
    expect((await lastMeasurementForPlant('plant-1'))?.lengthPx).toBe(300);
  });
});
