/**
 * What the row-security policies actually do, asserted by running them.
 *
 * `check_schema.py` reads the migration text; this executes it. The difference
 * matters most for RLS, because a policy that is subtly wrong is still valid
 * SQL, still applies cleanly, and still reads convincingly. The only way to find
 * out whether `captures_rw` really rejects another organisation's plant is to
 * try to insert one.
 *
 * Every test runs inside `asUser`, which sets the JWT claim and switches to the
 * `authenticated` role. That switch is load-bearing to the point that the first
 * test in this file does nothing but check it happened: row security does not
 * apply to a superuser, so a suite that forgot SET ROLE would pass in full
 * against a database with no policies at all, and would go on passing after
 * someone deleted every policy in the migration.
 *
 * Read the failures as a leak of a specific kind:
 *   - a SELECT returning B's row is a data leak;
 *   - an INSERT of B's id succeeding is worse, because the row lands in B's
 *     tenancy unreadable by B and corrupts their data with no trace of origin;
 *   - an UPDATE or DELETE reporting 0 rows is the correct outcome, not a
 *     failure to test — RLS filters rather than raises for those commands.
 */

import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, asUser, attempt } from './db.mjs';
import { seedTwoTenants, ids } from './seed.mjs';

const A = ids.a;
const B = ids.b;

let db;

before(async () => {
  ({ db } = await freshDatabase());
  await seedTwoTenants(db);
});

/** Every id a query returned, for comparing against the tenant that owns them. */
const idsOf = (rows) => rows.map((r) => r.id).sort();

// ------------------------------------------------------------------ harness

describe('the harness itself', () => {
  test('runs as authenticated, not as the superuser that seeded the data', async () => {
    // If this fails, nothing else in this file means anything.
    await asUser(db, A.grower, async () => {
      const r = await db.query(
        `select current_user as who,
                (select rolsuper from pg_roles where rolname = current_user) as super,
                (select rolbypassrls from pg_roles where rolname = current_user) as bypass`,
      );
      assert.equal(r.rows[0].who, 'authenticated');
      assert.equal(r.rows[0].super, false);
      assert.equal(r.rows[0].bypass, false);
    });
  });

  test('resolves the caller to the right organisation', async () => {
    await asUser(db, A.grower, async () => {
      const r = await db.query(`select auth.uid() as uid, auth_org_id() as org, auth_role() as role`);
      assert.equal(r.rows[0].uid, A.grower);
      assert.equal(r.rows[0].org, A.org);
      assert.equal(r.rows[0].role, 'grower');
    });
    await asUser(db, B.agronomist, async () => {
      const r = await db.query(`select auth_org_id() as org, auth_role() as role`);
      assert.equal(r.rows[0].org, B.org);
      assert.equal(r.rows[0].role, 'agronomist');
    });
  });

  test('leaves no trace between blocks, so one test cannot seed the next', async () => {
    // asUser rolls back. A test that inserted a row and a later test that
    // counted rows would otherwise interfere, and the interference would look
    // like a policy admitting something it should not.
    const before = await db.query(`select count(*)::int as n from sites`);
    await asUser(db, A.grower, async () => {
      await db.query(`insert into sites (organisation_id, name) values ($1,'Scratch')`, [A.org]);
    });
    const after = await db.query(`select count(*)::int as n from sites`);
    assert.equal(after.rows[0].n, before.rows[0].n);
  });

  test('the seed built two tenants that differ in nothing but ownership', async () => {
    // The tests below distinguish tenants by id alone. If the two orgs differed
    // in shape — a row count, a cultivar, a leaf class — a leak could be missed
    // because the wrong tenant's data happened to look wrong for other reasons.
    const shape = async (org) => {
      const r = await db.query(
        `select (select count(*) from sites where organisation_id = $1) as sites,
                (select count(*) from capture_sessions where organisation_id = $1) as sessions,
                (select count(*) from profiles where organisation_id = $1) as profiles`,
        [org],
      );
      return JSON.stringify(r.rows[0]);
    };
    assert.equal(await shape(A.org), await shape(B.org));
  });
});

// --------------------------------------------------------------- plain reads

describe('reads are confined to the caller organisation', () => {
  const cases = [
    ['organisations', () => [A.org], () => [B.org]],
    ['sites', () => [A.site], () => [B.site]],
    ['benches', () => [A.bench], () => [B.bench]],
    ['batches', () => [A.batch], () => [B.batch]],
    ['plants', () => [A.plant], () => [B.plant]],
    ['capture_sessions', () => [A.session], () => [B.session]],
    ['captures', () => [A.capture, A.capture2], () => [B.capture, B.capture2]],
    ['leaf_annotations', () => [A.annotation, A.annotation2], () => [B.annotation, B.annotation2]],
    ['measurements', () => [A.measurement, A.measurement2], () => [B.measurement, B.measurement2]],
  ];

  for (const [table, own, other] of cases) {
    test(`${table}: A sees its own rows and none of B's`, async () => {
      await asUser(db, A.grower, async () => {
        const r = await db.query(`select id from ${table}`);
        assert.deepEqual(idsOf(r.rows), own().sort());
        // Named explicitly as well as by exclusion: a policy that returned an
        // empty set for everyone would satisfy the line above and be useless.
        for (const id of other()) assert.ok(!idsOf(r.rows).includes(id), `${table} leaked ${id}`);
      });
    });

    test(`${table}: naming B's id directly does not fetch it`, async () => {
      // The list query above is filtered by the policy; so is a query that
      // already knows the id. Worth asserting separately because a caller who
      // has learned an id from elsewhere is exactly the interesting case.
      await asUser(db, A.grower, async () => {
        const r = await db.query(`select id from ${table} where id = any($1)`, [other()]);
        assert.equal(r.rows.length, 0);
      });
    });
  }

  test('profiles: A sees both of its members and neither of B\'s', async () => {
    await asUser(db, A.grower, async () => {
      const r = await db.query(`select id from profiles`);
      assert.deepEqual(idsOf(r.rows), [A.grower, A.agronomist].sort());
    });
  });
});

// -------------------------------------------------------------------- writes

describe('writes cannot reach into the other organisation', () => {
  test('sites: inserting under B\'s organisation is refused', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(`insert into sites (organisation_id, name) values ($1,'Trojan')`, [B.org]));
      assert.equal(r.ok, false, 'a site was created inside another organisation');
      assert.match(r.message, /row-level security/i);
    });
  });

  test('benches: inserting onto B\'s site is refused', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(`insert into benches (site_id, name) values ($1,'Trojan')`, [B.site]));
      assert.equal(r.ok, false);
    });
  });

  test('batches: inserting onto B\'s site is refused', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(`insert into batches (site_id, code) values ($1,'TROJAN')`, [B.site]));
      assert.equal(r.ok, false);
    });
  });

  test('plants: inserting into B\'s batch is refused', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(`insert into plants (batch_id, code) values ($1,'TROJAN')`, [B.batch]));
      assert.equal(r.ok, false);
    });
  });

  test('capture_sessions: opening a session as B is refused', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(
          `insert into capture_sessions (organisation_id, bench_id, protocol_version)
           values ($1,$2,'1.0')`,
          [B.org, B.bench],
        ));
      assert.equal(r.ok, false);
    });
  });

  test('captures: a capture in A\'s own session, on A\'s own plant, is accepted', async () => {
    // The permitted case, asserted first. Without it every refusal below is
    // consistent with a policy that simply rejects all inserts.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(
          `insert into captures (session_id, plant_id, client_uuid, captured_at,
             image_width, image_height)
           values ($1,$2,gen_random_uuid(),now(),4284,5712)`,
          [A.session, A.plant],
        ));
      assert.equal(r.ok, true, r.message);
    });
  });

  test('captures: attaching A\'s capture to B\'s plant is refused', async () => {
    // The claim the migration makes about why both foreign keys are constrained.
    // With only session_id in the WITH CHECK this insert succeeds: the row is
    // owned by A's session so B can never read it, and B's growth series
    // silently acquires a plant that was never photographed.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(
          `insert into captures (session_id, plant_id, client_uuid, captured_at,
             image_width, image_height)
           values ($1,$2,gen_random_uuid(),now(),4284,5712)`,
          [A.session, B.plant],
        ));
      assert.equal(r.ok, false, 'a capture was hung off another organisation\'s plant');
      assert.match(r.message, /row-level security/i);
    });
  });

  test('captures: inserting into B\'s session is refused', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(
          `insert into captures (session_id, plant_id, client_uuid, captured_at,
             image_width, image_height)
           values ($1,$2,gen_random_uuid(),now(),4284,5712)`,
          [B.session, B.plant],
        ));
      assert.equal(r.ok, false);
    });
  });

  test('leaf_annotations: annotating B\'s capture is refused', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(
          `insert into leaf_annotations (capture_id, client_uuid, polygon, source)
           values ($1,gen_random_uuid(),'[[1,1],[2,1],[2,2]]','grower_tap')`,
          [B.capture],
        ));
      assert.equal(r.ok, false);
    });
  });

  test('measurements: a measurement on A\'s own plant and annotation is accepted', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(
          `insert into measurements (annotation_id, plant_id, client_uuid, measured_at,
             length_px, width_px)
           values ($1,$2,gen_random_uuid(),now(),600,240)`,
          [A.annotation, A.plant],
        ));
      assert.equal(r.ok, true, r.message);
    });
  });

  test('measurements: hanging A\'s measurement off B\'s annotation is refused', async () => {
    // Same shape of bug as captures, and the same consequence: plant_id alone
    // passes the policy, so the measurement is readable by A and permanently
    // attached to a label B owns and cannot see.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(
          `insert into measurements (annotation_id, plant_id, client_uuid, measured_at,
             length_px, width_px)
           values ($1,$2,gen_random_uuid(),now(),600,240)`,
          [B.annotation, A.plant],
        ));
      assert.equal(r.ok, false, 'a measurement was hung off another organisation\'s annotation');
      assert.match(r.message, /row-level security/i);
    });
  });

  test('measurements: measuring B\'s plant is refused', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(
          `insert into measurements (annotation_id, plant_id, client_uuid, measured_at,
             length_px, width_px)
           values ($1,$2,gen_random_uuid(),now(),600,240)`,
          [B.annotation, B.plant],
        ));
      assert.equal(r.ok, false);
    });
  });
});

describe('updates and deletes cannot reach the other organisation', () => {
  // RLS filters UPDATE and DELETE rather than raising, so the assertion is on
  // the row count and on the row still being intact afterwards. A test that only
  // checked "no error was thrown" would pass whether or not anything was
  // changed.
  const targets = [
    ['sites', () => B.site, `name = 'hijacked'`],
    ['benches', () => B.bench, `name = 'hijacked'`],
    ['batches', () => B.batch, `code = 'HIJACKED'`],
    ['plants', () => B.plant, `code = 'HIJACKED'`],
    ['capture_sessions', () => B.session, `protocol_version = '9.9'`],
    ['captures', () => B.capture, `upload_state = 'abandoned'`],
    ['leaf_annotations', () => B.annotation, `leaf_class = 'unclear'`],
    ['measurements', () => B.measurement, `length_px = 1`],
  ];

  for (const [table, id, set] of targets) {
    test(`${table}: updating B's row changes nothing`, async () => {
      const idv = id();
      await asUser(db, A.grower, async () => {
        const r = await attempt(db, () =>
          db.query(`update ${table} set ${set} where id = $1`, [idv]));
        assert.equal(r.ok, true, r.message);
        assert.equal(r.result.affectedRows ?? 0, 0, `${table} row was modified across tenants`);
      });
      // Read back outside the tenant, as the superuser, because A cannot see
      // the row to check it and the rollback would hide the damage anyway.
      const after = await db.query(`select * from ${table} where id = $1`, [idv]);
      assert.equal(after.rows.length, 1);
    });

    test(`${table}: deleting B's row removes nothing`, async () => {
      const idv = id();
      await asUser(db, A.grower, async () => {
        const r = await attempt(db, () => db.query(`delete from ${table} where id = $1`, [idv]));
        assert.equal(r.ok, true, r.message);
        assert.equal(r.result.affectedRows ?? 0, 0, `${table} row was deleted across tenants`);
      });
      const after = await db.query(`select id from ${table} where id = $1`, [idv]);
      assert.equal(after.rows.length, 1, `${table} row ${idv} is gone`);
    });
  }

  test('captures: A can move its own capture onto A\'s plant but not onto B\'s', async () => {
    await asUser(db, A.grower, async () => {
      const ok = await attempt(db, () =>
        db.query(`update captures set plant_id = $1 where id = $2`, [A.plant, A.capture]));
      assert.equal(ok.ok, true, ok.message);
      assert.equal(ok.result.affectedRows, 1);

      const bad = await attempt(db, () =>
        db.query(`update captures set plant_id = $1 where id = $2`, [B.plant, A.capture]));
      assert.equal(bad.ok, false, 'a capture was re-pointed at another organisation\'s plant');
    });
  });
});

// --------------------------------------------------------------------- views

describe('the views inherit the caller\'s policies rather than the owner\'s', () => {
  // security_invoker = true is the whole of this. Without it both views run as
  // their definer and return every tenant's rows to every authenticated user —
  // a complete bypass around policies that are individually correct.
  test('v_plant_growth shows only the caller\'s plants', async () => {
    await asUser(db, A.grower, async () => {
      const r = await db.query(`select distinct plant_id from v_plant_growth`);
      assert.deepEqual(r.rows.map((x) => x.plant_id), [A.plant]);
    });
    await asUser(db, B.grower, async () => {
      const r = await db.query(`select distinct plant_id from v_plant_growth`);
      assert.deepEqual(r.rows.map((x) => x.plant_id), [B.plant]);
    });
  });

  test('v_plant_growth still computes a growth rate for the rows it does show', async () => {
    // A view that returned nothing would pass the isolation test above. The two
    // seeded rounds are 14 days and 98 px apart at 6.2 px/mm, so the second row
    // must carry a real mm/day.
    await asUser(db, A.grower, async () => {
      const r = await db.query(
        `select length_mm, prev_length_mm, days_elapsed, mm_per_day
         from v_plant_growth where prev_measured_at is not null`);
      assert.equal(r.rows.length, 1);
      const row = r.rows[0];
      assert.equal(Number(row.days_elapsed), 14);
      const expected = (Number(row.length_mm) - Number(row.prev_length_mm)) / 14;
      assert.ok(Math.abs(Number(row.mm_per_day) - expected) < 1e-6);
      assert.ok(Number(row.mm_per_day) > 0);
    });
  });

  test('v_plant_scale shows only the caller\'s plants, with the batch diameter winning', async () => {
    await asUser(db, A.grower, async () => {
      const r = await db.query(`select plant_id, pot_diameter_mm, pot_diameter_source, scale_resolvable from v_plant_scale`);
      assert.deepEqual(r.rows.map((x) => x.plant_id), [A.plant]);
      // The batch has 120 and the site default is 110. Reporting 110 would mean
      // the fallback fired when it should not have.
      assert.equal(Number(r.rows[0].pot_diameter_mm), 120);
      assert.equal(r.rows[0].pot_diameter_source, 'batch');
      assert.equal(r.rows[0].scale_resolvable, true);
    });
  });
});

describe('model_versions', () => {
  test('a shared model with no organisation is visible to both tenants', async () => {
    for (const u of [A.grower, B.grower]) {
      await asUser(db, u, async () => {
        const r = await db.query(`select id from model_versions where organisation_id is null`);
        assert.deepEqual(idsOf(r.rows), [ids.shared]);
      });
    }
  });

  test('a tenant\'s own model is visible and the other tenant\'s is not', async () => {
    await asUser(db, A.grower, async () => {
      const r = await db.query(`select id from model_versions`);
      assert.deepEqual(idsOf(r.rows), [A.model, ids.shared].sort());
      assert.ok(!idsOf(r.rows).includes(B.model), 'model metrics leaked across tenants');
    });
  });

  test('both tenants can register the same model name and version', async () => {
    // The seed does exactly this and it is why the global `unique (name,
    // version)` had to go: heart-seg 1.0 is the obvious name for the only model
    // this system produces, and under the old constraint whichever tenant
    // trained second simply could not save — with a unique violation naming a
    // row RLS keeps invisible to them.
    const r = await db.query(
      `select organisation_id, name, version from model_versions
       where name = 'heart-seg' and version = '1.0' order by organisation_id`);
    assert.equal(r.rows.length, 2);
    assert.deepEqual(r.rows.map((x) => x.organisation_id), [A.org, B.org]);
  });

  test('an authenticated tenant cannot write model_versions at all', async () => {
    // models_read is FOR SELECT and there is no other policy, so every write is
    // refused with insufficient_privilege rather than filtered. Training runs
    // are a service_role job; a phone has no business publishing a model.
    await asUser(db, A.agronomist, async () => {
      const r = await attempt(db, () =>
        db.query(
          `insert into model_versions (organisation_id, name, version) values ($1,'rogue','1.0')`,
          [A.org],
        ));
      assert.equal(r.ok, false);
      assert.equal(r.code, '42501');
    });
  });

  test('one organisation still cannot register the same name and version twice', async () => {
    // Scoping the constraint must not amount to removing it. Written as the
    // superuser deliberately: through a tenant the insert is refused by RLS
    // first, so the test would pass without the constraint existing.
    await db.exec('begin');
    try {
      const r = await attempt(db, () =>
        db.query(
          `insert into model_versions (organisation_id, name, version) values ($1,'heart-seg','1.0')`,
          [A.org],
        ));
      assert.equal(r.ok, false, 'a duplicate model was accepted within one organisation');
      assert.equal(r.code, '23505');
    } finally {
      await db.exec('rollback');
    }
  });

  test('two shared models cannot collide either', async () => {
    // The case NULLS NOT DISTINCT exists for. Under the default, a null
    // organisation_id never conflicts with another null, so the shared models —
    // the one set visible to every tenant — would have been the only rows in
    // the table with no uniqueness at all.
    //
    // Run as the seeding superuser, not through a tenant: model_versions has a
    // SELECT policy and no INSERT policy, so an authenticated caller is refused
    // by RLS before the constraint is ever consulted, and the test would pass
    // while proving something else entirely.
    await db.exec('begin');
    try {
      const r = await attempt(db, () =>
        db.query(`insert into model_versions (organisation_id, name, version)
                  values (null,'heart-seg-base','0.9')`));
      assert.equal(r.ok, false, 'a duplicate shared model was accepted');
      assert.equal(r.code, '23505');
    } finally {
      await db.exec('rollback');
    }
  });
});

// ------------------------------------------------------------- review guard

describe('the review guard on leaf_annotations', () => {
  test('a grower inserting an already-approved annotation is silently downgraded', async () => {
    // The migration chooses downgrade over refusal deliberately: the row is
    // already in the device outbox and an error would retry forever. What must
    // not survive is the approval claim, because 'approved' is exactly what the
    // training export filters on.
    await asUser(db, A.grower, async () => {
      const r = await db.query(
        `insert into leaf_annotations (capture_id, client_uuid, polygon, source, review_status, reviewed_by)
         values ($1,gen_random_uuid(),'[[1,1],[2,1],[2,2]]','grower_tap','approved',$2)
         returning review_status, reviewed_by, reviewed_at`,
        [A.capture, A.agronomist],
      );
      assert.equal(r.rows[0].review_status, 'unreviewed');
      assert.equal(r.rows[0].reviewed_by, null, 'a grower stamped another user as the reviewer');
      assert.equal(r.rows[0].reviewed_at, null);
    });
  });

  test('an agronomist inserting an approved annotation keeps the approval and is recorded as the reviewer', async () => {
    // Without this the downgrade above is indistinguishable from a trigger that
    // blanks review_status for everyone, which would break sign-off entirely.
    await asUser(db, A.agronomist, async () => {
      const r = await db.query(
        `insert into leaf_annotations (capture_id, client_uuid, polygon, source, review_status)
         values ($1,gen_random_uuid(),'[[1,1],[2,1],[2,2]]','expert','approved')
         returning review_status, reviewed_by, reviewed_at`,
        [A.capture],
      );
      assert.equal(r.rows[0].review_status, 'approved');
      assert.equal(r.rows[0].reviewed_by, A.agronomist);
      assert.ok(r.rows[0].reviewed_at !== null);
    });
  });

  test('a reviewer cannot name someone else as the reviewer', async () => {
    // reviewed_by is taken from auth.uid(), not from the payload, so an
    // agronomist cannot attribute their sign-off to a colleague.
    await asUser(db, A.agronomist, async () => {
      const r = await db.query(
        `insert into leaf_annotations (capture_id, client_uuid, polygon, source, review_status, reviewed_by)
         values ($1,gen_random_uuid(),'[[1,1],[2,1],[2,2]]','expert','approved',$2)
         returning reviewed_by`,
        [A.capture, A.grower],
      );
      assert.equal(r.rows[0].reviewed_by, A.agronomist);
    });
  });

  test('a grower updating review_status is refused outright', async () => {
    // On UPDATE the trigger raises rather than downgrades: unlike an insert
    // there is no offline queue behind it, so the error has somewhere to go.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(`update leaf_annotations set review_status = 'approved' where id = $1`, [A.annotation]));
      assert.equal(r.ok, false, 'a grower approved their own annotation');
      assert.match(r.message, /only an agronomist or admin/);
    });
  });

  test('a grower can still re-sync a polygon on an annotation they own', async () => {
    // The reason the guard is a trigger and not a restrictive policy. A
    // restrictive UPDATE policy would have blocked this too, and the ordinary
    // correction path is the most common write the app makes.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(
          `update leaf_annotations set polygon = '[[5,5],[9,5],[9,9]]', was_corrected = true
           where id = $1`,
          [A.annotation],
        ));
      assert.equal(r.ok, true, r.message);
      assert.equal(r.result.affectedRows, 1);
    });
  });

  test('an agronomist approving stamps themselves and the time', async () => {
    await asUser(db, A.agronomist, async () => {
      const r = await db.query(
        `update leaf_annotations set review_status = 'approved' where id = $1
         returning review_status, reviewed_by, reviewed_at`,
        [A.annotation],
      );
      assert.equal(r.rows[0].review_status, 'approved');
      assert.equal(r.rows[0].reviewed_by, A.agronomist);
      assert.ok(r.rows[0].reviewed_at !== null);
    });
  });

  test('approving while naming someone else as reviewer still records the caller', async () => {
    // The update path needs this test as much as the insert path does, and it
    // is easy to leave out: the test above passes whether reviewed_by is
    // assigned from auth.uid() or merely defaulted to it, because it never
    // supplies a competing value. Supplying one is the whole assertion.
    //
    // reviewed_by is the field the audit trail rests on. An agronomist able to
    // attribute a sign-off to a colleague makes every approval in the training
    // set unattributable, and nothing about the row looks wrong afterwards.
    await asUser(db, A.agronomist, async () => {
      const r = await db.query(
        `update leaf_annotations
         set review_status = 'approved', reviewed_by = $2, reviewed_at = '2000-01-01T00:00:00Z'
         where id = $1
         returning reviewed_by, reviewed_at`,
        [A.annotation, A.grower],
      );
      assert.equal(r.rows[0].reviewed_by, A.agronomist, 'a sign-off was attributed to another user');
      assert.ok(
        new Date(r.rows[0].reviewed_at).getUTCFullYear() > 2020,
        'a back-dated reviewed_at was accepted',
      );
    });
  });

  test('B\'s agronomist cannot approve A\'s annotation', async () => {
    // The guard is about role; the policy is about tenancy. Both have to hold,
    // and a reviewer in the wrong organisation tests the second.
    await asUser(db, B.agronomist, async () => {
      const r = await attempt(db, () =>
        db.query(`update leaf_annotations set review_status = 'approved' where id = $1`, [A.annotation]));
      assert.equal(r.ok, true, r.message);
      assert.equal(r.result.affectedRows ?? 0, 0, 'a foreign agronomist approved an annotation');
    });
    const after = await db.query(`select review_status from leaf_annotations where id = $1`, [A.annotation]);
    assert.equal(after.rows[0].review_status, 'unreviewed');
  });
});

// ------------------------------------------------------------------- storage

describe('storage objects are scoped by the organisation folder', () => {
  const pathA = () => `${A.org}/${A.session}/${A.capture}.jpg`;
  const pathB = () => `${B.org}/${B.session}/${B.capture}.jpg`;

  test('A lists only objects under its own prefix', async () => {
    await asUser(db, A.grower, async () => {
      const r = await db.query(`select name from storage.objects where bucket_id = 'captures'`);
      const names = r.rows.map((x) => x.name);
      assert.equal(names.length, 2);
      assert.ok(names.every((n) => n.startsWith(`${A.org}/`)), names.join(', '));
    });
  });

  test('an object filed under B is invisible to A even when A\'s id appears in the path', async () => {
    // The read counterpart of the "sneaky path" write test. Only the first
    // segment decides ownership; a policy that asked whether the caller's id
    // appears anywhere in the name would hand this object to A, and every
    // correctly-filed object in the bucket would still come back right, so the
    // list assertions above cannot see the difference.
    await asUser(db, A.grower, async () => {
      const r = await db.query(`select name from storage.objects where name = $1`, [ids.misfiled]);
      assert.equal(r.rows.length, 0, 'a misfiled object leaked on a substring match');
    });
    // And it does belong to B, whose prefix it carries — otherwise the test
    // above would pass against a policy that hides the object from everyone.
    await asUser(db, B.grower, async () => {
      const r = await db.query(`select name from storage.objects where name = $1`, [ids.misfiled]);
      assert.equal(r.rows.length, 1);
    });
  });

  test('an object at the bucket root is readable by nobody', async () => {
    // foldername() of a bare filename is the empty array, so [1] is NULL and
    // the comparison is NULL, not true. An unprefixed object belongs to no
    // organisation and must not fall to whoever asks first.
    for (const u of [A.grower, B.grower]) {
      await asUser(db, u, async () => {
        const r = await db.query(`select name from storage.objects where name = $1`, [ids.rootObject]);
        assert.equal(r.rows.length, 0);
      });
    }
  });

  test('the captures policies do not reach into another bucket', async () => {
    // The object is prefixed with A's own organisation id and is still not A's
    // to read here, because these policies are about one bucket. A policy that
    // dropped `bucket_id = 'captures'` would authorise every bucket the project
    // ever grows, retroactively, and nothing in the captures tests would change.
    await asUser(db, A.grower, async () => {
      const r = await db.query(`select name from storage.objects where bucket_id = 'exports'`);
      assert.equal(r.rows.length, 0, 'the captures policy authorised another bucket');

      const w = await attempt(db, () =>
        db.query(`insert into storage.objects (bucket_id, name) values ('exports', $1)`,
          [`${A.org}/injected.csv`]));
      assert.equal(w.ok, false, 'a client wrote into a bucket with no policy of its own');
    });
  });

  test('naming B\'s object path directly does not fetch it', async () => {
    await asUser(db, A.grower, async () => {
      const r = await db.query(`select name from storage.objects where name = $1`, [pathB()]);
      assert.equal(r.rows.length, 0);
    });
  });

  test('A can upload under its own prefix', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(`insert into storage.objects (bucket_id, name) values ('captures', $1)`,
          [`${A.org}/${A.session}/new.jpg`]));
      assert.equal(r.ok, true, r.message);
    });
  });

  test('A cannot upload under B\'s prefix', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(`insert into storage.objects (bucket_id, name) values ('captures', $1)`,
          [`${B.org}/${B.session}/stolen.jpg`]));
      assert.equal(r.ok, false, 'an object was written into another organisation\'s folder');
    });
  });

  test('an object dropped at the bucket root is refused', async () => {
    // storage.foldername returns every segment except the last, so a bare
    // filename gives the empty array and [1] is NULL. The policy must reject
    // that rather than let NULL slip through as a match — an unprefixed object
    // belongs to no organisation and would be readable by none, or by all,
    // depending on how the comparison were written.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(`insert into storage.objects (bucket_id, name) values ('captures', 'loose.jpg')`));
      assert.equal(r.ok, false, 'an object was written to the bucket root');
    });
  });

  test('a path that merely contains B\'s id further down is still refused', async () => {
    // The policy indexes the first segment specifically. A LIKE or a
    // position() test would admit this.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(`insert into storage.objects (bucket_id, name) values ('captures', $1)`,
          [`${B.org}-x/${A.org}/sneaky.jpg`]));
      assert.equal(r.ok, false);
    });
  });

  test('A can overwrite its own object, which is what makes upload retry safe', async () => {
    // The UPDATE policy exists for the client's upsert-on-retry: the key is
    // derived from the capture's client_uuid, so an overwrite is byte-for-byte
    // the same image. Without it a retry after a lost response fails.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        db.query(`update storage.objects set updated_at = now() where name = $1`, [pathA()]));
      assert.equal(r.ok, true, r.message);
      assert.equal(r.result.affectedRows, 1);
    });
  });

  test('A cannot overwrite B\'s object, and cannot move its own into B\'s folder', async () => {
    await asUser(db, A.grower, async () => {
      const blind = await attempt(db, () =>
        db.query(`update storage.objects set updated_at = now() where name = $1`, [pathB()]));
      assert.equal(blind.ok, true, blind.message);
      assert.equal(blind.result.affectedRows ?? 0, 0);

      const moved = await attempt(db, () =>
        db.query(`update storage.objects set name = $1 where name = $2`,
          [`${B.org}/${B.session}/moved.jpg`, pathA()]));
      assert.equal(moved.ok, false, 'an object was moved into another organisation\'s folder');
    });
  });
});
