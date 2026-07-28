/**
 * Two complete, independent tenants.
 *
 * Seeded as the superuser, deliberately: row security does not apply to a
 * superuser, so the seed can build both organisations without any policy
 * getting in the way, and every later assertion is then made from inside a
 * tenant with SET ROLE. Seeding through the policies instead would mean a
 * broken policy produced an empty database and a suite of tests that passed
 * because there was nothing to leak.
 *
 * Both tenants are built by the same function with the same shape — same
 * cultivar, same plant code, same leaf class — so that nothing distinguishes
 * org A's rows from org B's except which organisation they belong to. If a
 * query returns the wrong tenant's data, no incidental difference will make it
 * obvious; the test has to catch it by id.
 */

const ids = {
  a: {
    org: '11111111-1111-4111-8111-111111111111',
    grower: '11111111-1111-4111-8111-1111111111a1',
    agronomist: '11111111-1111-4111-8111-1111111111a2',
    site: '11111111-1111-4111-8111-1111111111b1',
    bench: '11111111-1111-4111-8111-1111111111b2',
    batch: '11111111-1111-4111-8111-1111111111b3',
    plant: '11111111-1111-4111-8111-1111111111c1',
    session: '11111111-1111-4111-8111-1111111111d1',
    capture: '11111111-1111-4111-8111-1111111111d2',
    capture2: '11111111-1111-4111-8111-1111111111d3',
    annotation: '11111111-1111-4111-8111-1111111111e1',
    annotation2: '11111111-1111-4111-8111-1111111111e2',
    measurement: '11111111-1111-4111-8111-1111111111f1',
    measurement2: '11111111-1111-4111-8111-1111111111f2',
    model: '11111111-1111-4111-8111-1111111111aa',
  },
  b: {
    org: '22222222-2222-4222-8222-222222222222',
    grower: '22222222-2222-4222-8222-2222222222a1',
    agronomist: '22222222-2222-4222-8222-2222222222a2',
    site: '22222222-2222-4222-8222-2222222222b1',
    bench: '22222222-2222-4222-8222-2222222222b2',
    batch: '22222222-2222-4222-8222-2222222222b3',
    plant: '22222222-2222-4222-8222-2222222222c1',
    session: '22222222-2222-4222-8222-2222222222d1',
    capture: '22222222-2222-4222-8222-2222222222d2',
    capture2: '22222222-2222-4222-8222-2222222222d3',
    annotation: '22222222-2222-4222-8222-2222222222e1',
    annotation2: '22222222-2222-4222-8222-2222222222e2',
    measurement: '22222222-2222-4222-8222-2222222222f1',
    measurement2: '22222222-2222-4222-8222-2222222222f2',
    model: '22222222-2222-4222-8222-2222222222aa',
  },
  // A model belonging to no organisation. models_read admits it to everyone on
  // purpose — a shared baseline is not tenant data — so it is seeded separately
  // to keep that case distinguishable from a leak.
  shared: '33333333-3333-4333-8333-333333333333',
};

// Storage keys that should belong to nobody who asks for them. Declared here
// rather than built in the test so the seed and the assertions cannot drift.
ids.misfiled = `${ids.b.org}/${ids.a.org}/misfiled.jpg`;
ids.rootObject = 'loose-at-the-root.jpg';
// Correctly prefixed for org A, but in a bucket the captures policies do not name.
ids.otherBucket = `${ids.a.org}/quarterly-summary.csv`;

async function seedOrg(db, k, name) {
  const o = ids[k];
  await db.query(`insert into auth.users (id, email) values ($1,$2),($3,$4)`, [
    o.grower, `grower@${name}.example`, o.agronomist, `agro@${name}.example`,
  ]);
  await db.query(`insert into organisations (id, name) values ($1,$2)`, [o.org, name]);
  await db.query(
    `insert into profiles (id, organisation_id, display_name, role)
     values ($1,$2,'Grower','grower'), ($3,$2,'Agronomist','agronomist')`,
    [o.grower, o.org, o.agronomist],
  );
  // Pot diameter lives on the batch with a site default behind it, which is the
  // arrangement v_plant_scale resolves. Both are set here so a test can tell the
  // two apart: a view that quietly fell back to the site default when the batch
  // had its own value would otherwise look correct.
  await db.query(
    `insert into sites (id, organisation_id, name, default_pot_diameter_mm, scale_method)
     values ($1,$2,'Site',110,'pot_rim')`,
    [o.site, o.org],
  );
  await db.query(
    `insert into benches (id, site_id, name, pot_pitch_mm) values ($1,$2,'Bench 1',150)`,
    [o.bench, o.site],
  );
  await db.query(
    `insert into batches (id, site_id, code, cultivar, pot_diameter_mm)
     values ($1,$2,'BATCH-1','Phal. Sogo Yukidian',120)`,
    [o.batch, o.site],
  );
  await db.query(
    `insert into plants (id, batch_id, bench_id, code) values ($1,$2,$3,'P-001')`,
    [o.plant, o.batch, o.bench],
  );
  await db.query(
    `insert into capture_sessions (id, organisation_id, bench_id, operator_id, protocol_version)
     values ($1,$2,$3,$4,'1.0')`,
    [o.session, o.org, o.bench, o.grower],
  );
  // Two rounds, fourteen days apart, because v_plant_growth is a lag() over
  // measured_at: with a single measurement every growth column is null and the
  // view returns a row that proves nothing about the arithmetic or about which
  // tenant's history it drew from.
  await round(db, o, 1, '2026-07-01T08:00:00Z', 620);
  await round(db, o, 2, '2026-07-15T08:00:00Z', 718);

  await db.query(
    `insert into model_versions (id, organisation_id, name, version, metrics, notes)
     values ($1,$2,'heart-seg','1.0','{"iou":0.81}','tenant private')`,
    [o.model, o.org],
  );
}

async function round(db, o, n, at, lengthPx) {
  const capture = n === 1 ? o.capture : o.capture2;
  const annotation = n === 1 ? o.annotation : o.annotation2;
  const measurement = n === 1 ? o.measurement : o.measurement2;
  const path = `${o.org}/${o.session}/${capture}.jpg`;

  await db.query(
    `insert into captures (id, session_id, plant_id, client_uuid, captured_at,
       image_width, image_height, quality_passed, px_per_mm, scale_method, upload_state, storage_path)
     values ($1,$2,$3,$1,$4,4284,5712,true,6.2,'pot_rim','stored',$5)`,
    [capture, o.session, o.plant, at, path],
  );
  await db.query(
    `insert into leaf_annotations (id, capture_id, client_uuid, leaf_class, polygon, source)
     values ($1,$2,$1,'heart',$3,'grower_tap')`,
    [annotation, capture, JSON.stringify([[10, 10], [20, 10], [20, 20], [10, 20]])],
  );
  await db.query(
    `insert into measurements (id, annotation_id, plant_id, client_uuid, measured_at,
       length_px, width_px, px_per_mm)
     values ($1,$2,$3,$1,$4,$5,240,6.2)`,
    [measurement, annotation, o.plant, at, lengthPx],
  );
  await db.query(
    `insert into storage.objects (bucket_id, name) values ('captures', $1)`,
    [path],
  );
}

export async function seedTwoTenants(db) {
  await seedOrg(db, 'a', 'orchid-a');
  await seedOrg(db, 'b', 'orchid-b');
  await db.query(
    `insert into model_versions (id, organisation_id, name, version, metrics, notes)
     values ($1,null,'heart-seg-base','0.9','{"iou":0.74}','shared baseline')`,
    [ids.shared],
  );

  // An object filed under B whose path also contains A's organisation id, and
  // one at the bucket root belonging to nobody. Neither can be created through
  // the insert policy — that is what the write tests assert — so they are put
  // here as the superuser, because the READ policy has to be tested against
  // objects that already exist. Without them every object in the bucket is
  // correctly filed, and a read policy loosened from `foldername(name)[1] = org`
  // to a substring match returns exactly the same rows as the correct one.
  await db.query(
    `insert into storage.objects (bucket_id, name) values ('captures', $1), ('captures', $2)`,
    [ids.misfiled, ids.rootObject],
  );

  // A second bucket, with an object correctly prefixed by org A. The captures
  // policies name their bucket explicitly and must not authorise anything here;
  // without a bucket that is not `captures`, dropping `bucket_id = 'captures'`
  // from those policies changes nothing any test can see. A real project grows
  // buckets — exports, thumbnails, model artefacts — and each needs its own
  // policy rather than inheriting one written for images.
  await db.query(
    `insert into storage.buckets (id, name, public) values ('exports','exports',false)`,
  );
  await db.query(
    `insert into storage.objects (bucket_id, name) values ('exports', $1)`,
    [ids.otherBucket],
  );
  return ids;
}

export { ids };
