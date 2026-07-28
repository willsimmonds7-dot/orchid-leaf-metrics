/**
 * Sync engine tests.
 *
 * The engine is where the offline design either holds or quietly loses a
 * grower's morning. Its dangerous behaviours are not "does the row arrive" but
 * "what happens when it half-arrives": a lost response, a killed process, a
 * parent that failed, an image that no longer exists on disk. Those are what is
 * tested here.
 *
 * Supabase and the filesystem are mocked; SQLite is real (see fakeSqlite.ts), so
 * every claim about queue state is checked against the engine that runs it.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const rpc = vi.fn();
const upload = vi.fn();
const blobInfo = vi.fn();
const readBlob = vi.fn();
const isAdmitted = vi.fn();

vi.mock('../sync/supabaseClient', () => ({
  supabase: {
    rpc: (...a: unknown[]) => rpc(...a),
    storage: { from: () => ({ upload: (...a: unknown[]) => upload(...a) }) },
  },
  CAPTURES_BUCKET: 'captures',
  storageKey: (org: string, sess: string, uuid: string) => `${org}/${sess}/${uuid}.jpg`,
  isAdmitted: () => isAdmitted(),
}));

// OPFS does not exist under vitest's node environment, so the blob store is
// mocked rather than exercised. Its own behaviour — that a zero-length file
// reports as absent, that a missing directory does not throw — is a separate
// concern from what this file tests, which is what the engine DOES with the
// answer.
vi.mock('../platform/blobStore', () => ({
  blobInfo: (...a: unknown[]) => blobInfo(...a),
  readBlob: (...a: unknown[]) => readBlob(...a),
}));

const { sync, MAX_UPLOAD_ATTEMPTS } = await import('../sync/syncEngine');
const {
  _setDb,
  createSession,
  insertCapture,
  insertAnnotation,
  insertMeasurement,
  getCapture,
  commitUpload,
} = await import('../db/database');
const { depth, MAX_ATTEMPTS } = await import('../db/outbox');
const { freshDb, session, capture, annotation, measurement } = await import('./fixtures');
type FakeDb = Awaited<ReturnType<typeof freshDb>>;

let db: FakeDb;

beforeEach(async () => {
  db = await freshDb();
  vi.clearAllMocks();
  isAdmitted.mockResolvedValue(true);
  blobInfo.mockResolvedValue({ exists: true, size: 10 });
  readBlob.mockResolvedValue(new ArrayBuffer(10));
  upload.mockResolvedValue({ error: null });
  rpc.mockResolvedValue({ error: null });
});

afterEach(async () => {
  _setDb(null);
  await db.closeAsync();
});

async function seedFullChain(): Promise<void> {
  await createSession(session());
  await insertCapture(capture());
  await insertAnnotation(annotation());
  await insertMeasurement(measurement());
}

async function attemptsOf(uuid: string): Promise<number> {
  const r = await db.getFirstAsync<{ attempts: number }>(
    'select attempts from outbox where client_uuid = ?',
    uuid,
  );
  return r?.attempts ?? -1;
}

describe('the happy path', () => {
  it('uploads the image, then drains the whole chain in dependency order', async () => {
    await seedFullChain();
    const r = await sync('org-1');

    expect(r.ran).toBe(true);
    expect(r.imagesUploaded).toBe(1);
    expect(r.rowsSynced).toBe(4);
    expect(r.remaining).toBe(0);
    expect(rpc.mock.calls.map((c) => c[0])).toEqual([
      'sync_session',
      'sync_capture',
      'sync_annotation',
      'sync_measurement',
    ]);
  });

  /**
   * Images before rows. The alternative — sync the row, then upload, then patch
   * the path — leaves a window in which the server holds a capture pointing at
   * nothing, and every consumer of the data has to defend against it forever.
   */
  it('sends the capture row only after its storage_path exists', async () => {
    await seedFullChain();
    await sync('org-1');

    const captureCall = rpc.mock.calls.find((c) => c[0] === 'sync_capture');
    expect(captureCall?.[1].p.storage_path).toBe('org-1/sess-1/cap-1.jpg');
    expect(captureCall?.[1].p.upload_state).toBe('stored');
  });

  it('uses the storage key layout the RLS policy authorises from', async () => {
    await seedFullChain();
    await sync('org-1');
    // The policy reads the first path segment as the organisation id.
    expect(upload.mock.calls[0][0]).toBe('org-1/sess-1/cap-1.jpg');
    expect(upload.mock.calls[0][2]).toMatchObject({ upsert: true });
  });
});

describe('single-flight', () => {
  /**
   * Reconnect events, app foregrounding and the periodic timer all fire at the
   * same moment when a grower walks out of the greenhouse. Concurrent drains
   * would read the same ready() set and send every row twice.
   */
  it('refuses to start a second cycle while one is running', async () => {
    await seedFullChain();
    // One gate that every RPC awaits, not one per call: with a fresh promise
    // per call, releasing the latest would leave the earlier ones pending and
    // the first sync would never finish.
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    rpc.mockImplementation(async () => { await gate; return { error: null }; });

    const first = sync('org-1');
    await new Promise((r) => setTimeout(r, 5));
    const second = await sync('org-1');

    expect(second.ran).toBe(false);
    expect(second.reason).toBe('already-running');

    release();
    expect((await first).rowsSynced).toBe(4);
  });

  it('releases the lock even when the cycle throws', async () => {
    await seedFullChain();
    // Make drainOutbox throw outright rather than fail a row.
    await db.execAsync('drop table outbox');
    await expect(sync('org-1')).rejects.toThrow();

    // If the lock had leaked this would report 'already-running' instead, and
    // the device would never sync again until the app was restarted.
    isAdmitted.mockResolvedValue(false);
    expect((await sync('org-1')).reason).toBe('signed-out');
  });
});

describe('a capture whose image has not uploaded yet', () => {
  /**
   * Not an error, so it must not burn an attempt — a slow upload on a bad link
   * would otherwise march a perfectly good row toward the dead list. But its
   * descendants must be blocked too: on the common path (large image, weak
   * signal) every annotation and measurement in the session would otherwise
   * burn an attempt on every single cycle and die of the parent's slowness.
   */
  it('is skipped along with all its descendants, and nothing burns an attempt', async () => {
    await seedFullChain();
    upload.mockResolvedValue({ error: new Error('offline') });

    const r = await sync('org-1');

    expect(rpc.mock.calls.map((c) => c[0])).toEqual(['sync_session']);
    expect(r.rowsSynced).toBe(1);
    expect(r.rowsFailed).toBe(0);
    expect(await attemptsOf('cap-1')).toBe(0);
    expect(await attemptsOf('ann-1')).toBe(0);
    expect(await attemptsOf('meas-1')).toBe(0);
  });

  it('sends everything on the next cycle once the image lands', async () => {
    await seedFullChain();
    upload.mockResolvedValueOnce({ error: new Error('offline') });
    await sync('org-1');

    const r = await sync('org-1');
    expect(r.rowsSynced).toBe(3);
    expect(r.remaining).toBe(0);
  });
});

describe('block propagation', () => {
  /**
   * The block must carry more than one generation. If a failed capture only
   * stopped its annotations, each annotation's MEASUREMENT would still be sent,
   * fail server-side for the parent's reason, and lengthen its own backoff for
   * a problem that was never its own.
   */
  it('a failed capture stops its annotation AND its measurement', async () => {
    await seedFullChain();
    rpc.mockImplementation(async (name: string) =>
      name === 'sync_capture' ? { error: new Error('server said no') } : { error: null },
    );

    const r = await sync('org-1');

    expect(rpc.mock.calls.map((c) => c[0])).toEqual(['sync_session', 'sync_capture']);
    expect(r.rowsFailed).toBe(1);
    expect(await attemptsOf('cap-1')).toBe(1);
    expect(await attemptsOf('ann-1')).toBe(0);
    expect(await attemptsOf('meas-1')).toBe(0);
  });

  /**
   * The regression that motivated notReady(). A parent already in backoff never
   * appears in ready() at all, so a drain that only blocked on failures it
   * observed this cycle would see the children as unblocked, send them against
   * a parent the server has never heard of, and burn an attempt on each. Backoff
   * is jittered, so parent and child desynchronise immediately and the children
   * reach MAX_ATTEMPTS first.
   */
  it('a parent already in backoff still blocks its children', async () => {
    await seedFullChain();
    await commitUpload('cap-1', 'org-1/sess-1/cap-1.jpg');
    await db.runAsync(
      'update outbox set attempts = 3, next_attempt_at = ? where client_uuid = ?',
      Date.now() + 300_000,
      'cap-1',
    );

    const r = await sync('org-1');

    expect(rpc.mock.calls.map((c) => c[0])).toEqual(['sync_session']);
    expect(await attemptsOf('ann-1')).toBe(0);
    expect(await attemptsOf('meas-1')).toBe(0);
    expect(r.rowsFailed).toBe(0);
  });

  it('a parent that has already died blocks its children rather than killing them too', async () => {
    await seedFullChain();
    await commitUpload('cap-1', 'k.jpg');
    await db.runAsync('update outbox set attempts = ? where client_uuid = ?', MAX_ATTEMPTS, 'cap-1');

    await sync('org-1');

    expect(rpc.mock.calls.map((c) => c[0])).toEqual(['sync_session']);
    expect(await attemptsOf('ann-1')).toBe(0);
    expect(await attemptsOf('meas-1')).toBe(0);
  });
});

describe('a row that succeeded server-side', () => {
  /**
   * markSynced() only maintains a local display flag. If a throw from it were
   * treated as a sync failure, fail() would be called on a row the server has
   * already accepted: an attempt burned, the row re-sent next cycle, and every
   * child blocked behind a parent that is perfectly fine.
   */
  it('is removed from the queue even if the local synced flag cannot be written', async () => {
    await createSession(session());
    // Drop the table markSynced writes to, so it throws after the RPC returns.
    await db.execAsync('drop table sessions');

    const r = await sync('org-1');

    expect(r.rowsSynced).toBe(1);
    expect(r.rowsFailed).toBe(0);
    expect(await depth(db as never)).toBe(0);
  });
});

describe('an image that can never be uploaded', () => {
  /**
   * Terminal, not a retry. 'failed' is included in capturesPendingUpload(), so
   * a missing file left in that state would be re-examined every cycle, its
   * outbox row skipped every cycle without ever burning an attempt, and it would
   * never appear in dead() — permanently stuck while looking exactly like a row
   * that is in progress.
   */
  it('is abandoned immediately when the local file is gone', async () => {
    await seedFullChain();
    blobInfo.mockResolvedValue({ exists: false, size: 0 });

    await sync('org-1');

    expect((await getCapture('cap-1'))?.uploadState).toBe('abandoned');
    expect(upload).not.toHaveBeenCalled();
  });

  it('still syncs the row and its descendants, because the measurement is real', async () => {
    await seedFullChain();
    blobInfo.mockResolvedValue({ exists: false, size: 0 });

    const r = await sync('org-1');

    expect(rpc.mock.calls.map((c) => c[0])).toEqual([
      'sync_session',
      'sync_capture',
      'sync_annotation',
      'sync_measurement',
    ]);
    const p = rpc.mock.calls.find((c) => c[0] === 'sync_capture')?.[1].p;
    expect(p.storage_path).toBeNull();
    expect(p.upload_state).toBe('abandoned');
    expect(r.remaining).toBe(0);
  });

  it('retries a transient failure and only abandons at the attempt limit', async () => {
    await seedFullChain();
    upload.mockResolvedValue({ error: new Error('timeout') });

    for (let i = 0; i < MAX_UPLOAD_ATTEMPTS - 1; i++) {
      await sync('org-1');
      expect((await getCapture('cap-1'))?.uploadState).toBe('failed');
    }
    await sync('org-1');
    expect((await getCapture('cap-1'))?.uploadState).toBe('abandoned');
  });
});

describe('an unroutable entity', () => {
  it('fails the row rather than dropping it silently', async () => {
    await createSession(session());
    await db.runAsync(`update outbox set entity = 'gadget' where client_uuid = 'sess-1'`);

    const r = await sync('org-1');

    expect(r.rowsFailed).toBe(1);
    expect(rpc).not.toHaveBeenCalled();
    const row = await db.getFirstAsync<{ last_error: string }>(
      'select last_error from outbox where client_uuid = ?',
      'sess-1',
    );
    expect(row?.last_error).toContain('no rpc for entity');
  });
});

describe('signed out', () => {
  it('does not touch the queue at all', async () => {
    await seedFullChain();
    isAdmitted.mockResolvedValue(false);

    const r = await sync('org-1');

    expect(r.ran).toBe(false);
    expect(r.reason).toBe('signed-out');
    expect(upload).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(await depth(db as never)).toBe(4);
  });
});

describe('retrying after a lost response', () => {
  /**
   * The defining offline failure: the request commits server-side but the
   * response never arrives. The device cannot tell that apart from a request
   * that never left, so it must be free to send again — and the second send has
   * to be byte-identical, because the server upserts on client_uuid.
   */
  it('re-sends the identical payload, which the server upserts', async () => {
    await seedFullChain();
    rpc.mockImplementationOnce(async () => ({ error: null })) // session ok
      .mockImplementationOnce(async () => { throw new Error('socket hang up'); });

    await sync('org-1');
    const firstCapture = rpc.mock.calls.find((c) => c[0] === 'sync_capture')?.[1];

    rpc.mockReset();
    rpc.mockResolvedValue({ error: null });
    await db.runAsync('update outbox set next_attempt_at = 0');
    await sync('org-1');
    const secondCapture = rpc.mock.calls.find((c) => c[0] === 'sync_capture')?.[1];

    expect(secondCapture).toEqual(firstCapture);
  });
});
