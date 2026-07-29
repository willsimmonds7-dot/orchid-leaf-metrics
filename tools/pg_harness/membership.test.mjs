/**
 * The path from "someone signs up" to "the app shows them their plants".
 *
 * This is the one part of the schema whose failure mode is silence. Every other
 * bug in this project announces itself — a wrong measurement is visibly wrong, a
 * failed sync leaves the queue full — but a signup that lands without a profile
 * produces an account that logs in perfectly and sees an empty greenhouse, and a
 * signup that lands with the WRONG profile produces an account that sees someone
 * else's. Neither looks like an error from the app.
 *
 * So the assertions here are deliberately about what a real client would
 * observe: the tests read through `authenticated` with a JWT claim, exactly as
 * PostgREST would, rather than counting rows as the superuser. Counting rows as
 * the superuser would pass against a database with row security switched off.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDatabase, asUser, attempt } from './db.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SEED = join(HERE, '..', '..', 'supabase', 'seed.sql');

const ADMIN = 'grower@example.test';
const OUTSIDER = 'nobody@example.test';

/**
 * The seed with its editable block overridden.
 *
 * Every value a test asserts on is set here rather than inherited from the
 * file, because the file is not a template — it holds the values this
 * deployment was actually seeded with, and they will be edited again. A test
 * that read the pot diameter out of the seed and then asserted on it would
 * pass no matter what the seed said, which is the same as not testing it.
 */
function seedSql(email = ADMIN, extra = {}) {
  let sql = readFileSync(SEED, 'utf8');
  const set = { v_admin_email: `'${email}'`, ...extra };
  for (const [k, v] of Object.entries(set)) {
    const re = new RegExp(`(${k}\\s+\\w+\\s+:=\\s+)[^;]+;`);
    assert.match(sql, re, `seed.sql no longer declares ${k}`);
    sql = sql.replace(re, `$1${v};`);
  }
  return sql;
}

/**
 * What GoTrue does on signup, reduced to the only part this schema sees.
 *
 * Nothing else about GoTrue is modelled and nothing else needs to be: the
 * trigger is `after insert on auth.users`, so the row appearing IS the signup as
 * far as anything in `public` is concerned.
 */
async function signUp(db, id, email) {
  await db.query(`insert into auth.users (id, email) values ($1, $2)`, [id, email]);
}

const UID_ADMIN = '00000000-0000-4000-8000-000000000001';
const UID_OTHER = '00000000-0000-4000-8000-000000000002';
const UID_SECOND = '00000000-0000-4000-8000-000000000003';

test('seed refuses to run with the placeholder email still in it', async () => {
  // Reconstructed rather than read from the file: seed.sql now carries this
  // deployment's real address, so the placeholder only exists in the guard.
  const { db } = await freshDatabase();
  await assert.rejects(
    () => db.exec(seedSql('you@example.com')),
    /Set v_admin_email/,
    'the placeholder guard is the only thing standing between a careless run and ' +
      'an organisation nobody can sign in to',
  );
});

test('an invited signup gets a profile and reads exactly its own greenhouse', async () => {
  const { db } = await freshDatabase();
  await db.exec(seedSql(ADMIN, { v_pot_diameter: '120' }));
  await signUp(db, UID_ADMIN, ADMIN);

  const prof = await db.query(`select organisation_id, role from profiles where id = $1`, [
    UID_ADMIN,
  ]);
  assert.equal(prof.rows.length, 1, 'the trigger did not create a profile');
  assert.equal(prof.rows[0].role, 'admin');

  // Everything below is read as the user, through RLS.
  await asUser(db, UID_ADMIN, async () => {
    const plants = await db.query(`select code from plants order by code`);
    assert.equal(plants.rows.length, 12);
    assert.equal(plants.rows[0].code, 'P-001');
    assert.equal(plants.rows[11].code, 'P-012');

    // The join the app actually issues when it pulls plants. A policy that
    // admits `plants` but not `batches` would leave every plant with no batch
    // and therefore no pot diameter, which presents as "no scale" rather than
    // as a permissions problem.
    const joined = await db.query(
      `select p.code, b.code as batch, b.pot_diameter_mm
         from plants p join batches b on b.id = p.batch_id order by p.code limit 1`,
    );
    assert.equal(joined.rows.length, 1);
    assert.equal(joined.rows[0].batch, 'B-001');
    assert.equal(Number(joined.rows[0].pot_diameter_mm), 120);

    const sites = await db.query(
      `select name, default_pot_diameter_mm, scale_method from sites`,
    );
    assert.equal(sites.rows.length, 1);
    assert.equal(sites.rows[0].scale_method, 'pot_rim');

    // The whole point of the pot diameter being set: millimetres are available.
    const scale = await db.query(
      `select scale_resolvable, pot_diameter_source from v_plant_scale limit 1`,
    );
    assert.equal(scale.rows[0].scale_resolvable, true);
    assert.equal(
      scale.rows[0].pot_diameter_source,
      'batch',
      'the batch value must win over the site default, or a pot-up would ' +
        'silently rescale the plants potted before it',
    );
  });
});

test('an uninvited signup gets no profile and sees nothing at all', async () => {
  const { db } = await freshDatabase();
  await db.exec(seedSql());
  await signUp(db, UID_ADMIN, ADMIN);
  await signUp(db, UID_OTHER, OUTSIDER);

  const prof = await db.query(`select 1 from profiles where id = $1`, [UID_OTHER]);
  assert.equal(
    prof.rows.length,
    0,
    'an uninvited account acquired a profile — public signups are on by ' +
      'default, so this is anyone who finds the hostname',
  );

  await asUser(db, UID_OTHER, async () => {
    for (const table of ['plants', 'sites', 'batches', 'benches', 'organisations']) {
      const r = await db.query(`select count(*)::int as n from ${table}`);
      assert.equal(r.rows[0].n, 0, `${table} leaked to an account with no profile`);
    }
  });
});

test('the signup transaction survives an uninvited address', async () => {
  // If the trigger raised instead of returning, GoTrue would report a 500 and
  // the account would not exist. The app's "not linked to an organisation"
  // screen would then be unreachable — the honest message replaced by a server
  // error.
  //
  // Not wrapped in `attempt()`: its savepoint needs a surrounding transaction,
  // and the point here is precisely that the bare insert — which is how GoTrue
  // issues it — does not raise.
  const { db } = await freshDatabase();
  await db.exec(seedSql());
  await assert.doesNotReject(() => signUp(db, UID_OTHER, OUTSIDER));
  const u = await db.query(`select 1 from auth.users where id = $1`, [UID_OTHER]);
  assert.equal(u.rows.length, 1);
});

test('an invitation is single use', async () => {
  const { db } = await freshDatabase();
  await db.exec(seedSql());
  await signUp(db, UID_ADMIN, ADMIN);

  const inv = await db.query(`select consumed_at, consumed_by from org_invitations`);
  assert.notEqual(inv.rows[0].consumed_at, null);
  assert.equal(inv.rows[0].consumed_by, UID_ADMIN);

  // A second account on the same address must not inherit the membership.
  await signUp(db, UID_SECOND, ADMIN);
  const prof = await db.query(`select 1 from profiles where id = $1`, [UID_SECOND]);
  assert.equal(prof.rows.length, 0, 'a spent invitation admitted a second account');
});

test('the invitation match is case insensitive', async () => {
  // GoTrue preserves whatever case was typed. An invitation that only matched
  // an exact-case address would fail for one person in ten and look like a
  // broken account rather than a broken comparison.
  const { db } = await freshDatabase();
  await db.exec(seedSql('Grower@Example.Test'));
  await signUp(db, UID_ADMIN, 'grower@example.test');
  const prof = await db.query(`select 1 from profiles where id = $1`, [UID_ADMIN]);
  assert.equal(prof.rows.length, 1);
});

test('a grower cannot invite anyone; an admin can', async () => {
  const { db } = await freshDatabase();
  await db.exec(seedSql());
  await signUp(db, UID_ADMIN, ADMIN);

  // Demote a second member to grower and check the table is closed to them.
  await signUp(db, UID_OTHER, OUTSIDER);
  const org = await db.query(`select organisation_id from profiles where id = $1`, [UID_ADMIN]);
  await db.query(
    `insert into profiles (id, organisation_id, role) values ($1, $2, 'grower')`,
    [UID_OTHER, org.rows[0].organisation_id],
  );

  await asUser(db, UID_OTHER, async () => {
    const seen = await db.query(`select count(*)::int as n from org_invitations`);
    assert.equal(seen.rows[0].n, 0, 'a grower can read who has been invited');

    const r = await attempt(db, () =>
      db.query(`insert into org_invitations (email, organisation_id, role) values ($1,$2,$3)`, [
        'self@example.test',
        org.rows[0].organisation_id,
        'admin',
      ]),
    );
    assert.equal(r.ok, false, 'a grower invited themselves an accomplice');
  });

  await asUser(db, UID_ADMIN, async () => {
    const r = await attempt(db, () =>
      db.query(`insert into org_invitations (email, organisation_id, role) values ($1,$2,$3)`, [
        'anna@example.test',
        org.rows[0].organisation_id,
        'grower',
      ]),
    );
    assert.equal(r.ok, true, r.message);
  });
});

test('an admin cannot invite into another organisation', async () => {
  const { db } = await freshDatabase();
  await db.exec(seedSql());
  await signUp(db, UID_ADMIN, ADMIN);
  const other = await db.query(
    `insert into organisations (name) values ('Someone Else') returning id`,
  );

  await asUser(db, UID_ADMIN, async () => {
    const r = await attempt(db, () =>
      db.query(`insert into org_invitations (email, organisation_id, role) values ($1,$2,$3)`, [
        'mole@example.test',
        other.rows[0].id,
        'admin',
      ]),
    );
    assert.equal(r.ok, false, 'an admin wrote an invitation into a tenant they are not in');
  });
});

test('the seed is idempotent', async () => {
  const { db } = await freshDatabase();
  await db.exec(seedSql());
  await db.exec(seedSql());
  await db.exec(seedSql());

  for (const [table, n] of [
    ['organisations', 1],
    ['sites', 1],
    ['benches', 1],
    ['batches', 1],
    ['plants', 12],
    ['org_invitations', 1],
  ]) {
    const r = await db.query(`select count(*)::int as n from ${table}`);
    assert.equal(r.rows[0].n, n, `re-running the seed duplicated ${table}`);
  }
});

test('re-running the seed does not re-point a spent invitation', async () => {
  const { db } = await freshDatabase();
  await db.exec(seedSql());
  await signUp(db, UID_ADMIN, ADMIN);

  // Same address, a different organisation name — as would happen if someone
  // edited the seed and ran it again months later.
  await db.exec(seedSql(ADMIN, { v_org_name: `'Second Nursery'` }));

  const inv = await db.query(`select organisation_id, consumed_by from org_invitations`);
  const prof = await db.query(`select organisation_id from profiles where id = $1`, [UID_ADMIN]);
  assert.equal(
    inv.rows[0].organisation_id,
    prof.rows[0].organisation_id,
    'the audit record now explains an account it did not admit',
  );
});

test('a NULL pot diameter refuses millimetres rather than inventing them', async () => {
  // This is the state this deployment is actually seeded in, until a rim is
  // measured with calipers.
  const { db } = await freshDatabase();
  await db.exec(seedSql(ADMIN, { v_pot_diameter: 'NULL' }));
  await signUp(db, UID_ADMIN, ADMIN);

  await asUser(db, UID_ADMIN, async () => {
    const r = await db.query(
      `select pot_diameter_mm, pot_diameter_source, scale_resolvable from v_plant_scale limit 1`,
    );
    assert.equal(r.rows[0].pot_diameter_mm, null);
    assert.equal(r.rows[0].pot_diameter_source, null);
    assert.equal(
      r.rows[0].scale_resolvable,
      false,
      'an unmeasured pot produced a resolvable scale, which is how a plausible ' +
        'wrong number reaches a growth curve',
    );
  });
});
