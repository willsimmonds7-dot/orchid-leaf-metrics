-- Make "a retry can only add information" true, rather than merely claimed.
--
-- 20260728000003 says of sync_capture's conflict clause: "every one of them
-- coalesced. An uncoalesced assignment is exactly the stale-retry bug this
-- comment used to claim was prevented while three columns still had it." The
-- comment was right about the danger and wrong about being fixed, in two ways
-- that only executing the functions could show.
--
-- 1. Coalescing `excluded` is a no-op for any column the VALUES clause defaults.
--    `scale_method` is inserted as `coalesce(p->>'scale_method','none')`, so
--    `excluded.scale_method` is NEVER null, so
--    `coalesce(excluded.scale_method, captures.scale_method)` always resolves to
--    the excluded side. A capture syncs before the pot rim is tapped, carrying no
--    scale_method; the grower taps the rim and the scale syncs; the first
--    request's response was lost, so the outbox re-sends the ORIGINAL payload,
--    which still has no scale_method — and the server writes 'none' over
--    'pot_rim'. px_per_mm survives, because it has no default and its coalesce
--    therefore works, which is the detail that makes this hard to spot by
--    reading: the row keeps a millimetre scale while claiming it was measured by
--    no method at all, and the two disagree with nothing to flag the conflict.
--    Caught by 'a replay of the original payload does not blank a scale measured
--    since', which asserted px_per_mm first and passed on that line.
--
-- 2. sync_session was not guarded at all. `ended_at = excluded.ended_at` has no
--    default behind it, so the null goes straight through: a device that closes
--    a round and then replays the payload it sent when the round was open
--    re-opens it. Nothing in the app closes a session twice, so this would have
--    waited for a lost response on a phone in a glasshouse to surface.
--
-- The fix throughout is to read the conflict clause from `p` rather than from
-- `excluded`. `p->>'key'` is null exactly when the device did not send the key,
-- which is the question the coalesce is trying to ask; `excluded` has already
-- had the insert-time defaults folded into it and can no longer answer it. An
-- explicitly-sent value still wins, so nothing about normal syncing changes —
-- only what happens when a key is absent.
--
-- The insert-time defaults stay where they are. They exist because the columns
-- are NOT NULL and a device must not have to know the server's vocabulary to
-- create a row; they are a sensible starting value, and a starting value is the
-- one thing they must not become on the second write.

create or replace function sync_session(p jsonb)
returns uuid
language plpgsql
as $$
declare v_id uuid;
begin
  insert into capture_sessions
    (id, organisation_id, bench_id, operator_id, started_at, ended_at,
     protocol_version, app_version, device_model)
  values (
    (p->>'id')::uuid,
    (p->>'organisation_id')::uuid,
    nullif(p->>'bench_id','')::uuid,
    nullif(p->>'operator_id','')::uuid,
    (p->>'started_at')::timestamptz,
    nullif(p->>'ended_at','')::timestamptz,
    p->>'protocol_version',
    p->>'app_version',
    p->>'device_model')
  on conflict (id) do update set
    -- A session that has ended cannot be re-opened by a replay. There is no
    -- legitimate reason for a device to un-end a round it has already closed,
    -- and a replay is not evidence that it wants to.
    ended_at = coalesce(nullif(p->>'ended_at','')::timestamptz, capture_sessions.ended_at),
    bench_id = coalesce(nullif(p->>'bench_id','')::uuid, capture_sessions.bench_id)
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function sync_capture(p jsonb)
returns uuid
language plpgsql
as $$
declare
  v_session uuid;
  v_plant uuid;
  v_id uuid;
begin
  select id into v_session from capture_sessions
   where id = (p->>'session_client_uuid')::uuid;
  if v_session is null then
    raise exception 'unknown session %', p->>'session_client_uuid'
      using errcode = 'foreign_key_violation';
  end if;

  -- plant_id must be checked explicitly. The captures_rw policy only constrains
  -- session_id, and foreign key checks bypass RLS, so without this a device
  -- could attach a capture to another organisation's plant. That is not a data
  -- leak — the row is still only readable by its own org — but it corrupts the
  -- other org's growth series, which is worse.
  select p2.id into v_plant from plants p2 where p2.id = (p->>'plant_id')::uuid;
  if v_plant is null then
    raise exception 'unknown or inaccessible plant %', p->>'plant_id'
      using errcode = 'foreign_key_violation';
  end if;

  insert into captures
    (session_id, plant_id, client_uuid, captured_at, storage_path,
     image_width, image_height, quality, quality_passed, blur_score,
     highlight_fraction, centre_occupancy, px_per_mm, scale_method,
     scale_confidence, device_pitch_deg, device_roll_deg, upload_state)
  values (
    v_session,
    (p->>'plant_id')::uuid,
    (p->>'client_uuid')::uuid,
    (p->>'captured_at')::timestamptz,
    nullif(p->>'storage_path',''),
    (p->>'image_width')::int,
    (p->>'image_height')::int,
    coalesce(p->'quality','{}'::jsonb),
    coalesce((p->>'quality_passed')::boolean,false),
    (p->>'blur_score')::numeric,
    (p->>'highlight_fraction')::numeric,
    (p->>'centre_occupancy')::numeric,
    (p->>'px_per_mm')::numeric,
    coalesce(p->>'scale_method','none'),
    (p->>'scale_confidence')::numeric,
    (p->>'device_pitch_deg')::numeric,
    (p->>'device_roll_deg')::numeric,
    coalesce(p->>'upload_state','pending'))
  on conflict (client_uuid) do update set
    -- Read from p, not from excluded: see the header. px_per_mm and
    -- storage_path would be correct either way, since neither is defaulted on
    -- insert; they are written this way so that the clause is uniform and a
    -- later default added to one of them cannot quietly disarm its coalesce.
    storage_path     = coalesce(nullif(p->>'storage_path',''), captures.storage_path),
    px_per_mm        = coalesce((p->>'px_per_mm')::numeric, captures.px_per_mm),
    scale_method     = coalesce(p->>'scale_method', captures.scale_method),
    scale_confidence = coalesce((p->>'scale_confidence')::numeric, captures.scale_confidence),
    -- upload_state remains the deliberate exception: the device is the only
    -- party that knows whether the image made it, so a value it actually sends
    -- wins even when it is worse news than what the server holds — 'stored' can
    -- go back to 'failed'. What it may no longer do is move backwards because
    -- the key was ABSENT and the insert default said 'pending'; silence is not
    -- the device reporting a failed upload.
    upload_state     = coalesce(p->>'upload_state', captures.upload_state)
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function sync_annotation(p jsonb)
returns uuid
language plpgsql
as $$
declare
  v_capture uuid;
  v_id uuid;
begin
  select id into v_capture from captures
   where client_uuid = (p->>'capture_client_uuid')::uuid;
  if v_capture is null then
    raise exception 'unknown capture %', p->>'capture_client_uuid'
      using errcode = 'foreign_key_violation';
  end if;

  -- polygon is NOT NULL with no default, but `p->'polygon'` on an absent key
  -- yields SQL NULL rather than erroring, so the row would fail on the
  -- constraint with a message that names a column the device never sent. Check
  -- it here so the error says what is actually wrong. `jsonb 'null'` counts as
  -- missing too — that is what JSON.stringify(null) produces.
  if p->'polygon' is null or jsonb_typeof(p->'polygon') <> 'array' then
    raise exception 'annotation % has no polygon array', p->>'client_uuid'
      using errcode = 'not_null_violation';
  end if;

  insert into leaf_annotations
    (capture_id, client_uuid, leaf_class, tap_x, tap_y, polygon, source,
     was_corrected, review_status, created_by, created_at)
  values (
    v_capture,
    (p->>'client_uuid')::uuid,
    coalesce(p->>'leaf_class','heart'),
    (p->>'tap_x')::numeric,
    (p->>'tap_y')::numeric,
    p->'polygon',
    -- NOT NULL server-side with no default, so an absent key would fail with an
    -- opaque constraint error the device cannot act on.
    coalesce(p->>'source', 'grower_tap'),
    coalesce((p->>'was_corrected')::boolean,false),
    coalesce(p->>'review_status','unreviewed'),
    auth.uid(),
    (p->>'created_at')::timestamptz)
  on conflict (client_uuid) do update set
    polygon       = p->'polygon',
    -- leaf_class, source and was_corrected are all defaulted on insert, so
    -- assigning them from excluded would write the default over a correction
    -- whenever the key is absent — a re-classified leaf reverting to 'heart',
    -- an operator-drawn outline reverting to 'grower_tap', a corrected
    -- annotation reverting to never-corrected. The app always sends all three,
    -- so today this changes nothing; it stops the RPC from depending on that.
    leaf_class    = coalesce(p->>'leaf_class', leaf_annotations.leaf_class),
    source        = coalesce(p->>'source', leaf_annotations.source),
    was_corrected = coalesce((p->>'was_corrected')::boolean, leaf_annotations.was_corrected),
    -- tap_x/tap_y belong here too. They are read from the payload on insert, so
    -- a static check that only asks "does the RPC read this key" is satisfied —
    -- but if the grower re-taps and re-syncs, the corrected tap would be
    -- silently discarded, and tap-versus-polygon distance is the whole measure
    -- of whether assisted segmentation is helping.
    tap_x         = coalesce((p->>'tap_x')::numeric, leaf_annotations.tap_x),
    tap_y         = coalesce((p->>'tap_y')::numeric, leaf_annotations.tap_y)
    -- review_status is intentionally NOT updated here: sign-off happens in the
    -- review tool by an agronomist, and a device re-sending its original
    -- 'unreviewed' payload must not silently revoke an approval. The BEFORE
    -- INSERT branch of guard_annotation_review() stops the reverse trick of a
    -- device inserting 'approved' in the first place.
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function sync_measurement(p jsonb)
returns uuid
language plpgsql
as $$
declare
  v_annotation uuid;
  v_id uuid;
begin
  select id into v_annotation from leaf_annotations
   where client_uuid = (p->>'annotation_client_uuid')::uuid;
  if v_annotation is null then
    raise exception 'unknown annotation %', p->>'annotation_client_uuid'
      using errcode = 'foreign_key_violation';
  end if;

  insert into measurements
    (annotation_id, plant_id, client_uuid, measured_at, length_px, width_px,
     area_px, px_per_mm, method, is_ground_truth)
  values (
    v_annotation,
    (p->>'plant_id')::uuid,
    (p->>'client_uuid')::uuid,
    (p->>'measured_at')::timestamptz,
    (p->>'length_px')::numeric,
    (p->>'width_px')::numeric,
    (p->>'area_px')::numeric,
    (p->>'px_per_mm')::numeric,
    coalesce(p->>'method','tap_assisted'),
    coalesce((p->>'is_ground_truth')::boolean,false))
  on conflict (client_uuid) do update set
    length_px = coalesce((p->>'length_px')::numeric, measurements.length_px),
    width_px  = coalesce((p->>'width_px')::numeric, measurements.width_px),
    area_px   = coalesce((p->>'area_px')::numeric, measurements.area_px),
    px_per_mm = coalesce((p->>'px_per_mm')::numeric, measurements.px_per_mm),
    method    = coalesce(p->>'method', measurements.method),
    -- Also load-bearing on re-sync: a grower marking a measurement as caliper
    -- ground truth AFTER it first synced is precisely the row the model
    -- evaluation depends on, and leaving it out of this list drops the flag.
    -- Coalesced rather than taken from excluded, because 'method' and
    -- 'is_ground_truth' are both defaulted on insert and a replay missing them
    -- would otherwise downgrade a caliper reading to a tap-assisted estimate —
    -- silently promoting a row out of the evaluation set.
    is_ground_truth = coalesce((p->>'is_ground_truth')::boolean, measurements.is_ground_truth)
  returning id into v_id;
  return v_id;
end;
$$;
