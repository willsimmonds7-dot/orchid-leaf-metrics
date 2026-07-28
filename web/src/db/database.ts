/**
 * Local database access.
 *
 * Every write is local-first and unconditional: the grower is standing in a
 * greenhouse with no signal, so a write that depends on the network is a write
 * that loses data. Each mutation writes the row AND enqueues an outbox entry in
 * the SAME transaction. If those two were separate, a crash between them would
 * either lose the row or lose the sync, and the failure would be silent.
 *
 * None of these writes use `insert or replace`, which is the obvious way to
 * express "save this row again" and is wrong here. SQLite implements REPLACE as
 * DELETE-then-INSERT, and with `pragma foreign_keys = ON` a DELETE fires the
 * `on delete cascade` declared on the child tables. Re-saving a capture would
 * therefore silently destroy its annotations and measurements locally while the
 * server kept them — the device and the server would disagree, and the grower
 * would see their work vanish. `on conflict (...) do update` updates in place
 * and fires no cascade.
 *
 * Every transaction body below writes through the `tx` handle it is given, not
 * through the `db` it closes over. That is not a style choice: the outer handle
 * queues, and the queue is being held by the transaction that is waiting for
 * the body, so a body statement issued on `db` would wait for itself. `tx` is
 * also the only handle that cannot open a second transaction — the type has no
 * `withTransactionAsync` — which is what stops a nested BEGIN being written by
 * accident. See `platform/workerDb.ts`.
 */

import * as SQLite from '../platform/sqlite';
import { CONNECTION_PRAGMAS, MIGRATIONS, SCHEMA_VERSION } from './localSchema';
import { dead, enqueue, retryDead } from './outbox';
import { resolveScale } from '../measure/scale';
import type {
  BatchScale,
  Capture,
  CaptureSession,
  LeafAnnotation,
  Measurement,
  Plant,
  QualityMetrics,
  ResolvedScale,
  ScaleMethod,
  SiteScaleSettings,
  OutboxItem,
  Uuid,
} from '../types';

let _db: SQLite.SQLiteDatabase | null = null;
let _opening: Promise<SQLite.SQLiteDatabase> | null = null;

/**
 * The in-flight promise is cached, not just the result. App start fires several
 * independent callers at once (session restore, plant cache, sync timer); with
 * only the result cached, all of them would race past the `if (_db)` check and
 * each run migrate() concurrently on the same file.
 */
export async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (_db) return _db;
  if (_opening) return _opening;
  _opening = (async () => {
    const db = await SQLite.openDatabaseAsync('orchid.db');
    // Before migrate(), not after: the migration DDL and any future data
    // backfill must run under the same foreign key enforcement the app does.
    await applyConnectionPragmas(db);
    await migrate(db);
    _db = db;
    return db;
  })();
  try {
    return await _opening;
  } finally {
    _opening = null;
  }
}

/**
 * Applied on every connection open. See CONNECTION_PRAGMAS in localSchema.ts for
 * why this is not part of a migration — briefly, `foreign_keys` is per-connection
 * and defaults to off, so putting it in a migration turned enforcement off for
 * every launch after the first.
 *
 * Exported so a test can drive it directly. `_setDb` bypasses `getDb` entirely,
 * which means no test that uses the fake database exercises the open path.
 */
export async function applyConnectionPragmas(db: SQLite.SQLiteDatabase): Promise<void> {
  await db.execAsync(CONNECTION_PRAGMAS);
}

/**
 * user_version is SQLite's own integer, so the migration state lives in the
 * same file as the data it describes. A separate table would be one more thing
 * that can be out of step with the schema it claims to version.
 */
async function migrate(db: SQLite.SQLiteDatabase): Promise<void> {
  const row = await db.getFirstAsync<{ user_version: number }>('pragma user_version');
  const current = row?.user_version ?? 0;
  if (current >= SCHEMA_VERSION) return;

  for (let v = current; v < MIGRATIONS.length; v++) {
    await db.execAsync(MIGRATIONS[v]);
  }
  await db.execAsync(`pragma user_version = ${SCHEMA_VERSION}`);
}

/** Test seam: lets the sync and outbox tests run against an in-memory db. */
export function _setDb(db: SQLite.SQLiteDatabase | null): void {
  _db = db;
}

function nowIso(): string {
  return new Date().toISOString();
}

// ------------------------------------------------------------------ sessions

export async function createSession(s: CaptureSession): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async (tx) => {
    await tx.runAsync(
      `insert into sessions
         (client_uuid, organisation_id, bench_id, operator_id, started_at,
          ended_at, protocol_version, app_version, device_model, synced)
       values (?,?,?,?,?,?,?,?,?,0)
       on conflict (client_uuid) do update set
         bench_id = excluded.bench_id,
         operator_id = excluded.operator_id,
         ended_at = excluded.ended_at,
         synced = 0`,
      s.id,
      s.organisationId,
      s.benchId,
      s.operatorId,
      s.startedAt,
      s.endedAt,
      s.protocolVersion,
      s.appVersion,
      s.deviceModel,
    );
    await enqueue(tx, 'session', s.id, {
      id: s.id,
      organisation_id: s.organisationId,
      bench_id: s.benchId,
      operator_id: s.operatorId,
      started_at: s.startedAt,
      ended_at: s.endedAt,
      protocol_version: s.protocolVersion,
      app_version: s.appVersion,
      device_model: s.deviceModel,
    });
  });
}

export async function endSession(sessionId: Uuid): Promise<void> {
  const db = await getDb();
  const endedAt = nowIso();
  await db.withTransactionAsync(async (tx) => {
    await tx.runAsync('update sessions set ended_at = ?, synced = 0 where client_uuid = ?', endedAt, sessionId);
    const row = await tx.getFirstAsync<Record<string, unknown>>(
      'select * from sessions where client_uuid = ?',
      sessionId,
    );
    if (!row) return;
    await enqueue(tx, 'session', sessionId, {
      id: row.client_uuid,
      organisation_id: row.organisation_id,
      bench_id: row.bench_id,
      operator_id: row.operator_id,
      started_at: row.started_at,
      ended_at: endedAt,
      protocol_version: row.protocol_version,
      app_version: row.app_version,
      device_model: row.device_model,
    });
  });
}

export async function getOpenSession(): Promise<CaptureSession | null> {
  const db = await getDb();
  const r = await db.getFirstAsync<Record<string, any>>(
    'select * from sessions where ended_at is null order by started_at desc limit 1',
  );
  if (!r) return null;
  return {
    id: r.client_uuid,
    organisationId: r.organisation_id,
    benchId: r.bench_id,
    operatorId: r.operator_id,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    protocolVersion: r.protocol_version,
    appVersion: r.app_version,
    deviceModel: r.device_model,
  };
}

// ------------------------------------------------------------------ captures

/**
 * The image file itself is NOT in the payload — only `local_uri`, which is
 * meaningless server-side. The sync engine uploads the binary to Storage first
 * and fills in storage_path. Putting a base64 image in the outbox would make
 * the queue table grow by megabytes per capture and make every retry re-send
 * the whole image.
 */
export async function insertCapture(c: Capture): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async (tx) => {
    await tx.runAsync(
      `insert into captures
         (client_uuid, session_uuid, plant_id, captured_at, local_uri, storage_path,
          image_width, image_height, quality_json, quality_passed, px_per_mm,
          scale_method, scale_confidence, device_pitch_deg, device_roll_deg,
          upload_state, synced)
       values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)
       on conflict (client_uuid) do update set
         plant_id = excluded.plant_id,
         px_per_mm = excluded.px_per_mm,
         scale_method = excluded.scale_method,
         scale_confidence = excluded.scale_confidence,
         synced = 0`,
      c.clientUuid,
      c.sessionId,
      c.plantId,
      c.capturedAt,
      c.localUri,
      c.storagePath,
      c.imageWidth,
      c.imageHeight,
      JSON.stringify(c.quality),
      c.qualityPassed ? 1 : 0,
      c.pxPerMm,
      c.scaleMethod,
      c.scaleConfidence,
      c.devicePitchDeg,
      c.deviceRollDeg,
      c.uploadState,
    );
    await enqueue(tx, 'capture', c.clientUuid, capturePayload(c));
  });
}

/**
 * Record a successful image upload: local row and queued payload together.
 *
 * These MUST be one transaction. As two statements there is a window in which
 * the capture is 'stored' — so capturesPendingUpload() will never look at it
 * again — while its outbox payload still says storage_path is null, so
 * drainOutbox() skips it without burning an attempt. The row would then sit in
 * the queue forever, never retried, never dead, never visible: the capture and
 * everything hanging off it silently lost. A phone being killed between two
 * awaits is routine, not exotic.
 */
export async function commitUpload(clientUuid: Uuid, storagePath: string): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async (tx) => {
    await tx.runAsync(
      `update captures set storage_path = ?, upload_state = 'stored' where client_uuid = ?`,
      storagePath,
      clientUuid,
    );
    await patchCapturePayload(tx, clientUuid, {
      storage_path: storagePath,
      upload_state: 'stored',
    });
  });
}

/**
 * Give up on the image but NOT on the record, atomically.
 *
 * The capture row still carries the quality metrics and is the parent of a real
 * annotation and measurement, so it must still sync — otherwise one lost JPEG
 * discards the grower's actual measurement and blocks every descendant behind a
 * parent that can never succeed.
 */
export async function commitAbandon(clientUuid: Uuid, reason: string): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async (tx) => {
    await tx.runAsync(
      `update captures set upload_state = 'abandoned' where client_uuid = ?`,
      clientUuid,
    );
    await patchCapturePayload(
      tx,
      clientUuid,
      { storage_path: null, upload_state: 'abandoned' },
      `image abandoned: ${reason}`.slice(0, 500),
    );
  });
}

/** Rewrite fields of a queued capture payload without re-queueing it. */
async function patchCapturePayload(
  db: SQLite.SQLiteStatements,
  clientUuid: Uuid,
  patch: Record<string, unknown>,
  lastError: string | null = null,
): Promise<void> {
  const row = await db.getFirstAsync<{ payload: string }>(
    `select payload from outbox where entity = 'capture' and client_uuid = ?`,
    clientUuid,
  );
  if (!row) return;
  const payload = { ...JSON.parse(row.payload), ...patch };
  await db.runAsync(
    `update outbox set payload = ?, next_attempt_at = 0, last_error = coalesce(?, last_error)
      where entity = 'capture' and client_uuid = ?`,
    JSON.stringify(payload),
    lastError,
    clientUuid,
  );
}

function capturePayload(c: Capture): Record<string, unknown> {
  const q: QualityMetrics = c.quality;
  return {
    client_uuid: c.clientUuid,
    session_client_uuid: c.sessionId,
    plant_id: c.plantId,
    captured_at: c.capturedAt,
    storage_path: c.storagePath,
    image_width: c.imageWidth,
    image_height: c.imageHeight,
    quality: q,
    quality_passed: c.qualityPassed,
    // Denormalised out of the jsonb so they can be filtered on server-side
    // without a jsonb index; the export QC filters on exactly these three.
    blur_score: q.blurScore,
    highlight_fraction: q.highlightFraction,
    centre_occupancy: q.centreOccupancy,
    px_per_mm: c.pxPerMm,
    scale_method: c.scaleMethod,
    scale_confidence: c.scaleConfidence,
    device_pitch_deg: c.devicePitchDeg,
    device_roll_deg: c.deviceRollDeg,
    upload_state: c.uploadState,
  };
}

/**
 * Fill in the scale once it has actually been measured, local row and queued
 * payload together.
 *
 * `insertCapture` writes `px_per_mm` as null, because at the shutter the phone
 * knows the pot's size in millimetres but not its size in this frame. The number
 * only exists after the grower taps across the rim on the review screen, which
 * is a separate step and may never happen — so this is an update, not part of
 * the insert.
 *
 * One transaction, for the same reason `commitUpload` is one: as two statements
 * there is a window where the local row is scaled and the payload still says
 * null, and a phone killed inside that window would upload an unscaled capture
 * while showing the grower millimetres. The two would then disagree forever,
 * with the server's copy — the one the growth curve is built from — being the
 * wrong one.
 *
 * If the capture has already synced and left the outbox, the local update still
 * lands and `patchCapturePayload` finds nothing to patch. That is the correct
 * outcome and not a silent failure: `markSynced` clears the outbox row only
 * after the server has the capture, and re-queueing here would push a capture
 * the server already holds.
 */
export async function setCaptureScale(
  clientUuid: Uuid,
  pxPerMm: number | null,
  scaleMethod: Capture['scaleMethod'],
  scaleConfidence: number | null = null,
): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async (tx) => {
    await tx.runAsync(
      'update captures set px_per_mm = ?, scale_method = ?, scale_confidence = ?, synced = 0 where client_uuid = ?',
      pxPerMm,
      scaleMethod,
      scaleConfidence,
      clientUuid,
    );
    await patchCapturePayload(tx, clientUuid, {
      px_per_mm: pxPerMm,
      scale_method: scaleMethod,
      scale_confidence: scaleConfidence,
    });
  });
}

export async function setCaptureUploadState(
  clientUuid: Uuid,
  state: Capture['uploadState'],
): Promise<void> {
  const db = await getDb();
  await db.runAsync('update captures set upload_state = ? where client_uuid = ?', state, clientUuid);
}

/** Returns the new attempt count, so the caller can decide to give up. */
export async function bumpUploadAttempts(clientUuid: Uuid): Promise<number> {
  const db = await getDb();
  await db.runAsync(
    'update captures set upload_attempts = upload_attempts + 1 where client_uuid = ?',
    clientUuid,
  );
  const r = await db.getFirstAsync<{ upload_attempts: number }>(
    'select upload_attempts from captures where client_uuid = ?',
    clientUuid,
  );
  return r?.upload_attempts ?? 0;
}

/**
 * Captures whose image will never arrive. Surfaced in settings so a lost image
 * is a visible fact rather than a queue that quietly never empties.
 */
export async function abandonedCaptures(): Promise<Capture[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, any>>(
    `select * from captures where upload_state = 'abandoned' order by captured_at asc`,
  );
  return rows.map(rowToCapture);
}

export async function getCapture(clientUuid: Uuid): Promise<Capture | null> {
  const db = await getDb();
  const r = await db.getFirstAsync<Record<string, any>>(
    'select * from captures where client_uuid = ?',
    clientUuid,
  );
  return r ? rowToCapture(r) : null;
}

function rowToCapture(r: Record<string, any>): Capture {
  return {
    clientUuid: r.client_uuid,
    sessionId: r.session_uuid,
    plantId: r.plant_id,
    capturedAt: r.captured_at,
    localUri: r.local_uri,
    storagePath: r.storage_path,
    imageWidth: r.image_width,
    imageHeight: r.image_height,
    quality: JSON.parse(r.quality_json),
    qualityPassed: !!r.quality_passed,
    pxPerMm: r.px_per_mm,
    scaleMethod: r.scale_method,
    scaleConfidence: r.scale_confidence,
    devicePitchDeg: r.device_pitch_deg,
    deviceRollDeg: r.device_roll_deg,
    uploadState: r.upload_state,
  };
}

/**
 * Captures whose image bytes still need to go to Storage, oldest first.
 *
 * 'uploading' is included deliberately: it means a previous run was killed
 * mid-flight, which on a phone is routine. Re-uploading is safe because the
 * object key is derived from the client uuid, so the retry writes the identical
 * object. 'abandoned' is excluded — that is the terminal state, and including
 * it is what turns a lost file into an infinite retry loop.
 */
export async function capturesPendingUpload(limit = 20): Promise<Capture[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, any>>(
    `select * from captures
      where upload_state in ('pending','failed','uploading')
      order by captured_at asc limit ?`,
    limit,
  );
  return rows.map(rowToCapture);
}

// --------------------------------------------------------------- annotations

export async function insertAnnotation(a: LeafAnnotation): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async (tx) => {
    await tx.runAsync(
      `insert into annotations
         (client_uuid, capture_uuid, leaf_class, tap_x, tap_y, polygon_json,
          source, was_corrected, review_status, created_at, synced)
       values (?,?,?,?,?,?,?,?,?,?,0)
       on conflict (client_uuid) do update set
         leaf_class = excluded.leaf_class,
         tap_x = excluded.tap_x,
         tap_y = excluded.tap_y,
         polygon_json = excluded.polygon_json,
         source = excluded.source,
         was_corrected = excluded.was_corrected,
         synced = 0`,
      a.clientUuid,
      a.captureClientUuid,
      a.leafClass,
      a.tap ? a.tap.x : null,
      a.tap ? a.tap.y : null,
      JSON.stringify(a.polygon),
      a.source,
      a.wasCorrected ? 1 : 0,
      a.reviewStatus,
      a.createdAt,
    );
    await enqueue(tx, 'annotation', a.clientUuid, {
      client_uuid: a.clientUuid,
      capture_client_uuid: a.captureClientUuid,
      leaf_class: a.leafClass,
      tap_x: a.tap ? a.tap.x : null,
      tap_y: a.tap ? a.tap.y : null,
      polygon: a.polygon,
      source: a.source,
      was_corrected: a.wasCorrected,
      review_status: a.reviewStatus,
      created_at: a.createdAt,
    });
  });
}

export async function annotationsForCapture(captureUuid: Uuid): Promise<LeafAnnotation[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, any>>(
    'select * from annotations where capture_uuid = ? order by created_at asc',
    captureUuid,
  );
  return rows.map((r) => ({
    clientUuid: r.client_uuid,
    captureClientUuid: r.capture_uuid,
    leafClass: r.leaf_class,
    tap: r.tap_x === null ? null : { x: r.tap_x, y: r.tap_y },
    polygon: JSON.parse(r.polygon_json),
    source: r.source,
    wasCorrected: !!r.was_corrected,
    reviewStatus: r.review_status,
    createdAt: r.created_at,
  }));
}

// -------------------------------------------------------------- measurements

export async function insertMeasurement(m: Measurement): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async (tx) => {
    await tx.runAsync(
      `insert into measurements
         (client_uuid, annotation_uuid, plant_id, measured_at, length_px,
          width_px, area_px, px_per_mm, method, is_ground_truth, synced)
       values (?,?,?,?,?,?,?,?,?,?,0)
       on conflict (client_uuid) do update set
         length_px = excluded.length_px,
         width_px = excluded.width_px,
         area_px = excluded.area_px,
         px_per_mm = excluded.px_per_mm,
         method = excluded.method,
         is_ground_truth = excluded.is_ground_truth,
         synced = 0`,
      m.clientUuid,
      m.annotationClientUuid,
      m.plantId,
      m.measuredAt,
      m.lengthPx,
      m.widthPx,
      m.areaPx,
      m.pxPerMm,
      m.method,
      m.isGroundTruth ? 1 : 0,
    );
    await enqueue(tx, 'measurement', m.clientUuid, {
      client_uuid: m.clientUuid,
      annotation_client_uuid: m.annotationClientUuid,
      plant_id: m.plantId,
      measured_at: m.measuredAt,
      length_px: m.lengthPx,
      width_px: m.widthPx,
      area_px: m.areaPx,
      px_per_mm: m.pxPerMm,
      method: m.method,
      is_ground_truth: m.isGroundTruth,
    });
  });
}

/**
 * Last measurement per plant, for showing "last measured 6 days ago, 41mm"
 * while the grower is at the bench. Reads from the local store only, so it
 * works offline — it reflects what this device recorded, which is what the
 * grower needs in order to decide whether to measure this plant again.
 */
export async function lastMeasurementForPlant(plantId: Uuid): Promise<Measurement | null> {
  const db = await getDb();
  const r = await db.getFirstAsync<Record<string, any>>(
    'select * from measurements where plant_id = ? order by measured_at desc limit 1',
    plantId,
  );
  if (!r) return null;
  return {
    clientUuid: r.client_uuid,
    annotationClientUuid: r.annotation_uuid,
    plantId: r.plant_id,
    measuredAt: r.measured_at,
    lengthPx: r.length_px,
    widthPx: r.width_px,
    areaPx: r.area_px,
    pxPerMm: r.px_per_mm,
    method: r.method,
    isGroundTruth: !!r.is_ground_truth,
  };
}

// -------------------------------------------------------------- plants cache

/**
 * The one deliberate `insert or replace` in this file, and the only place it is
 * safe.
 *
 * REPLACE is DELETE-then-INSERT, so with `pragma foreign_keys = ON` it fires
 * `on delete cascade` — which is exactly the bug that used to wipe annotations
 * and measurements when a capture was re-saved. Nothing references
 * `plants_cache`: it is a downstream read-only mirror of the server's plant
 * list, holds no client-authored data, and has no child table, so there is no
 * cascade to fire and nothing that could be lost by replacing a row wholesale.
 * Wholesale replacement is what is wanted here — a re-cached plant should adopt
 * the server's row entirely, including fields going back to null.
 *
 * If anything is ever made to reference plants_cache(id), this must become an
 * `on conflict (id) do update` first.
 */
export async function cachePlants(plants: Plant[], batchCodes: Record<string, string> = {}): Promise<void> {
  const db = await getDb();
  const cachedAt = nowIso();
  await db.withTransactionAsync(async (tx) => {
    for (const p of plants) {
      await tx.runAsync(
        `insert or replace into plants_cache
           (id, batch_id, bench_id, code, tag_payload, status, batch_code, cached_at)
         values (?,?,?,?,?,?,?,?)`,
        p.id,
        p.batchId,
        p.benchId,
        p.code,
        p.tagPayload,
        p.status,
        batchCodes[p.batchId] ?? null,
        cachedAt,
      );
    }
  });
}

/**
 * Plant lookup. Prefers an exact tag_payload match so the QR/datamatrix rollout
 * is a pure addition: scanning fills `tag_payload` and this function starts
 * preferring it, with no change to how existing plants are found by code.
 */
export async function findPlant(query: string): Promise<Plant[]> {
  const db = await getDb();
  const exact = await db.getAllAsync<Record<string, any>>(
    'select * from plants_cache where tag_payload = ? limit 1',
    query,
  );
  if (exact.length) return exact.map(rowToPlant);

  const rows = await db.getAllAsync<Record<string, any>>(
    `select * from plants_cache
      where status = 'active' and code like ?
      order by length(code), code limit 50`,
    `%${query}%`,
  );
  return rows.map(rowToPlant);
}

/**
 * One plant by id, from the cache.
 *
 * Deliberately does NOT filter on status. A plant discarded on the server after
 * this device last synced is still the plant the grower is standing in front of,
 * and refusing to load it would strand them mid-round with no explanation. The
 * capture is recorded against the identity that existed; reconciling a discarded
 * plant is the server's job, and it has the timestamps to do it.
 */
export async function getPlant(plantId: Uuid): Promise<Plant | null> {
  const db = await getDb();
  const r = await db.getFirstAsync<Record<string, any>>(
    'select * from plants_cache where id = ?',
    plantId,
  );
  return r ? rowToPlant(r) : null;
}

/**
 * The plants to show before anything is typed.
 *
 * Ordered by most recently captured first, then by code. A grower works a bench
 * in passes and comes back to the same plants week after week, so the plant they
 * want next is far more often one they have measured before than an arbitrary
 * alphabetical first. The `left join` keeps never-captured plants in the list
 * rather than hiding exactly the plants that most need a first measurement.
 */
export async function recentPlants(limit = 50): Promise<Plant[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, any>>(
    `select p.*, max(c.captured_at) as last_capture
       from plants_cache p
       left join captures c on c.plant_id = p.id
      where p.status = 'active'
      group by p.id
      order by last_capture desc nulls last, p.code
      limit ?`,
    limit,
  );
  return rows.map(rowToPlant);
}

export async function plantsOnBench(benchId: Uuid): Promise<Plant[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, any>>(
    `select * from plants_cache where bench_id = ? and status = 'active' order by code`,
    benchId,
  );
  return rows.map(rowToPlant);
}

function rowToPlant(r: Record<string, any>): Plant {
  return {
    id: r.id,
    batchId: r.batch_id,
    benchId: r.bench_id,
    code: r.code,
    tagPayload: r.tag_payload,
    status: r.status,
  };
}

// ------------------------------------------------------------- scale settings

/**
 * Mirror the site's scale configuration locally.
 *
 * `insert or replace` is safe here for the same reason it is safe on
 * plants_cache and unsafe everywhere else: nothing references sites_cache, so
 * there is no cascade to fire, and wholesale replacement is the wanted
 * behaviour — a diameter cleared on the server must become null here, not keep
 * its old value.
 */
export async function cacheSiteSettings(sites: SiteScaleSettings[]): Promise<void> {
  const db = await getDb();
  const cachedAt = nowIso();
  await db.withTransactionAsync(async (tx) => {
    for (const s of sites) {
      await tx.runAsync(
        `insert or replace into sites_cache
           (id, name, default_pot_diameter_mm, scale_method, fiducial_size_mm, cached_at)
         values (?,?,?,?,?,?)`,
        s.id,
        s.name,
        s.defaultPotDiameterMm,
        s.scaleMethod,
        s.fiducialSizeMm,
        cachedAt,
      );
    }
  });
}

export async function cacheBatches(batches: BatchScale[]): Promise<void> {
  const db = await getDb();
  const cachedAt = nowIso();
  await db.withTransactionAsync(async (tx) => {
    for (const b of batches) {
      await tx.runAsync(
        `insert or replace into batches_cache
           (id, site_id, code, pot_diameter_mm, cached_at)
         values (?,?,?,?,?)`,
        b.id,
        b.siteId,
        b.code,
        b.potDiameterMm,
        cachedAt,
      );
    }
  });
}

export async function getSiteSettings(siteId: Uuid): Promise<SiteScaleSettings | null> {
  const db = await getDb();
  const r = await db.getFirstAsync<Record<string, any>>(
    'select * from sites_cache where id = ?',
    siteId,
  );
  return r ? rowToSite(r) : null;
}

/**
 * The single site this device is configured against, if there is exactly one.
 *
 * Returns null when the cache holds none or more than one. "More than one" is
 * not an error to paper over by picking the first row: two sites can have
 * different pot diameters, and choosing arbitrarily between them would scale a
 * capture by whichever happened to sort first. A multi-site operator has to
 * select, which is what the settings screen is for.
 */
export async function soleSiteSettings(): Promise<SiteScaleSettings | null> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, any>>('select * from sites_cache limit 2');
  if (rows.length !== 1) return null;
  return rowToSite(rows[0]);
}

export async function getBatchScale(batchId: Uuid): Promise<BatchScale | null> {
  const db = await getDb();
  const r = await db.getFirstAsync<Record<string, any>>(
    'select * from batches_cache where id = ?',
    batchId,
  );
  return r ? rowToBatch(r) : null;
}

/**
 * Effective scale for a plant, resolved entirely from cache so it works with no
 * signal.
 *
 * Returns null only when the plant itself is unknown — a state the caller has to
 * handle differently, because it means the capture cannot be attached to a plant
 * at all, not merely that it cannot be scaled.
 *
 * The batch's site is used rather than any device-level setting. That matters
 * for an operator working across sites in one session: scale follows the plant,
 * not the phone.
 */
export async function resolveScaleForPlant(plantId: Uuid): Promise<ResolvedScale | null> {
  const db = await getDb();
  const plant = await db.getFirstAsync<{ batch_id: string }>(
    'select batch_id from plants_cache where id = ?',
    plantId,
  );
  if (!plant) return null;

  const batch = await getBatchScale(plant.batch_id);
  // No cached batch means no known site, so there is nothing to look the site
  // settings up by. resolveScale reports that as `no_site_settings`, which is
  // the accurate diagnosis: the fix is a sync, not a settings edit.
  const site = batch ? await getSiteSettings(batch.siteId) : null;
  return resolveScale(batch, site);
}

function rowToSite(r: Record<string, any>): SiteScaleSettings {
  return {
    id: r.id,
    name: r.name ?? null,
    defaultPotDiameterMm: r.default_pot_diameter_mm ?? null,
    scaleMethod: (r.scale_method ?? 'none') as ScaleMethod,
    fiducialSizeMm: r.fiducial_size_mm ?? null,
  };
}

function rowToBatch(r: Record<string, any>): BatchScale {
  return {
    id: r.id,
    siteId: r.site_id,
    code: r.code ?? null,
    potDiameterMm: r.pot_diameter_mm ?? null,
  };
}

export async function plantsCacheAge(): Promise<number | null> {
  const db = await getDb();
  const r = await db.getFirstAsync<{ cached_at: string }>(
    'select max(cached_at) as cached_at from plants_cache',
  );
  if (!r?.cached_at) return null;
  return Date.now() - Date.parse(r.cached_at);
}

// ---------------------------------------------------------------------- meta

export async function getMeta(key: string): Promise<string | null> {
  const db = await getDb();
  const r = await db.getFirstAsync<{ value: string }>('select value from meta where key = ?', key);
  return r?.value ?? null;
}

export async function setMeta(key: string, value: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('insert or replace into meta (key, value) values (?,?)', key, value);
}

export async function markSynced(entity: string, clientUuid: Uuid): Promise<void> {
  const db = await getDb();
  const table = ENTITY_TABLE[entity];
  if (!table) throw new Error(`unknown entity ${entity}`);
  await db.runAsync(`update ${table} set synced = 1 where client_uuid = ?`, clientUuid);
}

export const ENTITY_TABLE: Record<string, string> = {
  session: 'sessions',
  capture: 'captures',
  annotation: 'annotations',
  measurement: 'measurements',
};

/**
 * Rows that have exhausted their attempts, and a way to give them another go.
 *
 * These two exist because a dead row is invisible in every other count. `ready`
 * skips anything at MAX_ATTEMPTS while `pendingCounts` still counts it, so a
 * queue holding nothing but dead rows reports work waiting and drains none of
 * it — and the handover rules refuse every new operator on the strength of that
 * count. Without a way to see and retry them, one row that failed for a reason
 * since fixed welds the phone to whoever last used it, and the only instruction
 * the app offers is a Send button that provably cannot move anything.
 */
export async function deadRows(): Promise<OutboxItem[]> {
  return dead(await getDb());
}

export async function retryDeadRows(): Promise<void> {
  await retryDead(await getDb());
}

/** Counts for the "N items waiting to sync" indicator. */
export async function pendingCounts(): Promise<Record<string, number>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ entity: string; n: number }>(
    'select entity, count(*) as n from outbox group by entity',
  );
  const out: Record<string, number> = {};
  for (const r of rows) out[r.entity] = r.n;
  return out;
}
