/**
 * Sync engine.
 *
 * Order of operations per cycle:
 *   1. upload capture IMAGES to Storage
 *   2. drain the outbox ROWS in dependency order
 *   3. pull reference data DOWN: plants, their batches, and those batches' sites
 *
 * Images go first so that a capture row arrives with its storage_path already
 * populated. The alternative — sync the row, then upload, then patch the path —
 * leaves a window where the server holds a capture pointing at nothing, and the
 * dataset export has to defend against half-written records forever.
 *
 * The pull goes last and cannot fail the cycle; see the comment in `sync()`.
 * Reference data can also be fetched on its own, by `ensureReferenceData`, for
 * the case the ordering above does not cover: a phone that has nothing to send
 * and therefore no reason to sync, and no plants to choose from either.
 *
 * The engine is single-flight. Reconnect events, app foregrounding and the
 * periodic timer all fire at once when a grower walks out of the greenhouse,
 * and concurrent drains would double-send every row.
 */

import { blobInfo, readBlob } from '../platform/blobStore';
import {
  supabase,
  CAPTURES_BUCKET,
  storageKey,
  isAdmitted,
  currentOrgId,
} from './supabaseClient';
import { cacheIdentity } from '../capture/session';
import {
  getDb,
  capturesPendingUpload,
  commitUpload,
  commitAbandon,
  setCaptureUploadState,
  bumpUploadAttempts,
  markSynced,
  cachePlants,
  cacheBatches,
  cacheSiteSettings,
  plantsCacheAge,
} from '../db/database';
import { ready, notReady, succeed, fail, depth } from '../db/outbox';
import type { BatchScale, OutboxItem, ScaleMethod, SiteScaleSettings } from '../types';

const RPC_FOR: Record<string, string> = {
  session: 'sync_session',
  capture: 'sync_capture',
  annotation: 'sync_annotation',
  measurement: 'sync_measurement',
};

export interface SyncReport {
  ran: boolean;
  reason?: string;
  imagesUploaded: number;
  imagesFailed: number;
  rowsSynced: number;
  rowsFailed: number;
  remaining: number;
  /** Plants pulled down into the offline cache. Zero is a legitimate answer. */
  plantsPulled: number;
  /**
   * Why the pull failed, if it did. Separate from the counts above rather than
   * folded into them, because the two directions fail independently and the
   * push is the one that matters: rows left the phone either way.
   */
  pullError?: string;
}

let running = false;

export async function sync(orgId: string): Promise<SyncReport> {
  const empty: SyncReport = {
    ran: false,
    imagesUploaded: 0,
    imagesFailed: 0,
    rowsSynced: 0,
    rowsFailed: 0,
    remaining: 0,
    plantsPulled: 0,
  };
  if (running) return { ...empty, reason: 'already-running' };
  // `isAdmitted`, not `hasValidSession`. This is the function that sends rows
  // through `sync_annotation`, which stamps `created_by` from whichever token is
  // attached — so it is the exact operation the handover rules exist to gate,
  // and it must not run under a session that has a token but has not passed
  // them. That gap is real, not theoretical: `signInWithPassword` writes a valid
  // session several hundred milliseconds before the rules are evaluated.
  if (!(await isAdmitted())) return { ...empty, reason: 'signed-out' };

  running = true;
  try {
    const images = await uploadPendingImages(orgId);
    const rows = await drainOutbox();
    const db = await getDb();

    // The pull runs here, after the push, and its failure is caught rather than
    // thrown. Both halves of that are load-bearing.
    //
    // AFTER, because the two directions are not equally recoverable. Rows and
    // photographs exist only on this phone until they are sent; plants and site
    // settings exist on the server whether or not this phone has them. If the
    // connection lasts for exactly one of the two, it must be the one that
    // cannot be retried from anywhere else.
    //
    // CAUGHT, because `refreshSiteSettings` deliberately throws — see its own
    // comment, and it is right to, since a capture taken against missing scale
    // settings is measured in nothing. But letting that reach the caller here
    // would replace a report saying "sent 40 records" with an exception, and a
    // grower shown an error after a successful send taps again, and again. The
    // failure is reported alongside the counts instead.
    //
    // This is the only pull the app performs, and until 2026-07-29 nothing
    // called it at all: `refreshPlantsCache` was reachable only from its tests,
    // so every device ran with an empty plant list and no site, and the settings
    // screen said "No site loaded" permanently.
    let plantsPulled = 0;
    let pullError: string | undefined;
    try {
      plantsPulled = await refreshPlantsCache();
    } catch (e: unknown) {
      pullError = (e as { message?: string })?.message ?? 'unknown error';
    }

    return {
      ran: true,
      imagesUploaded: images.ok,
      imagesFailed: images.failed,
      rowsSynced: rows.ok,
      rowsFailed: rows.failed,
      remaining: await depth(db),
      plantsPulled,
      pullError,
    };
  } finally {
    running = false;
  }
}

// ------------------------------------------------------------------- images

/** Transient upload failures worth retrying before declaring the image lost. */
export const MAX_UPLOAD_ATTEMPTS = 8;

async function uploadPendingImages(orgId: string): Promise<{ ok: number; failed: number }> {
  let ok = 0;
  let failed = 0;
  const pending = await capturesPendingUpload();

  for (const c of pending) {
    try {
      const info = await blobInfo(c.localUri);
      if (!info.exists) {
        // The browser evicted the origin's storage, or a write was interrupted
        // and left a zero-length file. The row and its annotation are
        // still valid measurements, but the image can never be recovered, so
        // this is terminal, not a retry. It must NOT go back to 'failed': the
        // pending query includes 'failed', so the capture would be re-examined
        // every cycle, its outbox row skipped every cycle without ever burning
        // an attempt, and it would never appear in dead() — a row that is
        // permanently stuck while looking exactly like one that is in progress.
        await commitAbandon(c.clientUuid, 'local file missing');
        failed++;
        continue;
      }

      await setCaptureUploadState(c.clientUuid, 'uploading');
      const key = storageKey(orgId, c.sessionId, c.clientUuid);
      const bytes = await readBlob(c.localUri);

      const { error } = await supabase.storage.from(CAPTURES_BUCKET).upload(key, bytes, {
        contentType: 'image/jpeg',
        // Retrying after a lost response must not 409. The object key is
        // derived from the client uuid, so an overwrite is always the same
        // image — upsert is safe here in a way it would not be for rows.
        upsert: true,
      });
      if (error) throw error;

      // One transaction: marking the row 'stored' and rewriting its queued
      // payload with the storage path must not be separable. See commitUpload.
      await commitUpload(c.clientUuid, key);
      ok++;
    } catch (e: any) {
      const attempts = await bumpUploadAttempts(c.clientUuid);
      if (attempts >= MAX_UPLOAD_ATTEMPTS) {
        await commitAbandon(c.clientUuid, String(e?.message ?? e));
      } else {
        await setCaptureUploadState(c.clientUuid, 'failed');
      }
      failed++;
    }
  }
  return { ok, failed };
}

// The base64 round trip the native version needed is gone. expo-file-system
// could only return a string, so the bytes were decoded a character at a time
// through atob — about 30% overhead and a full second copy of a multi-megabyte
// image held in memory on a phone. OPFS hands back an ArrayBuffer directly.

// -------------------------------------------------------------------- rows

async function drainOutbox(): Promise<{ ok: number; failed: number }> {
  const db = await getDb();
  let ok = 0;
  let failed = 0;
  // A parent that fails must not be followed by children that will fail for
  // the same reason — each child failure would burn an attempt and lengthen its
  // backoff for a problem that is entirely the parent's.
  //
  // Seeded from the rows that are NOT ready this cycle, not just from the ones
  // that fail during it. A parent mid-backoff or already dead never appears in
  // ready(), so without this seed its children look unblocked and are attempted
  // against a parent the server has never seen.
  const blocked = new Set<string>(await notReady(db));

  /**
   * A skipped row must join `blocked` itself, not just be skipped. Otherwise
   * the block only propagates one generation: a failed capture would stop its
   * annotations, but each annotation's MEASUREMENT would still be attempted,
   * fail server-side for the parent's reason, burn an attempt and lengthen its
   * own backoff. Because ready() returns rows in dependency order, adding the
   * skipped row here is enough to carry the block all the way down.
   */
  const skip = (item: OutboxItem): void => {
    blocked.add(item.clientUuid);
  };

  const items = await ready(db);
  for (const item of items) {
    const parent = parentKeyOf(item);
    if (parent !== null && blocked.has(parent)) {
      skip(item);
      continue;
    }
    const rpc = RPC_FOR[item.entity];
    if (!rpc) {
      await fail(db, item, `no rpc for entity ${item.entity}`);
      failed++;
      continue;
    }
    try {
      const payload = JSON.parse(item.payload);

      if (
        item.entity === 'capture' &&
        !payload.storage_path &&
        payload.upload_state !== 'abandoned'
      ) {
        // Image not up yet. Not an error — leave it queued without burning an
        // attempt, so a slow upload never pushes a good row toward the dead
        // list. But its descendants must be blocked too, or on the common path
        // (large image, slow link) every annotation and measurement in the
        // session burns an attempt on every single cycle.
        skip(item);
        continue;
      }

      const { error } = await supabase.rpc(rpc, { p: payload });
      if (error) throw new Error(error.message);
    } catch (e: any) {
      await fail(db, item, String(e?.message ?? e));
      skip(item);
      failed++;
      continue;
    }

    // Outside the try on purpose. The RPC has committed server-side by now, so
    // a throw from either of these is a LOCAL bookkeeping failure, not a sync
    // failure. Treating it as one would call fail() on a row that succeeded —
    // burning an attempt, re-sending next cycle, and blocking children that
    // have a perfectly good parent. Losing the local `synced` flag is harmless
    // by comparison: it is display state, and the upsert makes a resend safe.
    await succeed(db, item.id);
    try {
      await markSynced(item.entity, item.clientUuid);
    } catch {
      // cosmetic only
    }
    ok++;
  }
  return { ok, failed };
}

/** Which uuid, if any, this item depends on being synced first. */
function parentKeyOf(item: OutboxItem): string | null {
  try {
    const p = JSON.parse(item.payload);
    if (item.entity === 'capture') return p.session_client_uuid ?? null;
    if (item.entity === 'annotation') return p.capture_client_uuid ?? null;
    if (item.entity === 'measurement') return p.annotation_client_uuid ?? null;
  } catch {
    return null;
  }
  return null;
}

// ------------------------------------------------------------- pull: plants

/**
 * Refresh the offline plant list. This is the only pull in the system: plants
 * are reference data the grower must be able to browse with no signal, whereas
 * captures and measurements are only ever written by this device.
 */
export async function refreshPlantsCache(benchId?: string): Promise<number> {
  // Taken while we are demonstrably online, and before the pull rather than
  // after, so that a failure further down still leaves the device able to open a
  // session tomorrow at a bench with no signal. `cacheIdentity` ignores nulls,
  // so a lookup that fails cannot erase an identity that already worked.
  await captureIdentity();

  let q = supabase
    .from('plants')
    .select(
      'id,batch_id,bench_id,code,tag_payload,status,' +
        'batches(id,code,site_id,pot_diameter_mm)',
    )
    .eq('status', 'active');
  if (benchId) q = q.eq('bench_id', benchId);

  const { data, error } = await q;
  if (error) throw new Error(error.message);
  if (!data) return 0;

  const batchCodes: Record<string, string> = {};
  // Keyed by id so a batch shared by two hundred plants is written once.
  const batches = new Map<string, BatchScale>();

  const plants = data.map((r: any) => {
    const b = r.batches;
    if (b?.code) batchCodes[r.batch_id] = b.code;
    if (b?.id) {
      batches.set(b.id, {
        id: b.id,
        siteId: b.site_id,
        code: b.code ?? null,
        potDiameterMm: b.pot_diameter_mm ?? null,
      });
    }
    return {
      id: r.id,
      batchId: r.batch_id,
      benchId: r.bench_id,
      code: r.code,
      tagPayload: r.tag_payload,
      status: r.status,
    };
  });

  await cachePlants(plants, batchCodes);
  await cacheBatches([...batches.values()]);
  // Site settings come from the sites the pulled batches actually reference, so
  // an operator who only ever works one site never caches another's diameter.
  await refreshSiteSettings([...new Set([...batches.values()].map((b) => b.siteId))]);

  return plants.length;
}

/**
 * What a first-run fetch did, or why it did nothing.
 *
 * Four outcomes rather than a boolean, because a screen showing an empty plant
 * list has four different true things it might need to say, and three of them
 * are not errors. "Offline with an empty cache" in particular is the normal
 * state of a phone that was set up in an aisle, and telling that grower the
 * fetch *failed* would send them looking for a fault that is a walk to the
 * office.
 */
export type ReferenceDataResult =
  | { kind: 'already' }
  | { kind: 'offline' }
  | { kind: 'signed-out' }
  | { kind: 'pulled'; plants: number }
  | { kind: 'failed'; message: string };

/**
 * Shared by every concurrent caller, so the Plants picker and the Settings
 * screen mounting in the same tick issue one request rather than two. Not a
 * boolean flag: a second caller must get the FIRST call's answer, and a flag
 * would only let it return early with nothing to report.
 */
let ensuring: Promise<ReferenceDataResult> | null = null;

/**
 * Fetch reference data if, and only if, this device has none.
 *
 * The gap this closes: `sync()` is the only thing that pulls, and it is reached
 * by a "Send now" button that a grower has no reason to press on a phone that
 * has never captured anything. So the very first launch showed an empty plant
 * picker and "No site loaded" with no visible way forward, on a device where
 * everything was working correctly.
 *
 * It refuses to run over a populated cache, deliberately. This is a first-run
 * repair, not a refresher: silently re-fetching whenever a screen mounts would
 * put a network call on the path to every round of captures, most often on a
 * phone with no signal, and would quietly replace the plant list under someone
 * mid-selection. Staleness is a different problem with a different remedy — the
 * picker already says when the list is over a day old, and "Send now" refreshes
 * it.
 */
export async function ensureReferenceData(): Promise<ReferenceDataResult> {
  if (ensuring) return ensuring;
  ensuring = (async () => {
    try {
      // Cheapest check first, and the one that is true almost every time.
      if ((await plantsCacheAge()) !== null) return { kind: 'already' } as const;
      // `navigator.onLine` is only trustworthy in the negative — it says nothing
      // about whether the greenhouse wifi actually reaches Supabase — and the
      // negative is exactly what is wanted here. A definite "no radio" is worth
      // reporting as offline rather than spending thirty seconds timing out.
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { kind: 'offline' } as const;
      }
      // Admission, not a session: the same reasoning as in `sync()`. There is
      // no `created_by` at stake in a read, but a phone that has been refused by
      // the handover rules should not be quietly talking to the server either.
      if (!(await isAdmitted())) return { kind: 'signed-out' } as const;
      const plants = await refreshPlantsCache();
      return { kind: 'pulled', plants } as const;
    } catch (e: unknown) {
      return {
        kind: 'failed',
        message: (e as { message?: string })?.message ?? 'unknown error',
      } as const;
    } finally {
      // Cleared on the way out so a failure can be retried by the next mount.
      // Holding a rejected promise here would make one dropped packet
      // permanent for the life of the page.
      ensuring = null;
    }
  })();
  return ensuring;
}

/**
 * Record who this device is working as, for offline session creation.
 *
 * Failures are swallowed here and nowhere else in this file. The identity is a
 * convenience for a LATER session, not something the current pull depends on, so
 * an auth hiccup must not abort a plant refresh that would otherwise have
 * succeeded — the grower would lose the plant list over a value they already
 * have cached from last time.
 */
async function captureIdentity(): Promise<void> {
  try {
    const [{ data: userRes }, orgId] = await Promise.all([
      supabase.auth.getUser(),
      currentOrgId(),
    ]);
    await cacheIdentity(orgId, userRes?.user?.id ?? null);
  } catch {
    // Intentionally ignored — see above.
  }
}

/**
 * Pull the scale settings for the given sites.
 *
 * Called from refreshPlantsCache rather than on its own timer, because the two
 * must not drift: a plant list newer than the settings that scale it produces
 * captures measured against a stale diameter, and nothing about the result looks
 * wrong. Refreshing them in one pass makes the pairing structural.
 *
 * A failure here is deliberately NOT swallowed. Without settings the capture
 * path yields unscaled measurements, and a grower who is told nothing will keep
 * collecting them for a whole shift.
 */
export async function refreshSiteSettings(siteIds: string[]): Promise<number> {
  if (!siteIds.length) return 0;

  const { data, error } = await supabase
    .from('sites')
    .select('id,name,default_pot_diameter_mm,scale_method,fiducial_size_mm')
    .in('id', siteIds);
  if (error) throw new Error(error.message);
  if (!data) return 0;

  const sites: SiteScaleSettings[] = data.map((r: any) => ({
    id: r.id,
    name: r.name ?? null,
    defaultPotDiameterMm: r.default_pot_diameter_mm ?? null,
    scaleMethod: (r.scale_method ?? 'none') as ScaleMethod,
    fiducialSizeMm: r.fiducial_size_mm ?? null,
  }));
  await cacheSiteSettings(sites);
  return sites.length;
}

// ----------------------------------------------------- push: scale settings

/**
 * Scale settings are written online only, and deliberately do NOT go through the
 * outbox.
 *
 * Everything the outbox carries is an observation: it happened on the device, at
 * a known time, and applying it late is harmless because it is timestamped.
 * Settings are the opposite — they are an instruction about how FUTURE captures
 * are to be scaled. A queued settings edit would be applied at an unknowable
 * later moment, so a grower could change a pot diameter, photograph a bench
 * believing the new value was in force, and have the change land after the fact.
 * Every capture in between would be scaled by the old number and look completely
 * normal.
 *
 * Requiring connectivity is not a limitation being apologised for. Settings are
 * configured at setup, in the office, not in an aisle with no signal — and the
 * screen says so rather than failing quietly.
 *
 * The local cache is updated only after the server confirms, so a failed write
 * leaves the device measuring against the value the server still holds.
 */
export async function updateSiteScaleSettings(
  siteId: string,
  patch: {
    defaultPotDiameterMm?: number | null;
    scaleMethod?: ScaleMethod;
    fiducialSizeMm?: number | null;
  },
): Promise<SiteScaleSettings> {
  const row: Record<string, unknown> = {};
  if ('defaultPotDiameterMm' in patch) row.default_pot_diameter_mm = patch.defaultPotDiameterMm;
  if ('scaleMethod' in patch) row.scale_method = patch.scaleMethod;
  if ('fiducialSizeMm' in patch) row.fiducial_size_mm = patch.fiducialSizeMm;

  const { data, error } = await supabase
    .from('sites')
    .update(row)
    .eq('id', siteId)
    .select('id,name,default_pot_diameter_mm,scale_method,fiducial_size_mm')
    .single();

  // The server-side check constraint `sites_fiducial_needs_size` surfaces here:
  // a site cannot be set to 'fiducial' without a tag size. Letting that error
  // through rather than catching it is the point — the alternative is a site
  // configured to produce NULL px/mm on every capture, which reads to a grower
  // as "the camera failed" rather than "someone left a field blank".
  if (error) throw new Error(error.message);

  const site: SiteScaleSettings = {
    id: data.id,
    name: data.name ?? null,
    defaultPotDiameterMm: data.default_pot_diameter_mm ?? null,
    scaleMethod: (data.scale_method ?? 'none') as ScaleMethod,
    fiducialSizeMm: data.fiducial_size_mm ?? null,
  };
  await cacheSiteSettings([site]);
  return site;
}

/**
 * Set or clear the pot diameter for one batch.
 *
 * `null` clears it, which is a real operation and not a no-op: it moves the
 * batch back onto the site default. That is the correct fix when a per-batch
 * number was entered by mistake, and it has to be reachable from the UI or the
 * only way out of a wrong entry is a different wrong entry.
 */
export async function updateBatchPotDiameter(
  batchId: string,
  potDiameterMm: number | null,
): Promise<BatchScale> {
  const { data, error } = await supabase
    .from('batches')
    .update({ pot_diameter_mm: potDiameterMm })
    .eq('id', batchId)
    .select('id,site_id,code,pot_diameter_mm')
    .single();
  if (error) throw new Error(error.message);

  const b: BatchScale = {
    id: data.id,
    siteId: data.site_id,
    code: data.code ?? null,
    potDiameterMm: data.pot_diameter_mm ?? null,
  };
  await cacheBatches([b]);
  return b;
}
