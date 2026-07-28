/**
 * The four sync RPCs, called with the payloads the device actually sends.
 *
 * `check_schema.py` compares the keys the RPCs read against the keys
 * `app/src/db/database.ts` writes, which catches a rename and nothing else. It
 * cannot tell you that a replayed payload blanks a correction, that an upsert
 * silently revokes an approval, or that a foreign uuid is accepted — those are
 * behaviours, and behaviours have to be executed.
 *
 * The payload builders below are transcribed from database.ts rather than
 * imported, because the app is TypeScript and this harness is not. That makes
 * them a duplicate, and a duplicate can drift; `check_schema.py` is what keeps
 * the key names honest, and the transcription is noted at each builder so the
 * pairing is not accidental.
 *
 * The scenario every test here is about is one specific failure: a request that
 * commits on the server and whose response is lost. The device cannot tell that
 * apart from a request that never arrived, so it sends again — and it sends the
 * payload it still has, which is the ORIGINAL one, not one reflecting anything
 * corrected since. Every "replay" test below re-sends the original deliberately.
 */

import { test, before, beforeEach, describe } from 'node:test';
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

/** Call an RPC the way PostgREST does: one jsonb argument. */
const rpc = (fn, payload) =>
  db.query(`select ${fn}($1::jsonb) as id`, [JSON.stringify(payload)]);

/** A fresh client uuid per row, so tests cannot collide through the upsert key. */
let n = 0;
const uuid = () => {
  n += 1;
  const h = n.toString(16).padStart(12, '0');
  return `44444444-4444-4444-8444-${h}`;
};

// Transcribed from database.ts `endSession` / `ensureOpenSession`.
const sessionPayload = (o = {}) => ({
  id: uuid(),
  organisation_id: A.org,
  bench_id: A.bench,
  operator_id: A.grower,
  started_at: '2026-07-20T08:00:00.000Z',
  ended_at: null,
  protocol_version: '1.0',
  app_version: '0.1.0',
  device_model: 'iPhone15,2',
  ...o,
});

// Transcribed from database.ts `capturePayload`.
const capturePayload = (o = {}) => ({
  client_uuid: uuid(),
  session_client_uuid: A.session,
  plant_id: A.plant,
  captured_at: '2026-07-20T08:01:00.000Z',
  storage_path: null,
  image_width: 4284,
  image_height: 5712,
  quality: { blurScore: 180, highlightFraction: 0.01, centreOccupancy: 0.42 },
  quality_passed: true,
  blur_score: 180,
  highlight_fraction: 0.01,
  centre_occupancy: 0.42,
  px_per_mm: null,
  scale_method: null,
  scale_confidence: null,
  device_pitch_deg: 1.2,
  device_roll_deg: 0.4,
  upload_state: 'pending',
  ...o,
});

// Transcribed from database.ts `insertAnnotation`.
const annotationPayload = (o = {}) => ({
  client_uuid: uuid(),
  capture_client_uuid: A.capture,
  leaf_class: 'heart',
  tap_x: 2100,
  tap_y: 2800,
  polygon: [[10, 10], [30, 10], [30, 40], [10, 40]],
  source: 'grower_tap',
  was_corrected: false,
  review_status: 'unreviewed',
  created_at: '2026-07-20T08:02:00.000Z',
  ...o,
});

// Transcribed from database.ts `insertMeasurement`.
const measurementPayload = (o = {}) => ({
  client_uuid: uuid(),
  annotation_client_uuid: A.annotation,
  plant_id: A.plant,
  measured_at: '2026-07-20T08:02:05.000Z',
  length_px: 640,
  width_px: 250,
  area_px: 120000,
  px_per_mm: 6.2,
  method: 'tap_assisted',
  is_ground_truth: false,
  ...o,
});

const one = async (sql, params) => (await db.query(sql, params)).rows[0];

// ------------------------------------------------------------- sync_session

describe('sync_session', () => {
  test('creates the session and returns the client uuid as the row id', async () => {
    // Sessions are the one entity whose client uuid IS the primary key, which is
    // what lets sync_capture resolve a parent the device has never had an id for.
    const p = sessionPayload();
    await asUser(db, A.grower, async () => {
      const r = await rpc('sync_session', p);
      assert.equal(r.rows[0].id, p.id);
      const row = await one(`select organisation_id, protocol_version, ended_at
                             from capture_sessions where id = $1`, [p.id]);
      assert.equal(row.organisation_id, A.org);
      assert.equal(row.protocol_version, '1.0');
      assert.equal(row.ended_at, null);
    });
  });

  test('a replayed payload creates no second row', async () => {
    const p = sessionPayload();
    await asUser(db, A.grower, async () => {
      const first = await rpc('sync_session', p);
      const second = await rpc('sync_session', p);
      assert.equal(second.rows[0].id, first.rows[0].id);
      const c = await one(`select count(*)::int as n from capture_sessions where id = $1`, [p.id]);
      assert.equal(c.n, 1);
    });
  });

  test('re-syncing with ended_at closes the round', async () => {
    // The device opens a session, syncs, keeps capturing, then stamps ended_at
    // and syncs the same id again. Without this the server's "sessions in
    // progress" is a number that only ever grows.
    const p = sessionPayload();
    await asUser(db, A.grower, async () => {
      await rpc('sync_session', p);
      await rpc('sync_session', { ...p, ended_at: '2026-07-20T09:30:00.000Z' });
      const row = await one(`select ended_at from capture_sessions where id = $1`, [p.id]);
      assert.ok(row.ended_at !== null);
    });
  });

  test('an empty string for ended_at is read as null, not as a cast error', async () => {
    // The RPC uses nullif(...,'') on every optional uuid and timestamp. A device
    // that serialises a missing value as '' rather than omitting the key would
    // otherwise fail on a cast, and it would fail forever, because the payload
    // is in the outbox and the outbox retries.
    const p = sessionPayload({ ended_at: '', bench_id: '', operator_id: '' });
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () => rpc('sync_session', p));
      assert.equal(r.ok, true, r.message);
      const row = await one(`select bench_id, operator_id, ended_at
                             from capture_sessions where id = $1`, [p.id]);
      assert.equal(row.bench_id, null);
      assert.equal(row.operator_id, null);
      assert.equal(row.ended_at, null);
    });
  });

  test('a replay of the payload sent while the round was open does not re-open it', async () => {
    // The same stale-retry shape as the capture scale, and it was live here with
    // nothing in front of it: `ended_at = excluded.ended_at` with no insert
    // default behind it passes the null straight through. The device closes the
    // round; the response to the FIRST sync is what was lost, so the outbox
    // re-sends the payload from when the round was still open, and the round
    // re-opens. Nothing in the app ends a session twice, so this would only ever
    // have shown up on a phone in a glasshouse with bad signal.
    // bench_id starts null here rather than at its usual value, because a replay
    // that carries the same bench as the correction cannot tell a coalesced
    // assignment from an uncoalesced one.
    const p = sessionPayload({ bench_id: null });
    await asUser(db, A.grower, async () => {
      await rpc('sync_session', p);
      await rpc('sync_session', { ...p, ended_at: '2026-07-20T09:30:00.000Z', bench_id: A.bench });
      await rpc('sync_session', p);
      const row = await one(`select ended_at, bench_id from capture_sessions where id = $1`, [p.id]);
      assert.ok(row.ended_at !== null, 'a replay re-opened a closed session');
      assert.equal(row.bench_id, A.bench, 'a replay detached the session from its bench');
    });
  });

  test('a session claiming another organisation is refused', async () => {
    // SECURITY INVOKER is the whole reason this holds: the RPC runs with the
    // caller's rights, so sessions_rw applies inside it. Marked DEFINER it would
    // be a hole straight through every policy in the schema, reachable by any
    // authenticated device.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () => rpc('sync_session', sessionPayload({ organisation_id: B.org })));
      assert.equal(r.ok, false, 'a device opened a session inside another organisation');
      assert.match(r.message, /row-level security/i);
    });
  });
});

// ------------------------------------------------------------- sync_capture

describe('sync_capture', () => {
  test('resolves the session from its client uuid and stores the capture', async () => {
    const p = capturePayload();
    await asUser(db, A.grower, async () => {
      const r = await rpc('sync_capture', p);
      const row = await one(`select session_id, plant_id, image_width, quality_passed, quality
                             from captures where id = $1`, [r.rows[0].id]);
      assert.equal(row.session_id, A.session);
      assert.equal(row.plant_id, A.plant);
      assert.equal(row.image_width, 4284);
      assert.equal(row.quality_passed, true);
      assert.equal(row.quality.blurScore, 180);
    });
  });

  test('an unknown session is refused by name rather than by constraint', async () => {
    // The device can act on "unknown session": it means the parent has not
    // synced yet and the item should wait. A raw foreign key error names a
    // column the device never sent.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        rpc('sync_capture', capturePayload({ session_client_uuid: uuid() })));
      assert.equal(r.ok, false);
      assert.match(r.message, /unknown session/);
    });
  });

  test('another organisation\'s session is indistinguishable from a missing one', async () => {
    // And that is correct. The lookup runs under RLS, so B's session is simply
    // not there. Reporting anything more specific would confirm the id exists.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        rpc('sync_capture', capturePayload({ session_client_uuid: B.session })));
      assert.equal(r.ok, false);
      assert.match(r.message, /unknown session/);
    });
  });

  test('another organisation\'s plant is refused', async () => {
    // The explicit plant check inside the RPC. Foreign key checks bypass RLS, so
    // without it the insert would succeed against B's plant and corrupt B's
    // growth series with a plant that was never photographed.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () => rpc('sync_capture', capturePayload({ plant_id: B.plant })));
      assert.equal(r.ok, false, 'a capture was attached to another organisation\'s plant');
      assert.match(r.message, /unknown or inaccessible plant/);
    });
  });

  test('a replay of the original payload does not blank a scale measured since', async () => {
    // The bug this is about, in order: the capture syncs with px_per_mm null;
    // the grower taps the pot rim and the scale syncs; the FIRST request's
    // response was lost, so the outbox re-sends the original, which still says
    // null. Uncoalesced, that assignment erases the millimetre scale and every
    // measurement on the capture silently becomes unscalable.
    const p = capturePayload();
    await asUser(db, A.grower, async () => {
      const created = await rpc('sync_capture', p);
      const id = created.rows[0].id;

      await rpc('sync_capture', { ...p, px_per_mm: 6.2, scale_method: 'pot_rim', scale_confidence: 0.9 });
      await rpc('sync_capture', { ...p, storage_path: `${A.org}/${A.session}/${p.client_uuid}.jpg` });

      // The replay: byte-for-byte what the device first sent.
      await rpc('sync_capture', p);

      const row = await one(`select px_per_mm, scale_method, scale_confidence, storage_path
                             from captures where id = $1`, [id]);
      assert.equal(Number(row.px_per_mm), 6.2, 'a replay erased the measured scale');
      assert.equal(row.scale_method, 'pot_rim');
      assert.equal(Number(row.scale_confidence), 0.9);
      assert.ok(row.storage_path !== null, 'a replay erased the uploaded image path');
    });
  });

  test('upload_state is the one field a replay is allowed to move backwards', async () => {
    // The deliberate exception. The device is the only party that knows whether
    // the image actually made it, so its value wins even when it is worse news
    // than what the server already had.
    const p = capturePayload({ upload_state: 'stored' });
    await asUser(db, A.grower, async () => {
      const created = await rpc('sync_capture', p);
      await rpc('sync_capture', { ...p, upload_state: 'failed' });
      const row = await one(`select upload_state from captures where id = $1`, [created.rows[0].id]);
      assert.equal(row.upload_state, 'failed');
    });
  });

  test('but silence is not the device reporting a failure', async () => {
    // The exception above is "a value the device actually sends wins", not "the
    // insert default wins". Taken from `excluded`, an absent upload_state
    // becomes 'pending' and the uploader re-uploads an image that is already
    // stored — which is wasteful rather than dangerous, and would therefore
    // never have been noticed.
    const { upload_state, ...bare } = capturePayload();
    await asUser(db, A.grower, async () => {
      const created = await rpc('sync_capture', { ...bare, upload_state: 'stored' });
      await rpc('sync_capture', bare);
      const row = await one(`select upload_state from captures where id = $1`, [created.rows[0].id]);
      assert.equal(row.upload_state, 'stored', 'an absent upload_state reset a stored image to pending');
    });
  });

  test('a replay creates no second capture', async () => {
    const p = capturePayload();
    await asUser(db, A.grower, async () => {
      const a = await rpc('sync_capture', p);
      const b = await rpc('sync_capture', p);
      assert.equal(b.rows[0].id, a.rows[0].id);
      const c = await one(`select count(*)::int as n from captures where client_uuid = $1`,
        [p.client_uuid]);
      assert.equal(c.n, 1);
    });
  });

  test('an absent scale_method falls back to none rather than failing the check constraint', async () => {
    // captures.scale_method is constrained to a fixed vocabulary. A capture
    // taken before the grower has measured anything genuinely has no method, and
    // the coalesce is what keeps that from being an error the device retries.
    const p = capturePayload();
    delete p.scale_method;
    await asUser(db, A.grower, async () => {
      const r = await rpc('sync_capture', p);
      const row = await one(`select scale_method from captures where id = $1`, [r.rows[0].id]);
      assert.equal(row.scale_method, 'none');
    });
  });
});

// ---------------------------------------------------------- sync_annotation

describe('sync_annotation', () => {
  test('resolves the capture from its client uuid and records the caller as author', async () => {
    const p = annotationPayload();
    await asUser(db, A.grower, async () => {
      const r = await rpc('sync_annotation', p);
      const row = await one(`select capture_id, created_by, leaf_class, source, polygon
                             from leaf_annotations where id = $1`, [r.rows[0].id]);
      assert.equal(row.capture_id, A.capture);
      assert.equal(row.created_by, A.grower, 'created_by must come from auth.uid(), not the payload');
      assert.equal(row.leaf_class, 'heart');
      assert.equal(row.source, 'grower_tap');
      assert.equal(row.polygon.length, 4);
    });
  });

  test('a payload naming someone else as author is still attributed to the caller', async () => {
    // The test above passes whether created_by is assigned from auth.uid() or
    // merely falls back to it, because the payload it sends carries no competing
    // value — the same gap the reviewed_by tests in the RLS suite had, found the
    // same way. created_by is the provenance of a training label: it is what
    // says a human in a glasshouse drew this outline rather than a model, and
    // if the client can set it, it says nothing at all.
    await asUser(db, A.grower, async () => {
      const r = await rpc('sync_annotation',
        annotationPayload({ created_by: A.agronomist }));
      const row = await one(`select created_by from leaf_annotations where id = $1`, [r.rows[0].id]);
      assert.equal(row.created_by, A.grower, 'an annotation was attributed to another user');
    });
  });

  test('a missing polygon is reported as a missing polygon', async () => {
    // polygon is NOT NULL with no default, and `p->'polygon'` on an absent key
    // yields SQL NULL rather than erroring — so without the explicit check the
    // device gets a constraint error naming a column it never sent, on a row it
    // will then retry forever.
    const p = annotationPayload();
    delete p.polygon;
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () => rpc('sync_annotation', p));
      assert.equal(r.ok, false);
      assert.match(r.message, /has no polygon array/);
    });
  });

  test('a JSON null polygon is treated as missing, not as a value', async () => {
    // What JSON.stringify(null) produces. It is jsonb 'null', which is not SQL
    // NULL, so a check written only against SQL NULL would let it through.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () => rpc('sync_annotation', annotationPayload({ polygon: null })));
      assert.equal(r.ok, false);
      assert.match(r.message, /has no polygon array/);
    });
  });

  test('a polygon that is not an array is refused', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        rpc('sync_annotation', annotationPayload({ polygon: { points: [] } })));
      assert.equal(r.ok, false);
      assert.match(r.message, /has no polygon array/);
    });
  });

  test('an unknown capture is refused by name', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        rpc('sync_annotation', annotationPayload({ capture_client_uuid: uuid() })));
      assert.equal(r.ok, false);
      assert.match(r.message, /unknown capture/);
    });
  });

  test('another organisation\'s capture is refused', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        rpc('sync_annotation', annotationPayload({ capture_client_uuid: B.capture })));
      assert.equal(r.ok, false);
      assert.match(r.message, /unknown capture/);
    });
  });

  test('a device cannot sync an annotation that is already approved', async () => {
    // The RPC takes review_status straight from the payload, so the BEFORE
    // INSERT branch of guard_annotation_review is what stops a phone from
    // writing a row that is already signed off. 'approved' is exactly what the
    // training export filters on, so nothing downstream would question it.
    await asUser(db, A.grower, async () => {
      const r = await rpc('sync_annotation', annotationPayload({ review_status: 'approved' }));
      const row = await one(`select review_status, reviewed_by from leaf_annotations where id = $1`,
        [r.rows[0].id]);
      assert.equal(row.review_status, 'unreviewed');
      assert.equal(row.reviewed_by, null);
    });
  });

  test('a replay does not revoke an approval granted since', async () => {
    // The other half of the same problem, and the reason review_status is
    // absent from the RPC's DO UPDATE list. An agronomist approves; the device's
    // original request turns out to have been lost; the retry carries
    // 'unreviewed' and would undo the sign-off with nobody informed.
    const p = annotationPayload();
    await asUser(db, A.agronomist, async () => {
      const created = await rpc('sync_annotation', p);
      const id = created.rows[0].id;
      await db.query(`update leaf_annotations set review_status = 'approved' where id = $1`, [id]);

      await rpc('sync_annotation', p);

      const row = await one(`select review_status, reviewed_by from leaf_annotations where id = $1`, [id]);
      assert.equal(row.review_status, 'approved', 'a replayed payload revoked an approval');
      assert.equal(row.reviewed_by, A.agronomist);
    });
  });

  test('a corrected polygon and a re-tap both survive the upsert', async () => {
    // tap_x/tap_y are read on insert, which satisfies a static check that only
    // asks whether the RPC reads a key. If they were left out of the DO UPDATE
    // list a re-tap would be silently discarded — and tap-versus-polygon
    // distance is the entire measure of whether assisted segmentation helps.
    const p = annotationPayload();
    await asUser(db, A.grower, async () => {
      const created = await rpc('sync_annotation', p);
      const id = created.rows[0].id;
      await rpc('sync_annotation', {
        ...p,
        tap_x: 2222,
        tap_y: 2999,
        polygon: [[1, 1], [2, 1], [2, 2]],
        was_corrected: true,
        source: 'grower_corrected',
      });
      const row = await one(`select tap_x, tap_y, polygon, was_corrected, source
                             from leaf_annotations where id = $1`, [id]);
      assert.equal(Number(row.tap_x), 2222);
      assert.equal(Number(row.tap_y), 2999);
      assert.equal(row.polygon.length, 3);
      assert.equal(row.was_corrected, true);
      assert.equal(row.source, 'grower_corrected');
    });
  });

  test('a replay with null taps does not blank a re-tap', async () => {
    // tap_x/tap_y are coalesced in the DO UPDATE for the same reason the capture
    // scale fields are: the replayed payload is the original one.
    const p = annotationPayload({ tap_x: null, tap_y: null });
    await asUser(db, A.grower, async () => {
      const created = await rpc('sync_annotation', p);
      const id = created.rows[0].id;
      await rpc('sync_annotation', { ...p, tap_x: 1500, tap_y: 1600 });
      await rpc('sync_annotation', p);
      const row = await one(`select tap_x, tap_y from leaf_annotations where id = $1`, [id]);
      assert.equal(Number(row.tap_x), 1500, 'a replay erased a re-tap');
      assert.equal(Number(row.tap_y), 1600);
    });
  });

  test('a replay missing the defaulted keys does not revert a re-classification', async () => {
    // leaf_class, source and was_corrected are all defaulted on insert, which is
    // what makes assigning them from `excluded` unsafe: excluded carries the
    // default, never a null, so a coalesce against it can never fire. The app
    // sends all three on every sync, so this is not reachable from the app
    // today — it is here so that the RPC does not depend on that staying true,
    // and so the mutation that reverts the clause to `excluded` goes red.
    const { leaf_class, source, was_corrected, ...bare } = annotationPayload();
    await asUser(db, A.grower, async () => {
      const created = await rpc('sync_annotation', bare);
      const id = created.rows[0].id;
      await rpc('sync_annotation', {
        ...bare, leaf_class: 'mature', source: 'grower_corrected', was_corrected: true,
      });
      await rpc('sync_annotation', bare);
      const row = await one(`select leaf_class, source, was_corrected
                             from leaf_annotations where id = $1`, [id]);
      assert.equal(row.leaf_class, 'mature', 'a replay reverted a re-classified leaf to heart');
      assert.equal(row.source, 'grower_corrected', 'a replay reverted a corrected outline to grower_tap');
      assert.equal(row.was_corrected, true, 'a replay marked a corrected annotation uncorrected');
    });
  });
});

// --------------------------------------------------------- sync_measurement

describe('sync_measurement', () => {
  test('resolves the annotation and stores the measurement', async () => {
    const p = measurementPayload();
    await asUser(db, A.grower, async () => {
      const r = await rpc('sync_measurement', p);
      const row = await one(`select annotation_id, plant_id, length_px, px_per_mm, length_mm, method
                             from measurements where id = $1`, [r.rows[0].id]);
      assert.equal(row.annotation_id, A.annotation);
      assert.equal(row.plant_id, A.plant);
      assert.equal(Number(row.length_px), 640);
      // length_mm is a generated column; that it computes is worth one assertion
      // here because it is what every growth figure downstream is built from.
      assert.ok(Math.abs(Number(row.length_mm) - 640 / 6.2) < 0.01);
      assert.equal(row.method, 'tap_assisted');
    });
  });

  test('an unknown annotation is refused by name', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        rpc('sync_measurement', measurementPayload({ annotation_client_uuid: uuid() })));
      assert.equal(r.ok, false);
      assert.match(r.message, /unknown annotation/);
    });
  });

  test('another organisation\'s annotation is refused', async () => {
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () =>
        rpc('sync_measurement', measurementPayload({ annotation_client_uuid: B.annotation })));
      assert.equal(r.ok, false);
      assert.match(r.message, /unknown annotation/);
    });
  });

  test('another organisation\'s plant is refused by the policy', async () => {
    // sync_measurement has no explicit plant check the way sync_capture does; it
    // relies on measurements_rw constraining plant_id. That is only true because
    // the policy constrains both foreign keys, which is why this test lives here
    // as well as in the RLS suite.
    await asUser(db, A.grower, async () => {
      const r = await attempt(db, () => rpc('sync_measurement', measurementPayload({ plant_id: B.plant })));
      assert.equal(r.ok, false);
      assert.match(r.message, /row-level security/i);
    });
  });

  test('a later caliper reading is allowed to upgrade the row to ground truth', async () => {
    // A grower measuring with calipers AFTER the tap measurement has synced is
    // precisely the row model evaluation depends on. Leaving is_ground_truth out
    // of the DO UPDATE list drops the flag and the evaluation set quietly
    // shrinks to nothing.
    const p = measurementPayload();
    await asUser(db, A.grower, async () => {
      const created = await rpc('sync_measurement', p);
      const id = created.rows[0].id;
      await rpc('sync_measurement', { ...p, method: 'caliper', is_ground_truth: true, length_px: 655 });
      const row = await one(`select method, is_ground_truth, length_px from measurements where id = $1`, [id]);
      assert.equal(row.is_ground_truth, true, 'a ground-truth flag was dropped on re-sync');
      assert.equal(row.method, 'caliper');
      assert.equal(Number(row.length_px), 655);
    });
  });

  test('a replay does not downgrade a caliper reading back to an estimate', async () => {
    // The other half of the test above, and the more damaging direction. method
    // and is_ground_truth are defaulted on insert ('tap_assisted', false), so
    // taking them from `excluded` writes those defaults over the caliper reading
    // whenever the keys are absent. The row does not disappear — it silently
    // leaves the evaluation set and is scored as a model prediction against
    // itself, which reads as perfect agreement.
    const { method, is_ground_truth, ...bare } = measurementPayload();
    await asUser(db, A.grower, async () => {
      const created = await rpc('sync_measurement', bare);
      const id = created.rows[0].id;
      await rpc('sync_measurement', { ...bare, method: 'caliper', is_ground_truth: true });
      await rpc('sync_measurement', bare);
      const row = await one(`select method, is_ground_truth from measurements where id = $1`, [id]);
      assert.equal(row.is_ground_truth, true, 'a replay revoked a caliper ground-truth flag');
      assert.equal(row.method, 'caliper', 'a replay downgraded a caliper reading to tap_assisted');
    });
  });

  test('a replay creates no second measurement', async () => {
    const p = measurementPayload();
    await asUser(db, A.grower, async () => {
      await rpc('sync_measurement', p);
      await rpc('sync_measurement', p);
      const c = await one(`select count(*)::int as n from measurements where client_uuid = $1`,
        [p.client_uuid]);
      assert.equal(c.n, 1);
    });
  });
});

// -------------------------------------------------------- the chain, in order

describe('a whole round, synced in the order the outbox drains it', () => {
  test('session, capture, annotation, measurement, each resolving the last', async () => {
    // The outbox orders items by dependency, and every RPC resolves its parent
    // by the parent's CLIENT uuid — an id the device assigned offline and the
    // server has never seen before this sequence. Testing the four functions
    // separately against seeded parents does not exercise that at all.
    const s = sessionPayload();
    const c = capturePayload({ session_client_uuid: s.id });
    const a = annotationPayload({ capture_client_uuid: c.client_uuid });
    const m = measurementPayload({ annotation_client_uuid: a.client_uuid });

    await asUser(db, A.grower, async () => {
      await rpc('sync_session', s);
      await rpc('sync_capture', c);
      await rpc('sync_annotation', a);
      const measurement = await rpc('sync_measurement', m);

      const row = await one(
        `select cs.id as session_id, cap.client_uuid as capture_uuid,
                la.client_uuid as annotation_uuid, mm.length_px
         from measurements mm
         join leaf_annotations la on la.id = mm.annotation_id
         join captures cap        on cap.id = la.capture_id
         join capture_sessions cs on cs.id = cap.session_id
         where mm.id = $1`, [measurement.rows[0].id]);

      assert.equal(row.session_id, s.id);
      assert.equal(row.capture_uuid, c.client_uuid);
      assert.equal(row.annotation_uuid, a.client_uuid);
      assert.equal(Number(row.length_px), 640);
    });
  });

  test('the whole round replayed end to end changes nothing and duplicates nothing', async () => {
    // The realistic failure is not one lost response but a device that comes
    // back onto the network and drains an outbox it never got acknowledgements
    // for. Counting rows before and after is the assertion; a single duplicated
    // measurement is a growth curve with a step in it that no one can explain.
    const s = sessionPayload();
    const c = capturePayload({ session_client_uuid: s.id });
    const a = annotationPayload({ capture_client_uuid: c.client_uuid });
    const m = measurementPayload({ annotation_client_uuid: a.client_uuid });

    await asUser(db, A.grower, async () => {
      const drain = async () => {
        await rpc('sync_session', s);
        await rpc('sync_capture', c);
        await rpc('sync_annotation', a);
        await rpc('sync_measurement', m);
      };
      await drain();
      const after = async () => (await one(
        `select (select count(*) from capture_sessions) as s,
                (select count(*) from captures) as c,
                (select count(*) from leaf_annotations) as a,
                (select count(*) from measurements) as m`));
      const first = JSON.stringify(await after());
      await drain();
      await drain();
      assert.equal(JSON.stringify(await after()), first);
    });
  });
});
