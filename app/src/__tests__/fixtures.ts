/**
 * Shared fixtures for the data-layer tests.
 *
 * `freshDb()` runs the REAL migrations from localSchema.ts rather than a
 * simplified schema written for the tests. The cascade bug that motivated most
 * of these tests lives in the interaction between `on delete cascade` in that
 * file and `insert or replace` in database.ts, so a test schema without the
 * cascades would have passed against the broken code.
 */

import { MIGRATIONS, SCHEMA_VERSION } from '../db/localSchema';
import { _setDb } from '../db/database';
import { openFakeDb, type FakeDb } from './fakeSqlite';
import type {
  Capture,
  CaptureSession,
  LeafAnnotation,
  Measurement,
  QualityMetrics,
} from '../types';

export async function freshDb(): Promise<FakeDb> {
  const db = openFakeDb();
  for (const m of MIGRATIONS) await db.execAsync(m);
  await db.execAsync(`pragma user_version = ${SCHEMA_VERSION}`);
  _setDb(db as never);
  return db;
}

export const GOOD_QUALITY: QualityMetrics = {
  blurScore: 900,
  highlightFraction: 0.03,
  centreOccupancy: 0.45,
  leafCoverage: 0.5,
  tiltDeg: 2,
};

export function session(over: Partial<CaptureSession> = {}): CaptureSession {
  return {
    id: 'sess-1',
    organisationId: 'org-1',
    benchId: 'bench-1',
    operatorId: 'user-1',
    startedAt: '2026-07-28T08:00:00.000Z',
    endedAt: null,
    protocolVersion: '1.0',
    appVersion: '0.1.0',
    deviceModel: 'iPhone15,2',
    ...over,
  };
}

export function capture(over: Partial<Capture> = {}): Capture {
  return {
    clientUuid: 'cap-1',
    sessionId: 'sess-1',
    plantId: 'plant-1',
    capturedAt: '2026-07-28T08:05:00.000Z',
    localUri: 'file:///cache/cap-1.jpg',
    storagePath: null,
    imageWidth: 4284,
    imageHeight: 5712,
    quality: GOOD_QUALITY,
    qualityPassed: true,
    pxPerMm: 6.2,
    scaleMethod: 'pot_rim',
    scaleConfidence: 0.8,
    devicePitchDeg: 1.5,
    deviceRollDeg: 0.5,
    uploadState: 'pending',
    ...over,
  };
}

export function annotation(over: Partial<LeafAnnotation> = {}): LeafAnnotation {
  return {
    clientUuid: 'ann-1',
    captureClientUuid: 'cap-1',
    leafClass: 'heart',
    tap: { x: 2140, y: 2850 },
    polygon: [
      { x: 2100, y: 2800 },
      { x: 2200, y: 2810 },
      { x: 2210, y: 2900 },
      { x: 2110, y: 2890 },
    ],
    source: 'grower_tap',
    wasCorrected: false,
    reviewStatus: 'unreviewed',
    createdAt: '2026-07-28T08:05:10.000Z',
    ...over,
  };
}

export function measurement(over: Partial<Measurement> = {}): Measurement {
  return {
    clientUuid: 'meas-1',
    annotationClientUuid: 'ann-1',
    plantId: 'plant-1',
    measuredAt: '2026-07-28T08:05:11.000Z',
    lengthPx: 220,
    widthPx: 90,
    areaPx: 15400,
    pxPerMm: 6.2,
    method: 'tap_assisted',
    isGroundTruth: false,
    ...over,
  };
}

/** The full parent chain, so child-row behaviour can be tested in isolation. */
export async function seedChain(): Promise<void> {
  const db = await import('../db/database');
  await db.createSession(session());
  await db.insertCapture(capture());
  await db.insertAnnotation(annotation());
  await db.insertMeasurement(measurement());
}
