/**
 * Scale settings tests.
 *
 * The failure this whole area exists to prevent has no symptom: a wrong pot
 * diameter does not throw, does not look odd, and does not make a chart empty.
 * It produces a completely normal growth curve scaled by a constant that nobody
 * recorded. So these tests are weighted towards the cases where the code could
 * quietly substitute a number, and towards asserting NULL rather than asserting
 * a value — a test that only checks the happy path would have passed against
 * every version of this code that invented a default.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  resolveScale,
  parseMm,
  pxPerMmFromPotRim,
  pxPerMmFromFiducial,
} from '../measure/scale';
import {
  cachePlants,
  cacheBatches,
  cacheSiteSettings,
  getSiteSettings,
  getBatchScale,
  soleSiteSettings,
  recentPlants,
  resolveScaleForPlant,
  applyConnectionPragmas,
  _setDb,
} from '../db/database';
import { MIGRATIONS, SCHEMA_VERSION, CONNECTION_PRAGMAS } from '../db/localSchema';
import { freshDb } from './fixtures';
import { openFakeDb, type FakeDb } from './fakeSqlite';
import type { BatchScale, SiteScaleSettings } from '../types';

let db: FakeDb;

beforeEach(async () => {
  db = await freshDb();
});

afterEach(() => {
  _setDb(null);
  db._raw.close();
});

// --------------------------------------------------------------- fixtures

function site(over: Partial<SiteScaleSettings> = {}): SiteScaleSettings {
  return {
    id: 'site-1',
    name: 'Kwekerij Noord',
    defaultPotDiameterMm: 120,
    scaleMethod: 'pot_rim',
    fiducialSizeMm: null,
    ...over,
  };
}

function batch(over: Partial<BatchScale> = {}): BatchScale {
  return {
    id: 'batch-1',
    siteId: 'site-1',
    code: 'B-2026-14',
    potDiameterMm: null,
    ...over,
  };
}

const PLANT = {
  id: 'plant-1',
  batchId: 'batch-1',
  benchId: 'bench-1',
  code: 'P-0001',
  tagPayload: null,
  status: 'active' as const,
};

// ------------------------------------------------------------- precedence

describe('resolveScale precedence', () => {
  it('prefers the batch diameter over the site default', () => {
    const r = resolveScale(batch({ potDiameterMm: 150 }), site({ defaultPotDiameterMm: 120 }));
    expect(r.potDiameterMm).toBe(150);
    expect(r.potDiameterSource).toBe('batch');
  });

  it('falls back to the site default when the batch has none', () => {
    const r = resolveScale(batch({ potDiameterMm: null }), site({ defaultPotDiameterMm: 120 }));
    expect(r.potDiameterMm).toBe(120);
    expect(r.potDiameterSource).toBe('site');
  });

  /**
   * The case the whole design turns on. Both levels unset must produce null,
   * not the site default, not a constant, not the last value seen.
   */
  it('produces null, not a guess, when neither level has a diameter', () => {
    const r = resolveScale(batch({ potDiameterMm: null }), site({ defaultPotDiameterMm: null }));
    expect(r.potDiameterMm).toBeNull();
    expect(r.potDiameterSource).toBeNull();
    expect(r.resolvable).toBe(false);
    expect(r.reason).toBe('no_pot_diameter');
  });

  /**
   * Provenance is not decoration: when a millimetre figure is later found wrong,
   * this is what says which of the two numbers produced it.
   */
  it('records which level supplied the diameter', () => {
    expect(resolveScale(batch({ potDiameterMm: 150 }), site()).potDiameterSource).toBe('batch');
    expect(resolveScale(batch(), site()).potDiameterSource).toBe('site');
    expect(
      resolveScale(batch(), site({ defaultPotDiameterMm: null })).potDiameterSource,
    ).toBeNull();
  });

  /**
   * A partial refresh routinely leaves a plant whose batch is not cached yet.
   * That must degrade to "no site settings" rather than to the site default of
   * some other site that happens to be in the cache.
   */
  it('treats a missing batch as unresolvable rather than falling through', () => {
    const r = resolveScale(null, null);
    expect(r.potDiameterMm).toBeNull();
    expect(r.resolvable).toBe(false);
    expect(r.reason).toBe('no_site_settings');
  });

  it('still uses the site default when the batch row is missing but the site is known', () => {
    const r = resolveScale(null, site({ defaultPotDiameterMm: 120 }));
    expect(r.potDiameterMm).toBe(120);
    expect(r.potDiameterSource).toBe('site');
  });
});

// --------------------------------------------------- rejecting bad numbers

describe('resolveScale rejects unusable diameters', () => {
  /**
   * These arrive from a text field and from JSON. A zero would divide to
   * Infinity px/mm; a NaN would propagate through every later step and surface
   * as a blank chart rather than an error. Both must be treated as "not set",
   * which means falling through to the next level.
   */
  it.each([
    ['zero', 0],
    ['negative', -120],
    ['NaN', NaN],
    ['Infinity', Infinity],
  ])('ignores a %s batch diameter and falls through to the site', (_label, bad) => {
    const r = resolveScale(
      batch({ potDiameterMm: bad as number }),
      site({ defaultPotDiameterMm: 120 }),
    );
    expect(r.potDiameterMm).toBe(120);
    expect(r.potDiameterSource).toBe('site');
  });

  it('yields null when both levels hold unusable numbers', () => {
    const r = resolveScale(
      batch({ potDiameterMm: 0 }),
      site({ defaultPotDiameterMm: NaN as number }),
    );
    expect(r.potDiameterMm).toBeNull();
    expect(r.resolvable).toBe(false);
  });

  it('ignores a zero fiducial size rather than dividing by it', () => {
    const r = resolveScale(batch(), site({ scaleMethod: 'fiducial', fiducialSizeMm: 0 }));
    expect(r.fiducialSizeMm).toBeNull();
    expect(r.resolvable).toBe(false);
    expect(r.reason).toBe('no_fiducial_size');
  });
});

// ------------------------------------------------------ method sensitivity

describe('resolveScale is decided by the configured method', () => {
  /**
   * A fiducial site with a pot diameter on file must NOT be rescued by it.
   * Silently switching method would change the error model of every subsequent
   * measurement while `scale_method` still recorded 'fiducial' — exactly the
   * undocumented method-mixing the schema stores scale_method to prevent.
   */
  it('does not let a pot diameter satisfy a fiducial site', () => {
    const r = resolveScale(
      batch({ potDiameterMm: 150 }),
      site({ scaleMethod: 'fiducial', fiducialSizeMm: null }),
    );
    expect(r.potDiameterMm).toBe(150);
    expect(r.resolvable).toBe(false);
    expect(r.reason).toBe('no_fiducial_size');
  });

  it('does not let a fiducial size satisfy a pot_rim site', () => {
    const r = resolveScale(
      batch({ potDiameterMm: null }),
      site({ scaleMethod: 'pot_rim', defaultPotDiameterMm: null, fiducialSizeMm: 50 }),
    );
    expect(r.resolvable).toBe(false);
    expect(r.reason).toBe('no_pot_diameter');
  });

  it('resolves a fiducial site that has its tag size', () => {
    const r = resolveScale(batch(), site({ scaleMethod: 'fiducial', fiducialSizeMm: 50 }));
    expect(r.resolvable).toBe(true);
    expect(r.reason).toBeNull();
  });

  /**
   * 'none' is a legitimate configuration, not a fault: the site collects
   * unscaled frames, which are still training data. It must be distinguishable
   * from a misconfiguration so the UI does not nag about it.
   */
  it("reports scale_method 'none' as its own reason, not as a missing value", () => {
    const r = resolveScale(batch({ potDiameterMm: 150 }), site({ scaleMethod: 'none' }));
    expect(r.resolvable).toBe(false);
    expect(r.reason).toBe('scale_method_none');
  });

  it.each(['depth_sensor', 'fixed_rig', 'manual'] as const)(
    'treats %s as resolvable — its scale comes from the capture, not from settings',
    (method) => {
      const r = resolveScale(
        batch({ potDiameterMm: null }),
        site({ scaleMethod: method, defaultPotDiameterMm: null }),
      );
      expect(r.resolvable).toBe(true);
      expect(r.reason).toBeNull();
    },
  );
});

// --------------------------------------------------------------- px per mm

describe('px/mm conversion', () => {
  it('divides pixel diameter by physical diameter', () => {
    expect(pxPerMmFromPotRim(744, 120)).toBeCloseTo(6.2, 10);
  });

  /**
   * The prototype worked in radius (orchid_pipeline.py:85). Mixing the two
   * conventions is a clean factor of two — a plant apparently growing at twice
   * its real rate, plausible enough to be believed for a season.
   */
  it('takes diameter on both sides, not radius', () => {
    const radius = 372;
    expect(pxPerMmFromPotRim(radius, 120)).toBeCloseTo(3.1, 10);
    expect(pxPerMmFromPotRim(2 * radius, 120)).toBeCloseTo(6.2, 10);
  });

  it.each([
    ['no diameter configured', 744, null],
    ['no rim detected', null, 120],
    ['zero diameter', 744, 0],
    ['zero rim', 0, 120],
    ['NaN rim', NaN, 120],
    ['negative diameter', 744, -120],
  ])('returns null for %s rather than a number', (_label, px, mm) => {
    expect(pxPerMmFromPotRim(px as number | null, mm as number | null)).toBeNull();
  });

  it('converts a fiducial by side length', () => {
    expect(pxPerMmFromFiducial(310, 50)).toBeCloseTo(6.2, 10);
    expect(pxPerMmFromFiducial(310, null)).toBeNull();
    expect(pxPerMmFromFiducial(null, 50)).toBeNull();
  });
});

// ------------------------------------------------------- settings-field input

describe('parseMm', () => {
  /**
   * The three-way return is the whole point. `Number('')` is 0 and
   * `parseFloat('')` is NaN, so the obvious implementations turn a cleared field
   * into a zero diameter or a NaN and write it to the server as though the
   * grower had meant it.
   */
  it('distinguishes an empty field from unparseable text', () => {
    expect(parseMm('')).toBeNull();
    expect(parseMm('   ')).toBeNull();
    expect(parseMm('abc')).toBeUndefined();
    expect(parseMm('12mm')).toBeUndefined();
  });

  it('rejects values that would break the arithmetic downstream', () => {
    expect(parseMm('0')).toBeUndefined();
    expect(parseMm('-120')).toBeUndefined();
  });

  /**
   * The users are Dutch growers, whose keyboards produce `12,5`. `parseFloat`
   * reads that as 12 and discards the rest silently — a 4% scale error caused by
   * a keyboard layout, applied to every measurement and invisible.
   */
  it('accepts a comma as the decimal separator', () => {
    expect(parseMm('12,5')).toBe(12.5);
    expect(parseMm('12.5')).toBe(12.5);
    expect(parseMm('120')).toBe(120);
  });

  it('does not silently truncate at the separator', () => {
    expect(parseMm('12,5')).not.toBe(12);
  });
});

// ------------------------------------------------------------ offline path

describe('settings survive with no signal', () => {
  it('resolves a plant end to end from cache alone', async () => {
    await cachePlants([PLANT]);
    await cacheBatches([batch({ potDiameterMm: 150 })]);
    await cacheSiteSettings([site()]);

    const r = await resolveScaleForPlant('plant-1');
    expect(r?.potDiameterMm).toBe(150);
    expect(r?.potDiameterSource).toBe('batch');
    expect(r?.resolvable).toBe(true);
  });

  it('falls back to the site default through the cache', async () => {
    await cachePlants([PLANT]);
    await cacheBatches([batch({ potDiameterMm: null })]);
    await cacheSiteSettings([site({ defaultPotDiameterMm: 120 })]);

    const r = await resolveScaleForPlant('plant-1');
    expect(r?.potDiameterMm).toBe(120);
    expect(r?.potDiameterSource).toBe('site');
  });

  /**
   * An unknown plant is a different failure from an unscalable one: the capture
   * cannot be attached to a plant at all. Folding the two together would let the
   * UI offer "fill in a pot diameter" for a problem a settings edit cannot fix.
   */
  it('distinguishes an unknown plant from an unscalable one', async () => {
    await cacheSiteSettings([site()]);
    expect(await resolveScaleForPlant('no-such-plant')).toBeNull();

    await cachePlants([PLANT]);
    const r = await resolveScaleForPlant('plant-1');
    expect(r).not.toBeNull();
    expect(r?.resolvable).toBe(false);
  });

  /**
   * The state after a partial refresh: plants pulled, batches not yet. It must
   * not silently borrow a diameter from whatever site happens to be cached.
   */
  it('does not borrow a site default when the plant has no cached batch', async () => {
    await cachePlants([PLANT]);
    await cacheSiteSettings([site({ defaultPotDiameterMm: 120 })]);

    const r = await resolveScaleForPlant('plant-1');
    expect(r?.potDiameterMm).toBeNull();
    expect(r?.reason).toBe('no_site_settings');
  });

  it('survives a restart — the cache is on disk, not in memory', async () => {
    await cachePlants([PLANT]);
    await cacheBatches([batch({ potDiameterMm: 150 })]);
    await cacheSiteSettings([site()]);

    // Same file, new connection object: what happens when the app is relaunched.
    _setDb(db as never);
    expect((await getBatchScale('batch-1'))?.potDiameterMm).toBe(150);
    expect((await getSiteSettings('site-1'))?.defaultPotDiameterMm).toBe(120);
  });

  /**
   * Re-caching must overwrite wholesale. A diameter cleared on the server has to
   * become null here; keeping the old value would mean an operator who removed a
   * wrong number kept measuring against it.
   */
  it('clears a diameter that was removed on the server', async () => {
    await cacheBatches([batch({ potDiameterMm: 150 })]);
    expect((await getBatchScale('batch-1'))?.potDiameterMm).toBe(150);

    await cacheBatches([batch({ potDiameterMm: null })]);
    expect((await getBatchScale('batch-1'))?.potDiameterMm).toBeNull();
  });

  it('clears a site default that was removed on the server', async () => {
    await cacheSiteSettings([site({ defaultPotDiameterMm: 120 })]);
    await cacheSiteSettings([site({ defaultPotDiameterMm: null })]);
    expect((await getSiteSettings('site-1'))?.defaultPotDiameterMm).toBeNull();
  });

  /**
   * Two sites can be potted at different diameters. Picking the first row would
   * scale a capture by whichever sorted first, with no error and no symptom.
   */
  it('refuses to pick a site when the cache holds more than one', async () => {
    await cacheSiteSettings([site()]);
    expect((await soleSiteSettings())?.id).toBe('site-1');

    await cacheSiteSettings([site({ id: 'site-2', defaultPotDiameterMm: 150 })]);
    expect(await soleSiteSettings()).toBeNull();
  });

  it('returns null from soleSiteSettings when nothing is cached', async () => {
    expect(await soleSiteSettings()).toBeNull();
  });
});

// -------------------------------------------------------- picker ordering

describe('recentPlants', () => {
  const PLANTS = [
    { ...PLANT, id: 'p-a', code: 'A-001' },
    { ...PLANT, id: 'p-b', code: 'B-002' },
    { ...PLANT, id: 'p-c', code: 'C-003' },
  ];

  /**
   * A never-captured plant is exactly the plant that most needs a first
   * measurement. An inner join would drop it from the picker entirely, which is
   * a data-collection failure that looks like a tidy list.
   */
  it('keeps plants that have never been captured', async () => {
    await cachePlants(PLANTS);
    const found = await recentPlants();
    expect(found.map((p) => p.code)).toEqual(['A-001', 'B-002', 'C-003']);
  });

  it('puts the most recently captured plant first', async () => {
    await cachePlants(PLANTS);
    await db.runAsync(
      `insert into sessions (client_uuid, organisation_id, started_at, protocol_version)
       values ('s1','org-1','2026-07-28T08:00:00.000Z','1.0')`,
    );
    const cap = (uuid: string, plant: string, at: string) =>
      db.runAsync(
        `insert into captures
           (client_uuid, session_uuid, plant_id, captured_at, local_uri,
            image_width, image_height, quality_json)
         values (?, 's1', ?, ?, 'file:///x.jpg', 4284, 5712, '{}')`,
        uuid,
        plant,
        at,
      );
    await cap('c1', 'p-c', '2026-07-20T08:00:00.000Z');
    await cap('c2', 'p-b', '2026-07-27T08:00:00.000Z');

    const found = await recentPlants();
    // p-b captured most recently, then p-c, then the never-captured p-a.
    expect(found.map((p) => p.code)).toEqual(['B-002', 'C-003', 'A-001']);
  });

  it('excludes plants that are no longer active', async () => {
    await cachePlants([...PLANTS, { ...PLANT, id: 'p-d', code: 'D-004', status: 'discarded' }]);
    const found = await recentPlants();
    expect(found.map((p) => p.code)).not.toContain('D-004');
  });

  it('returns one row per plant, not one per capture', async () => {
    await cachePlants(PLANTS);
    await db.runAsync(
      `insert into sessions (client_uuid, organisation_id, started_at, protocol_version)
       values ('s1','org-1','2026-07-28T08:00:00.000Z','1.0')`,
    );
    for (const [i, at] of ['2026-07-01', '2026-07-08', '2026-07-15'].entries()) {
      await db.runAsync(
        `insert into captures
           (client_uuid, session_uuid, plant_id, captured_at, local_uri,
            image_width, image_height, quality_json)
         values (?, 's1', 'p-a', ?, 'file:///x.jpg', 4284, 5712, '{}')`,
        `c${i}`,
        `${at}T08:00:00.000Z`,
      );
    }
    const found = await recentPlants();
    expect(found.filter((p) => p.id === 'p-a')).toHaveLength(1);
  });
});

// ----------------------------------------------------- connection pragmas

describe('connection pragmas', () => {
  /**
   * Guards the bug this migration bump uncovered: `pragma foreign_keys` is
   * per-connection and SQLite defaults it OFF, so while it lived inside the v1
   * migration it was applied on the first launch and never again. Every launch
   * after that ran with cascades disabled.
   *
   * The suite could not see it. `fakeSqlite.ts` issues the pragma itself, and
   * `node:sqlite` enables foreign keys by default anyway — so the tests always
   * held a guarantee the app had lost. This test therefore turns the pragma OFF
   * first and asserts that applyConnectionPragmas turns it back on; without that
   * explicit OFF it would pass against a completely empty implementation.
   */
  it('turns foreign keys on for a connection that has them off', async () => {
    const raw = openFakeDb();
    raw._raw.exec('pragma foreign_keys = OFF');
    expect(raw._raw.prepare('pragma foreign_keys').get()).toMatchObject({ foreign_keys: 0 });

    await applyConnectionPragmas(raw as never);
    expect(raw._raw.prepare('pragma foreign_keys').get()).toMatchObject({ foreign_keys: 1 });
    raw._raw.close();
  });

  it('states the pragma so it cannot be dropped from the constant unnoticed', () => {
    expect(CONNECTION_PRAGMAS).toMatch(/pragma\s+foreign_keys\s*=\s*ON/i);
  });

  /**
   * The pragmas must NOT be inside a migration. If they are, they run once and
   * the enforcement is lost on every subsequent launch — which is precisely the
   * bug, so it is worth failing the build rather than trusting a comment.
   */
  it('keeps the pragmas out of the versioned migrations', () => {
    for (const m of MIGRATIONS) {
      expect(m).not.toMatch(/pragma\s+foreign_keys/i);
    }
  });
});

// -------------------------------------------------------------- migration

describe('schema v2 migration', () => {
  /**
   * The upgrade path, not the fresh-install path. A device already holding a
   * grower's unsynced captures runs only MIGRATIONS[1], and if that alone does
   * not create the new tables the app crashes on first capture with data still
   * queued on it.
   */
  it('adds the settings tables to an existing v1 database without touching its rows', async () => {
    const old = openFakeDb();
    await old.execAsync(MIGRATIONS[0]);
    await old.execAsync('pragma user_version = 1');
    await old.runAsync(
      `insert into plants_cache (id, batch_id, code, status, cached_at)
       values ('p-old','b-old','P-OLD','active','2026-07-01T00:00:00.000Z')`,
    );

    // Exactly what migrate() runs for a device at v1.
    for (let v = 1; v < MIGRATIONS.length; v++) await old.execAsync(MIGRATIONS[v]);
    await old.execAsync(`pragma user_version = ${SCHEMA_VERSION}`);

    _setDb(old as never);
    await cacheBatches([batch({ potDiameterMm: 150 })]);
    expect((await getBatchScale('batch-1'))?.potDiameterMm).toBe(150);

    const kept = await old.getAllAsync<{ id: string }>('select id from plants_cache');
    expect(kept.map((r) => r.id)).toEqual(['p-old']);

    old._raw.close();
  });

  it('has a SCHEMA_VERSION that matches the number of migrations', () => {
    // A mismatch means migrate() either skips the last migration or claims a
    // version it did not apply, and both are silent.
    expect(SCHEMA_VERSION).toBe(MIGRATIONS.length);
  });
});
