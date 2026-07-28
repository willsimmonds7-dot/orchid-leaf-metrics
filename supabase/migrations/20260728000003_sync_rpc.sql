-- Sync entry points.
--
-- The device knows its own client_uuid values but not the server ids of the
-- parents, so a plain PostgREST insert of a capture would require the device to
-- first read back the session id — a round trip that fails exactly when the
-- network is bad enough to matter. These functions take the parent's CLIENT
-- uuid and resolve it server-side, so one request per row is always enough.
--
-- All four are upserts keyed on client_uuid, which is what makes retries safe.
-- The dangerous offline failure is a request that commits server-side but whose
-- response is lost; the device cannot tell that apart from a request that never
-- arrived, so it must be free to send again.
--
-- SECURITY INVOKER (the default) is deliberate: RLS still applies, so a device
-- cannot write into another organisation by passing a foreign uuid.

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
    ended_at = excluded.ended_at,
    bench_id = excluded.bench_id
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
    -- Only the fields that legitimately change after first sync, and every one
    -- of them coalesced. An uncoalesced assignment is exactly the stale-retry
    -- bug this comment used to claim was prevented while three columns still
    -- had it: a device re-sending its ORIGINAL payload — which it will, after
    -- any lost response — carries nulls for anything corrected since, and would
    -- blank the correction. Coalescing means a retry can only add information.
    storage_path     = coalesce(excluded.storage_path, captures.storage_path),
    px_per_mm        = coalesce(excluded.px_per_mm, captures.px_per_mm),
    scale_method     = coalesce(excluded.scale_method, captures.scale_method),
    scale_confidence = coalesce(excluded.scale_confidence, captures.scale_confidence),
    -- upload_state is the deliberate exception: the device is the only party
    -- that knows whether the image made it, so its value must win.
    upload_state     = excluded.upload_state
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
    polygon       = excluded.polygon,
    leaf_class    = excluded.leaf_class,
    source        = excluded.source,
    was_corrected = excluded.was_corrected,
    -- tap_x/tap_y belong here too. They are read from the payload on insert, so
    -- a static check that only asks "does the RPC read this key" is satisfied —
    -- but if the grower re-taps and re-syncs, the corrected tap would be
    -- silently discarded, and tap-versus-polygon distance is the whole measure
    -- of whether assisted segmentation is helping.
    tap_x         = coalesce(excluded.tap_x, leaf_annotations.tap_x),
    tap_y         = coalesce(excluded.tap_y, leaf_annotations.tap_y)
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
    length_px = excluded.length_px,
    width_px  = excluded.width_px,
    area_px   = excluded.area_px,
    px_per_mm = excluded.px_per_mm,
    method    = excluded.method,
    -- Also load-bearing on re-sync: a grower marking a measurement as caliper
    -- ground truth AFTER it first synced is precisely the row the model
    -- evaluation depends on, and leaving it out of this list drops the flag.
    is_ground_truth = excluded.is_ground_truth
  returning id into v_id;
  return v_id;
end;
$$;
