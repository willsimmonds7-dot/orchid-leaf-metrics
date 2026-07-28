#!/usr/bin/env python3
"""
Mutation test for the row-security and sync-RPC suites.

`tools/pg_harness` runs 115 tests against a real Postgres and they all pass.
That fact, on its own, is worth nothing: a policy suite is the easiest kind of
suite to write vacuously, because the natural assertion — "B's row did not come
back" — is also what you get from a query that returns nothing at all, from a
role that cannot read the table, from a typo in a table name, and from a
database with row security switched off entirely.

The sync RPCs fail vacuously in a different and quieter way. Their assertions
are about what a row looks like after a payload is REPLAYED, and a replay that
changes nothing looks identical to a replay that was never applied — so a test
can pass against an upsert that silently did the wrong thing, or against one
that was never reached. It is also where this suite earned its keep: the first
execution of sync_rpc.test.mjs found two live stale-retry bugs that had been
read past repeatedly, one of them under a comment claiming it was fixed.

So the suite is checked the way the data layer is: by breaking the migrations in
specific ways and requiring it to notice. Every mutation below is a policy
somebody could plausibly write. Several are the exact form the policy took in an
earlier draft of this project — `using (true)` on model_versions, a captures
policy that constrained only session_id, a review guard that fired on UPDATE
alone — which is why the comments in 20260728000002_rls.sql argue about them at
length. Those arguments are claims, and this script is what makes them evidence.

A mutation reported as MISSED means the corresponding test is decoration. It
must be strengthened before the policy it covers is trusted.

    python3 tools/mutate_rls.py [first] [last]

Runs against a throwaway copy of supabase/migrations, so the working tree is
never modified. Needs node with @electric-sql/pglite available to the harness;
point MUT_PG_NODE_MODULES at a node_modules containing it if
tools/pg_harness/node_modules is absent.
"""
import shutil, subprocess, sys, os, tempfile, functools

print = functools.partial(print, flush=True)  # noqa: A001

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HARNESS = os.path.join(ROOT, "tools", "pg_harness")
MIGRATIONS = os.path.join(ROOT, "supabase", "migrations")
WORK = os.environ.get("MUT_WORK_PG", os.path.join(tempfile.gettempdir(), "mutate_rls"))

INIT = "20260728000001_init.sql"
RLS = "20260728000002_rls.sql"
SCALE = "20260728000004_scale_settings.sql"
MODEL = "20260728000005_model_scope.sql"
SYNC = "20260728000006_sync_replay.sql"


# Each entry: (name, why-it-matters, migration file, [(anchor, replacement), ...])
#
# The anchor must appear exactly once in the file; the runner refuses to guess.
# That constraint is deliberate — a mutation that silently matched two places
# would be testing something other than what its name says.
MUTATIONS = [

    # ------------------------------------------------- row security itself off
    #
    # The first four are the vacuity checks. If the suite cannot tell that RLS
    # has been switched off for a table, nothing else it reports about that
    # table means anything, and the remaining mutations would be measuring the
    # behaviour of a suite that is not actually running against policies.

    ("RLS disabled on captures",
     "The suite cannot tell whether captures are protected at all.",
     RLS, [("alter table captures         enable row level security;",
            "-- mutated: captures unprotected")]),

    ("RLS disabled on measurements",
     "Every measurement in the database is readable by every tenant and nothing notices.",
     RLS, [("alter table measurements     enable row level security;",
            "-- mutated: measurements unprotected")]),

    ("RLS disabled on leaf_annotations",
     "Training labels — the asset this whole system exists to build — are unprotected.",
     RLS, [("alter table leaf_annotations enable row level security;",
            "-- mutated: annotations unprotected")]),

    ("RLS disabled on organisations",
     "The tenant list itself is readable by anyone.",
     RLS, [("alter table organisations    enable row level security;",
            "-- mutated: organisations unprotected")]),

    # ------------------------------------------------------- policies widened
    #
    # The shape of an over-permissive policy that still looks like a policy.

    ("org_read admits every organisation",
     "A caller can enumerate every tenant on the platform by name.",
     RLS, [("create policy org_read on organisations\n  for select using (id = auth_org_id());",
            "create policy org_read on organisations\n  for select using (true);")]),

    ("profile_self admits every profile",
     "Staff names and roles of every other grower leak.",
     RLS, [("for select using (organisation_id = auth_org_id());",
            "for select using (true);")]),

    ("sites_rw drops its USING clause",
     "Every site on the platform is listable, and writable by id.",
     RLS, [("create policy sites_rw on sites\n  for all using (organisation_id = auth_org_id())",
            "create policy sites_rw on sites\n  for all using (true)")]),

    ("plants_rw drops its WITH CHECK",
     "A plant can be created inside another tenant's batch.",
     RLS, [("""  with check (batch_id in (
      select b.id from batches b
      join sites s on s.id = b.site_id
      where s.organisation_id = auth_org_id()));""",
            "  with check (true);")]),

    ("sessions_rw drops its WITH CHECK",
     "A capture session can be opened inside another organisation.",
     RLS, [("create policy sessions_rw on capture_sessions\n"
            "  for all using (organisation_id = auth_org_id())\n"
            "  with check (organisation_id = auth_org_id());",
            "create policy sessions_rw on capture_sessions\n"
            "  for all using (organisation_id = auth_org_id())\n"
            "  with check (true);")]),

    ("benches_rw drops its USING clause",
     "Bench layout across every site on the platform is readable.",
     RLS, [("create policy benches_rw on benches\n"
            "  for all using (site_id in (select id from sites where organisation_id = auth_org_id()))",
            "create policy benches_rw on benches\n  for all using (true)")]),

    ("batches_rw drops its USING clause",
     "Cultivar and potting date of every batch on the platform is readable — commercially, the most sensitive thing here.",
     RLS, [("create policy batches_rw on batches\n"
            "  for all using (site_id in (select id from sites where organisation_id = auth_org_id()))",
            "create policy batches_rw on batches\n  for all using (true)")]),

    ("annotations_rw drops its USING clause",
     "Another tenant's labels are readable and editable.",
     RLS, [("""create policy annotations_rw on leaf_annotations
  for all using (capture_id in (
      select c.id from captures c
      join capture_sessions cs on cs.id = c.session_id
      where cs.organisation_id = auth_org_id()))""",
            "create policy annotations_rw on leaf_annotations\n  for all using (true)")]),

    # --------------------------------------------- the second foreign key drops
    #
    # The two mutations the long comments in the migration are actually about.
    # Neither leaks data; both corrupt the other tenant's data in a way that
    # leaves no trace of where it came from, which is why they are worse.

    ("captures_rw constrains session_id only",
     "A capture can be attached to another organisation's plant. The row is unreadable by them, so it is not a leak — it silently corrupts their growth series with a plant that was never photographed.",
     RLS, [("""    session_id in (
      select id from capture_sessions where organisation_id = auth_org_id())
    and plant_id in (
      select p.id from plants p
      join batches b on b.id = p.batch_id
      join sites s on s.id = b.site_id
      where s.organisation_id = auth_org_id()));""",
            """    session_id in (
      select id from capture_sessions where organisation_id = auth_org_id()));""")]),

    ("measurements_rw constrains plant_id only",
     "A measurement can be hung off another organisation's annotation, permanently attaching a number to a label its owner cannot see.",
     RLS, [("""    plant_id in (
      select p.id from plants p
      join batches b on b.id = p.batch_id
      join sites s on s.id = b.site_id
      where s.organisation_id = auth_org_id())
    and annotation_id in (
      select la.id from leaf_annotations la
      join captures c on c.id = la.capture_id
      join capture_sessions cs on cs.id = c.session_id
      where cs.organisation_id = auth_org_id()));""",
            """    plant_id in (
      select p.id from plants p
      join batches b on b.id = p.batch_id
      join sites s on s.id = b.site_id
      where s.organisation_id = auth_org_id()));""")]),

    # ---------------------------------------------------------- model_versions

    ("models_read reverts to using (true)",
     "Every tenant's model metrics and training notes are readable by every other tenant. This is what the policy said before it was fixed.",
     RLS, [("for select using (organisation_id is null or organisation_id = auth_org_id());",
            "for select using (true);")]),

    ("models_read stops admitting the shared baseline",
     "Over-tightening is a failure too: the shared model belongs to no tenant and must stay visible to all of them.",
     RLS, [("for select using (organisation_id is null or organisation_id = auth_org_id());",
            "for select using (organisation_id = auth_org_id());")]),

    ("model uniqueness reverts to global name+version",
     "Two tenants cannot both call their model heart-seg 1.0; the second is refused by a constraint naming a row RLS hides from them.",
     MODEL, [("unique nulls not distinct (organisation_id, name, version);",
              "unique (name, version);")]),

    ("model uniqueness treats nulls as distinct",
     "Shared models — the only rows every tenant can see — become the only rows in the table with no uniqueness at all.",
     MODEL, [("unique nulls not distinct (organisation_id, name, version);",
              "unique (organisation_id, name, version);")]),

    # ------------------------------------------------------- the review guard

    ("review guard fires on UPDATE only",
     "sync_annotation() takes review_status from the device payload, so a grower's phone can create a row that is already 'approved' with no reviewer, and it flows straight into the training set.",
     RLS, [("  before insert or update on leaf_annotations",
            "  before update on leaf_annotations")]),

    ("review guard skips the INSERT branch",
     "Same hole as above, reached a different way — the trigger exists and fires, and does nothing on the path that matters.",
     RLS, [("""  if TG_OP = 'INSERT' then
    if new.review_status is distinct from 'unreviewed' and not v_reviewer then
      new.review_status := 'unreviewed';""",
            """  if TG_OP = 'INSERT' then
    if false then
      new.review_status := 'unreviewed';""")]),

    ("review guard lets a grower change review_status",
     "A grower approves their own labels. Nothing downstream checks again; 'approved' is exactly what the export filters on.",
     RLS, [("""  if new.review_status is distinct from old.review_status and not v_reviewer then
    raise exception 'only an agronomist or admin may change review_status'
      using errcode = 'insufficient_privilege';
  end if;""",
            "  -- mutated: no role check on review_status")]),

    ("review guard trusts reviewed_by from the payload",
     "A reviewer can attribute their sign-off to a colleague, which is the one field the audit trail rests on.",
     RLS, [("""  if new.review_status is distinct from old.review_status then
    new.reviewed_by := auth.uid();""",
            """  if new.review_status is distinct from old.review_status then
    new.reviewed_by := coalesce(new.reviewed_by, auth.uid());""")]),

    ("review guard trusts reviewed_by on INSERT",
     "Same spoof on the insert path, which is the one the device actually uses.",
     RLS, [("""    if new.review_status is distinct from 'unreviewed' then
      new.reviewed_by := auth.uid();""",
            """    if new.review_status is distinct from 'unreviewed' then
      new.reviewed_by := coalesce(new.reviewed_by, auth.uid());""")]),

    ("review guard treats everyone as a reviewer",
     "The role check is the whole mechanism; without it the trigger is an expensive way to stamp a timestamp.",
     RLS, [("v_reviewer boolean := v_role in ('agronomist','admin');",
            "v_reviewer boolean := true;")]),

    ("review guard blocks growers from every annotation update",
     "Over-tightening: the ordinary polygon re-sync is the most common write the app makes, and this is precisely what a RESTRICTIVE policy would have done instead.",
     RLS, [("  if new.review_status is distinct from old.review_status and not v_reviewer then",
            "  if not v_reviewer then")]),

    # ------------------------------------------------------------------ views

    ("v_plant_growth loses security_invoker",
     "The view runs as its owner, who bypasses RLS, and PostgREST exposes it — every tenant's growth series readable by every other tenant, around policies that are individually correct.",
     INIT, [("create view v_plant_growth with (security_invoker = true) as",
             "create view v_plant_growth as")]),

    ("v_plant_scale loses security_invoker",
     "Same bypass on the scale view: site configuration and batch pot diameters of every tenant.",
     SCALE, [("create view v_plant_scale with (security_invoker = true) as",
              "create view v_plant_scale as")]),

    ("v_plant_scale prefers the site default over the batch",
     "Not a tenancy bug — a scale bug. Every millimetre figure comes out multiplied by a constant, and the growth curve still looks entirely normal.",
     SCALE, [("  coalesce(b.pot_diameter_mm, s.default_pot_diameter_mm) as pot_diameter_mm,",
              "  coalesce(s.default_pot_diameter_mm, b.pot_diameter_mm) as pot_diameter_mm,")]),

    ("v_plant_scale mislabels the source of the diameter",
     "pot_diameter_source exists so that a wrong millimetre figure can be traced to the number that produced it. A source that lies is worse than no source.",
     SCALE, [("""    when b.pot_diameter_mm is not null          then 'batch'
    when s.default_pot_diameter_mm is not null  then 'site'""",
              """    when s.default_pot_diameter_mm is not null  then 'site'
    when b.pot_diameter_mm is not null          then 'batch'""")]),

    ("v_plant_growth divides by the wrong interval",
     "mm_per_day is the number a grower acts on. Wrong by a factor is indistinguishable from a good or bad crop.",
     INIT, [("""    else (m.length_mm - lag(m.length_mm) over w)
         / (extract(epoch from (m.measured_at - lag(m.measured_at) over w)) / 86400.0)""",
             """    else (m.length_mm - lag(m.length_mm) over w)
         / (extract(epoch from (m.measured_at - lag(m.measured_at) over w)) / 3600.0)""")]),

    # ---------------------------------------------------------------- storage

    ("storage read policy matches anywhere in the path",
     "An object named '<their-org>/x/<our-org>/f.jpg' becomes readable by the wrong tenant. The captures themselves are the images a competitor would most want.",
     RLS, [("""create policy "captures read own org"
  on storage.objects for select
  using (bucket_id = 'captures'
         and (storage.foldername(name))[1] = auth_org_id()::text);""",
            """create policy "captures read own org"
  on storage.objects for select
  using (bucket_id = 'captures'
         and position(auth_org_id()::text in name) > 0);""")]),

    ("storage insert policy matches anywhere in the path",
     "Objects can be written into another tenant's folder by burying our own id further down the path.",
     RLS, [("""create policy "captures insert own org"
  on storage.objects for insert
  with check (bucket_id = 'captures'
              and (storage.foldername(name))[1] = auth_org_id()::text);""",
            """create policy "captures insert own org"
  on storage.objects for insert
  with check (bucket_id = 'captures'
              and position(auth_org_id()::text in name) > 0);""")]),

    # The anchor carries the policy header because the WITH CHECK body below it
    # is character-for-character identical to the update policy's. Anchoring on
    # the body alone matched both, and a mutation that lands in two policies at
    # once is not the mutation its name describes.
    ("storage insert policy admits an unprefixed object",
     "An object at the bucket root belongs to no organisation. Coalescing the null makes it belong to whoever asks.",
     RLS, [("""create policy "captures insert own org"
  on storage.objects for insert
  with check (bucket_id = 'captures'
              and (storage.foldername(name))[1] = auth_org_id()::text);""",
            """create policy "captures insert own org"
  on storage.objects for insert
  with check (bucket_id = 'captures'
              and coalesce((storage.foldername(name))[1], auth_org_id()::text)
                  = auth_org_id()::text);""")]),

    # There is deliberately NO mutation of the update policy's WITH CHECK here,
    # and the reason is worth stating because its absence looks like an omission.
    #
    # Two versions were tried and both are equivalent mutants — they change no
    # observable behaviour, so no test can catch them and writing one would mean
    # writing a test that asserts something untrue. Dropping the WITH CHECK is
    # equivalent because Postgres reuses the USING expression when none is given.
    # Weakening it to `bucket_id = 'captures'` is equivalent for a subtler
    # reason: an UPDATE reads the row it modifies, so SELECT policies apply, and
    # Postgres applies them to the post-update row as well — `captures read own
    # org` refuses the move to another organisation's folder by itself. Both were
    # run and observed to leave the suite green before being removed.
    #
    # What the update policy uniquely controls is whether UPDATE happens at all,
    # which is the mutation below. The bucket mutations after it cover the ground
    # a WITH CHECK mutation was reaching for.

    ("storage read policy ignores the bucket",
     "The captures policies start authorising every other bucket in the project. Any bucket added later with org-prefixed keys silently inherits a policy nobody wrote for it.",
     RLS, [("""create policy "captures read own org"
  on storage.objects for select
  using (bucket_id = 'captures'
         and (storage.foldername(name))[1] = auth_org_id()::text);""",
            """create policy "captures read own org"
  on storage.objects for select
  using ((storage.foldername(name))[1] = auth_org_id()::text);""")]),

    ("storage insert policy ignores the bucket",
     "A client can write into any bucket in the project as long as it prefixes the key with its own organisation id.",
     RLS, [("""create policy "captures insert own org"
  on storage.objects for insert
  with check (bucket_id = 'captures'
              and (storage.foldername(name))[1] = auth_org_id()::text);""",
            """create policy "captures insert own org"
  on storage.objects for insert
  with check ((storage.foldername(name))[1] = auth_org_id()::text);""")]),

    ("storage update policy removed entirely",
     "Over-tightening: without UPDATE the client's upsert-on-retry fails with a permission error after a lost response, and the key is derived from client_uuid so the overwrite would have been byte-for-byte identical.",
     RLS, [("""create policy "captures update own org"
  on storage.objects for update
  using (bucket_id = 'captures'
         and (storage.foldername(name))[1] = auth_org_id()::text)
  with check (bucket_id = 'captures'
              and (storage.foldername(name))[1] = auth_org_id()::text);""",
            "-- mutated: no update policy")]),

    # ------------------------------------------------------------- the helpers
    #
    # auth_org_id is upstream of nearly every policy above. A wrong answer here
    # is not one leak, it is all of them, and it would be invisible in a review
    # of the policies themselves.

    ("auth_org_id ignores the caller",
     "Every policy is written in terms of this function. If it returns an arbitrary organisation, all of them authorise the wrong tenant while reading perfectly.",
     RLS, [("  select organisation_id from profiles where id = auth.uid()",
            "  select organisation_id from profiles order by organisation_id limit 1")]),

    ("auth_role ignores the caller",
     "Whoever sorts first decides everyone's permissions — and 'admin' sorts before 'grower'.",
     RLS, [("  select role from profiles where id = auth.uid()",
            "  select role from profiles order by role limit 1")]),

    ("auth_org_id loses SECURITY DEFINER",
     "The function reads `profiles`, which is itself under RLS. Without definer rights the lookup is filtered by the very policy that calls it.",
     RLS, [("""returns uuid
language sql
stable
security definer
set search_path = public""",
            """returns uuid
language sql
stable
set search_path = public""")]),

    # ------------------------------------------------------- the sync entry points
    #
    # Every mutation below targets 20260728000006 rather than 20260728000003,
    # and that is not arbitrary: `create or replace function` means the LAST
    # definition wins, so a mutation applied to 000003 is overwritten by 000006
    # before the harness ever calls the function and would be reported as CAUGHT
    # or MISSED on the basis of code that never ran. If these functions are ever
    # consolidated back into one migration, this constant moves with them.
    #
    # The shape most of these take — `coalesce(p->>'k', t.k)` reverted to
    # `excluded.k` — is the bug the suite found on its first execution, in two
    # places at once. It is worth being precise about why it is so easy to write.
    # `excluded` is the row the INSERT would have written, which means the
    # insert-time defaults have already been folded into it. Coalescing against
    # it therefore asks "did the server have a default for this column", not
    # "did the device send this key", and for any defaulted column the answer to
    # the first question is always yes. The clause reads as a guard and is one
    # only for the columns that happen not to be defaulted — which is precisely
    # the sort of distinction that survives review and dies on a bad network.

    ("sync_capture takes scale_method from excluded",
     "The bug the suite found. A capture syncs before the rim is tapped, the scale syncs, the first response is lost, and the replayed original writes 'none' over 'pot_rim' — while px_per_mm survives, because it has no insert default. The row keeps a millimetre scale and denies having measured one.",
     SYNC, [("    scale_method     = coalesce(p->>'scale_method', captures.scale_method),",
             "    scale_method     = excluded.scale_method,")]),

    ("sync_capture takes px_per_mm and the confidence from excluded",
     "The same replay erases the scale itself, which at least fails loudly: every measurement on the capture becomes unscalable rather than quietly mis-attributed.",
     SYNC, [("""    px_per_mm        = coalesce((p->>'px_per_mm')::numeric, captures.px_per_mm),""",
             """    px_per_mm        = excluded.px_per_mm,"""),
            ("""    scale_confidence = coalesce((p->>'scale_confidence')::numeric, captures.scale_confidence),""",
             """    scale_confidence = excluded.scale_confidence,""")]),

    ("sync_capture takes storage_path from excluded",
     "A replay of the payload sent at the shutter unlinks an image that has since uploaded. The bytes are still in the bucket; nothing points at them, and the capture looks like one that never uploaded.",
     SYNC, [("    storage_path     = coalesce(nullif(p->>'storage_path',''), captures.storage_path),",
             "    storage_path     = excluded.storage_path,")]),

    ("sync_capture takes upload_state from excluded",
     "Silence from the device is read as 'pending' and a stored image is re-uploaded. The mildest of these — wasted bandwidth, no data loss — and therefore the one most likely to sit unnoticed.",
     SYNC, [("    upload_state     = coalesce(p->>'upload_state', captures.upload_state)",
             "    upload_state     = excluded.upload_state")]),

    ("sync_capture stops honouring an upload_state the device did send",
     "Over-correction in the other direction: coalescing the WRONG way round means 'stored' can never go back to 'failed', so a capture whose image was lost is never retried and the dataset is short an image nobody is looking for.",
     SYNC, [("    upload_state     = coalesce(p->>'upload_state', captures.upload_state)",
             "    upload_state     = coalesce(captures.upload_state, p->>'upload_state')")]),

    ("sync_session takes ended_at from excluded",
     "This was live, unguarded, with no insert default in front of it. A device closes a round and replays the payload it sent while the round was open; the round re-opens, and 'sessions in progress' becomes a number that only grows.",
     SYNC, [("    ended_at = coalesce(nullif(p->>'ended_at','')::timestamptz, capture_sessions.ended_at),",
             "    ended_at = excluded.ended_at,")]),

    ("sync_session takes bench_id from excluded",
     "A replay detaches the session from the bench it was recorded on, and bench is how a growth series is grouped for anything environmental.",
     SYNC, [("    bench_id = coalesce(nullif(p->>'bench_id','')::uuid, capture_sessions.bench_id)",
             "    bench_id = excluded.bench_id")]),

    ("sync_annotation takes the defaulted columns from excluded",
     "A re-classified leaf reverts to 'heart', a corrected outline reverts to 'grower_tap', and a corrected annotation reverts to never-corrected — the last of which is the field that decides whether an annotation counts as evidence the model needed help.",
     SYNC, [("""    leaf_class    = coalesce(p->>'leaf_class', leaf_annotations.leaf_class),
    source        = coalesce(p->>'source', leaf_annotations.source),
    was_corrected = coalesce((p->>'was_corrected')::boolean, leaf_annotations.was_corrected),""",
             """    leaf_class    = excluded.leaf_class,
    source        = excluded.source,
    was_corrected = excluded.was_corrected,""")]),

    ("sync_annotation drops the taps from the conflict clause",
     "tap_x/tap_y are read on insert, so a static check that asks only 'does the RPC read this key' is satisfied. A re-tap is silently discarded, and tap-versus-polygon distance is the entire measure of whether assisted segmentation is helping.",
     SYNC, [("""    was_corrected = coalesce((p->>'was_corrected')::boolean, leaf_annotations.was_corrected),
    -- tap_x/tap_y belong here too. They are read from the payload on insert, so
    -- a static check that only asks "does the RPC read this key" is satisfied —
    -- but if the grower re-taps and re-syncs, the corrected tap would be
    -- silently discarded, and tap-versus-polygon distance is the whole measure
    -- of whether assisted segmentation is helping.
    tap_x         = coalesce((p->>'tap_x')::numeric, leaf_annotations.tap_x),
    tap_y         = coalesce((p->>'tap_y')::numeric, leaf_annotations.tap_y)""",
             "    was_corrected = coalesce((p->>'was_corrected')::boolean, leaf_annotations.was_corrected)")]),

    ("sync_annotation lets a replay carry review_status",
     "A device re-sending its original 'unreviewed' payload revokes an agronomist's sign-off. The review guard is the backstop that makes this go red, which is the point: the RPC and the trigger are meant to close this from both sides.",
     SYNC, [("    tap_y         = coalesce((p->>'tap_y')::numeric, leaf_annotations.tap_y)",
             "    tap_y         = coalesce((p->>'tap_y')::numeric, leaf_annotations.tap_y),\n"
             "    review_status = excluded.review_status")]),

    ("sync_annotation drops the polygon check",
     "An absent polygon then fails on the NOT NULL constraint instead, naming a column the device never sent — and the payload is in the outbox, so it retries forever with an error nobody can act on.",
     SYNC, [("""  if p->'polygon' is null or jsonb_typeof(p->'polygon') <> 'array' then
    raise exception 'annotation % has no polygon array', p->>'client_uuid'
      using errcode = 'not_null_violation';
  end if;""",
             "  -- mutated: no polygon check")]),

    ("sync_annotation trusts the payload for the author",
     "created_by is who the training label is attributed to. Read from the payload, a device names anyone it likes and the provenance of every annotation becomes an assertion by the client.",
     SYNC, [("    auth.uid(),\n    (p->>'created_at')::timestamptz)",
             "    coalesce((p->>'created_by')::uuid, auth.uid()),\n    (p->>'created_at')::timestamptz)")]),

    ("sync_measurement takes method and the ground-truth flag from excluded",
     "A replay downgrades a caliper reading to a tap-assisted estimate. The row does not disappear — it silently leaves the evaluation set and is then scored as a prediction against itself, which reads as perfect agreement.",
     SYNC, [("""    method    = coalesce(p->>'method', measurements.method),""",
             """    method    = excluded.method,"""),
            ("""    is_ground_truth = coalesce((p->>'is_ground_truth')::boolean, measurements.is_ground_truth)""",
             """    is_ground_truth = excluded.is_ground_truth""")]),

    ("sync_measurement drops the ground-truth flag from the conflict clause",
     "The opposite failure: a grower who measures with calipers AFTER the tap measurement synced can never record it, so the evaluation set is empty rather than wrong.",
     SYNC, [("""    method    = coalesce(p->>'method', measurements.method),
    -- Also load-bearing on re-sync: a grower marking a measurement as caliper
    -- ground truth AFTER it first synced is precisely the row the model
    -- evaluation depends on, and leaving it out of this list drops the flag.
    -- Coalesced rather than taken from excluded, because 'method' and
    -- 'is_ground_truth' are both defaulted on insert and a replay missing them
    -- would otherwise downgrade a caliper reading to a tap-assisted estimate —
    -- silently promoting a row out of the evaluation set.
    is_ground_truth = coalesce((p->>'is_ground_truth')::boolean, measurements.is_ground_truth)""",
             "    method    = coalesce(p->>'method', measurements.method)")]),

    ("sync_capture drops the explicit plant check",
     "captures_rw constrains session_id, and foreign key checks bypass RLS, so the capture lands against another tenant's plant. Not a leak — the row stays invisible to them — but their growth series gains a plant that was never photographed, with nothing recording where it came from.",
     SYNC, [("""  select p2.id into v_plant from plants p2 where p2.id = (p->>'plant_id')::uuid;
  if v_plant is null then
    raise exception 'unknown or inaccessible plant %', p->>'plant_id'
      using errcode = 'foreign_key_violation';
  end if;""",
             "  -- mutated: no plant check")]),

    ("sync_capture lets the foreign key report a missing session",
     "Over-tightening in reverse: the row is still refused, but by a constraint naming an internal column instead of by a message the device can act on. It also stops another organisation's session being indistinguishable from a missing one, which is what keeps the RPC from confirming that a session id exists.",
     SYNC, [("""  if v_session is null then
    raise exception 'unknown session %', p->>'session_client_uuid'
      using errcode = 'foreign_key_violation';
  end if;""",
             "  -- mutated: let the foreign key complain")]),

    ("sync_session is marked SECURITY DEFINER",
     "The single worst change available in this file. The RPCs run with the caller's rights precisely so RLS applies inside them; marked DEFINER they are a hole straight through every policy in the schema, reachable by any authenticated device with a uuid it guessed.",
     SYNC, [("create or replace function sync_session(p jsonb)\nreturns uuid\nlanguage plpgsql\nas $$",
             "create or replace function sync_session(p jsonb)\nreturns uuid\nlanguage plpgsql\nsecurity definer\nas $$")]),

    ("sync_measurement is marked SECURITY DEFINER",
     "sync_measurement has no explicit plant check of its own — it relies entirely on measurements_rw constraining both foreign keys. Definer rights remove the only thing standing there.",
     SYNC, [("create or replace function sync_measurement(p jsonb)\nreturns uuid\nlanguage plpgsql\nas $$",
             "create or replace function sync_measurement(p jsonb)\nreturns uuid\nlanguage plpgsql\nsecurity definer\nas $$")]),
]


def setup():
    os.makedirs(WORK, exist_ok=True)
    link = os.path.join(HARNESS, "node_modules")
    if not os.path.exists(link):
        target = os.environ.get("MUT_PG_NODE_MODULES")
        if not target:
            print("tools/pg_harness/node_modules is missing and MUT_PG_NODE_MODULES is unset")
            sys.exit(2)
        os.symlink(target, link)


def reset():
    """Restore the migrations directory from the working tree."""
    dst = os.path.join(WORK, "migrations")
    shutil.rmtree(dst, ignore_errors=True)
    shutil.copytree(MIGRATIONS, dst)


def run():
    """
    Run the harness against the mutated copy.

    MUT_MIGRATIONS points db.mjs at the throwaway directory. The harness reads
    it rather than being handed a path so that the ordinary `node --test`
    invocation — the one a developer runs — needs no arguments and cannot
    accidentally be pointed somewhere else.
    """
    env = dict(os.environ, MUT_MIGRATIONS=os.path.join(WORK, "migrations"))
    p = subprocess.run(["node", "--test", "--test-reporter=tap"],
                       cwd=HARNESS, capture_output=True, text=True,
                       timeout=300, env=env)
    return p.returncode, p.stdout + p.stderr


def failing_names(out):
    names = []
    for line in out.splitlines():
        s = line.strip()
        if s.startswith("not ok ") and "# SKIP" not in s:
            names.append(s[:110])
    return names[:3]


def main():
    lo = int(sys.argv[1]) if len(sys.argv) > 1 else 1
    hi = int(sys.argv[2]) if len(sys.argv) > 2 else len(MUTATIONS)

    setup()
    reset()
    rc, out = run()
    if rc != 0:
        print("BASELINE IS NOT GREEN — fix that first")
        print(out[-3000:])
        return 2
    print("baseline green\n")

    missed = []
    for i, (name, why, fname, edits) in enumerate(MUTATIONS[lo - 1:hi], start=lo):
        reset()
        f = os.path.join(WORK, "migrations", fname)
        text = original = open(f).read()
        for old, new in edits:
            if text.count(old) != 1:
                print(f"{i:2}. ERROR   {name}\n    anchor matched {text.count(old)}x, expected 1")
                missed.append((i, name, "anchor"))
                break
            text = text.replace(old, new)
        else:
            open(f, "w").write(text)
            assert text != original
            rc, out = run()
            if rc != 0:
                print(f"{i:2}. CAUGHT  {name}")
                for n in failing_names(out):
                    print(f"        {n}")
            else:
                print(f"{i:2}. MISSED  {name}")
                print(f"        {why}")
                missed.append((i, name, "missed"))

    reset()
    print()
    if missed:
        print(f"{len(missed)} mutation(s) survived:")
        for i, n, k in missed:
            print(f"  {i}. {n} ({k})")
        return 1
    print(f"all {hi - lo + 1} mutations caught")
    return 0


sys.exit(main())
