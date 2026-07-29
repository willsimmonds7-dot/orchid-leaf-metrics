-- Bootstrap for a fresh Supabase project.
--
-- EDIT THE FIVE VALUES IN THE `declare` BLOCK BELOW BEFORE RUNNING THIS.
--
-- Run it once, after `supabase db push` has applied every migration. It is
-- idempotent: each row is looked up by its natural key first, so running it
-- twice changes nothing and running it after you have started renaming things
-- in the dashboard will not resurrect what you renamed.
--
-- What it does NOT do is create your login. It writes an invitation, and you
-- then sign up through the app or the Supabase dashboard with that same
-- address; the `on_auth_user_created` trigger consumes the invitation and
-- writes the profile. Doing it in that order means the very first account is
-- created the same way every later one will be, so if the invitation mechanism
-- is broken you find out immediately rather than the first time you add a
-- second grower.
--
-- Every local variable is prefixed `v_`. Without the prefix `where site_id =
-- site_id` reads the plpgsql variable on both sides or raises an ambiguity
-- error depending on `plpgsql.variable_conflict`, and the first of those is a
-- seed that silently matches every row.
--
-- POT DIAMETER IS NOT A COSMETIC DEFAULT. It is the constant that converts
-- pixels to millimetres, so a value that is 10% wrong produces a growth curve
-- that looks entirely normal and is 10% wrong. Measure the outer rim of a real
-- pot with calipers rather than taking the number from a supplier catalogue —
-- moulded pots run under their nominal size. If you do not know it yet, set it
-- to NULL: `v_plant_scale` will report `scale_resolvable = false` and the app
-- will refuse to show millimetres, which is the correct behaviour and is
-- recoverable. A wrong number is not.

do $$
declare
  -- ----------------------------------------------------------------- EDIT ME
  v_admin_email  text    := 'william@adinnovations.nl';
  v_org_name     text    := 'My Nursery';
  v_site_name    text    := 'Greenhouse 1';
  -- NULL until a real rim is measured with calipers. This is not a TODO that
  -- can be left: nothing displays millimetres while it is NULL, which is the
  -- intended state, but it also means no growth series exists yet. See the
  -- backfill note in 20260728000004_scale_settings.sql for how to fix captures
  -- taken before it is set.
  v_pot_diameter numeric := NULL;                -- outer rim, mm
  v_plant_count  int     := 12;                  -- plants to create on the first bench
  -- --------------------------------------------------------------- END EDIT

  v_org_id    uuid;
  v_site_id   uuid;
  v_bench_id  uuid;
  v_batch_id  uuid;
  v_i         int;
begin
  if v_admin_email = 'you@example.com' then
    raise exception 'Set v_admin_email in supabase/seed.sql before running it.';
  end if;

  select id into v_org_id from organisations where name = v_org_name;
  if v_org_id is null then
    insert into organisations (name) values (v_org_name) returning id into v_org_id;
  end if;

  -- scale_method is set on the site because it is a property of how the site
  -- photographs plants, not of any one batch. 'pot_rim' is the method the
  -- capture pipeline was calibrated against; change it here rather than in the
  -- app if you move to a printed fiducial, and set fiducial_size_mm at the same
  -- time or the sites_fiducial_needs_size constraint will refuse the row.
  select id into v_site_id
    from sites where organisation_id = v_org_id and name = v_site_name;
  if v_site_id is null then
    insert into sites (organisation_id, name, default_pot_diameter_mm, scale_method)
    values (v_org_id, v_site_name, v_pot_diameter, 'pot_rim')
    returning id into v_site_id;
  end if;

  select id into v_bench_id
    from benches where site_id = v_site_id and name = 'Bench 1';
  if v_bench_id is null then
    -- pot_pitch_mm is left NULL rather than guessed. It is the independent
    -- cross-check on a rim-derived scale, so a made-up pitch would turn a real
    -- verification into a comparison of two numbers that came from the same
    -- assumption.
    insert into benches (site_id, name) values (v_site_id, 'Bench 1')
    returning id into v_bench_id;
  end if;

  -- The batch carries its own pot diameter, which takes precedence over the
  -- site default. Setting both to the same value now is deliberate: when you
  -- pot up, the new batch gets a new diameter and every measurement either side
  -- of the change stays correct without anyone editing the site.
  select id into v_batch_id
    from batches where site_id = v_site_id and code = 'B-001';
  if v_batch_id is null then
    insert into batches (site_id, code, cultivar, pot_diameter_mm)
    values (v_site_id, 'B-001', null, v_pot_diameter)
    returning id into v_batch_id;
  end if;

  -- Codes match the yellow labels, and are unique within the batch because a
  -- duplicate code silently merges two plants into one growth series.
  for v_i in 1..v_plant_count loop
    insert into plants (batch_id, bench_id, code)
    values (v_batch_id, v_bench_id, 'P-' || lpad(v_i::text, 3, '0'))
    on conflict (batch_id, code) do nothing;
  end loop;

  -- 'admin' so this account can invite the growers. Later invitations should be
  -- 'grower' unless the person needs to review measurements.
  --
  -- The WHERE on the DO UPDATE stops a re-run from re-pointing an invitation
  -- that has already been accepted: once someone has signed up, their access
  -- comes from their profile, and rewriting the spent invitation underneath
  -- them would leave the audit record disagreeing with the account it explains.
  insert into org_invitations (email, organisation_id, role)
  values (lower(v_admin_email), v_org_id, 'admin')
  on conflict (email) do update
    set organisation_id = excluded.organisation_id,
        role            = excluded.role
    where org_invitations.consumed_at is null;

  raise notice 'Seeded org % (site %, bench %, batch %, % plants). Now sign up as %.',
    v_org_id, v_site_id, v_bench_id, v_batch_id, v_plant_count, lower(v_admin_email);
end $$;

-- The captures bucket is created by 20260728000002_rls.sql, so nothing here
-- touches storage. If that migration did not run, uploads fail at the first
-- sync with a bucket-not-found error rather than at capture time.
