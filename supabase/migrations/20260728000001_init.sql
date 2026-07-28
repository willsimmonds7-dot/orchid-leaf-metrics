-- Orchid Leaf Metrics — core schema
--
-- Two things drive this design:
--
--  1. Growth rate is a DIFFERENCE between measurements of the same plant, so
--     plant identity has to be stable and unambiguous. Identity is a first
--     class row, not a string typed into a measurement.
--
--  2. Every measurement a grower makes is also a training label. Captures and
--     annotations are therefore stored losslessly (original image, tap point,
--     final polygon, who corrected it) so a dataset can be rebuilt later under
--     different inclusion rules without re-collecting anything.

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------- tenancy

create table organisations (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  created_at   timestamptz not null default now()
);

-- Mirrors auth.users; holds org membership and role.
create table profiles (
  id               uuid primary key references auth.users(id) on delete cascade,
  organisation_id  uuid not null references organisations(id) on delete cascade,
  display_name     text,
  role             text not null default 'grower'
                   check (role in ('grower','agronomist','admin')),
  created_at       timestamptz not null default now()
);
create index on profiles (organisation_id);

-- ---------------------------------------------------------------- growing structure

create table sites (
  id               uuid primary key default gen_random_uuid(),
  organisation_id  uuid not null references organisations(id) on delete cascade,
  name             text not null,
  created_at       timestamptz not null default now()
);
create index on sites (organisation_id);

create table benches (
  id          uuid primary key default gen_random_uuid(),
  site_id     uuid not null references sites(id) on delete cascade,
  name        text not null,
  -- Bench geometry doubles as a scale reference: pot pitch is a physical
  -- constant of the bench, so it lets scale be sanity-checked per bench.
  pot_pitch_mm     numeric(6,2),
  pot_diameter_mm  numeric(6,2),
  created_at  timestamptz not null default now(),
  unique (site_id, name)
);
create index on benches (site_id);

-- A batch is a cohort sharing cultivar and planting date; growth rates are
-- normally compared within a batch.
create table batches (
  id          uuid primary key default gen_random_uuid(),
  site_id     uuid not null references sites(id) on delete cascade,
  code        text not null,
  cultivar    text,
  potted_on   date,
  notes       text,
  created_at  timestamptz not null default now(),
  unique (site_id, code)
);
create index on batches (site_id);

-- ---------------------------------------------------------------- plant identity

create table plants (
  id            uuid primary key default gen_random_uuid(),
  batch_id      uuid not null references batches(id) on delete cascade,
  bench_id      uuid references benches(id) on delete set null,

  -- Human-entered code from the yellow label. This is how plants are picked
  -- today; it must stay unique within a batch or growth series will silently
  -- merge two different plants.
  code          text not null,

  -- Reserved for the QR / datamatrix rollout. Nullable so the switch is
  -- additive: scanning simply populates this and lookup prefers it when set,
  -- with no migration of existing rows and no change to any growth series.
  tag_payload   text,
  tag_format    text check (tag_format in ('qr','datamatrix','none')) default 'none',

  bench_row     integer,
  bench_col     integer,
  status        text not null default 'active'
                check (status in ('active','discarded','sold','lost')),
  created_at    timestamptz not null default now(),
  unique (batch_id, code)
);
create unique index plants_tag_payload_key
  on plants (tag_payload) where tag_payload is not null;
create index on plants (batch_id);
create index on plants (bench_id);

-- ---------------------------------------------------------------- capture

-- One grower working one bench on one occasion. Lets a whole session be
-- quarantined if something was wrong with the setup that day.
create table capture_sessions (
  id               uuid primary key default gen_random_uuid(),
  organisation_id  uuid not null references organisations(id) on delete cascade,
  bench_id         uuid references benches(id) on delete set null,
  operator_id      uuid references profiles(id) on delete set null,
  started_at       timestamptz not null default now(),
  ended_at         timestamptz,
  protocol_version text not null,
  app_version      text,
  device_model     text,
  notes            text
);
create index on capture_sessions (organisation_id, started_at desc);

create table captures (
  id            uuid primary key default gen_random_uuid(),
  session_id    uuid not null references capture_sessions(id) on delete cascade,
  plant_id      uuid not null references plants(id) on delete cascade,

  -- Client-generated so the device can create rows offline and dedupe on sync.
  client_uuid   uuid not null unique,

  captured_at   timestamptz not null,
  storage_path  text,                     -- Supabase Storage object key
  image_width   integer not null,
  image_height  integer not null,

  -- Quality gate, stored even when it fails: rejected frames are useful
  -- training data for the "is this shot usable" classifier later.
  quality             jsonb not null default '{}'::jsonb,
  quality_passed      boolean not null default false,
  blur_score          numeric(10,2),
  highlight_fraction  numeric(6,4),
  centre_occupancy    numeric(6,4),

  -- Scale. method records HOW mm were derived, because the error model differs
  -- per method and mixing them without knowing which is which makes the
  -- resulting growth rates uninterpretable.
  px_per_mm     numeric(10,4),
  scale_method  text check (scale_method in
                  ('fiducial','pot_rim','depth_sensor','fixed_rig','manual','none'))
                default 'none',
  scale_confidence numeric(4,3),

  device_pitch_deg numeric(6,2),          -- from device attitude, for tilt/foreshortening
  device_roll_deg  numeric(6,2),

  -- 'abandoned' is terminal: the device lost the local file or gave up. The row
  -- still syncs, because the measurement derived from it is valid; only the
  -- image is unrecoverable, and it must be visible as such rather than sitting
  -- in 'failed' being retried forever.
  upload_state  text not null default 'pending'
                check (upload_state in
                  ('pending','uploading','stored','failed','abandoned')),
  created_at    timestamptz not null default now()
);
create index on captures (plant_id, captured_at desc);
create index on captures (session_id);
create index on captures (upload_state) where upload_state <> 'stored';

-- ---------------------------------------------------------------- annotations

-- The training label. Separate from `measurements` because one is geometry a
-- model learns to reproduce and the other is a biological quantity derived
-- from it; conflating them makes it impossible to re-derive measurements when
-- the measurement definition changes.
create table leaf_annotations (
  id            uuid primary key default gen_random_uuid(),
  capture_id    uuid not null references captures(id) on delete cascade,
  client_uuid   uuid not null unique,

  leaf_class    text not null default 'heart'
                check (leaf_class in ('heart','mature','neighbour','unclear')),

  -- Where the grower tapped, in image pixel coordinates. Kept even after the
  -- polygon is corrected: tap-versus-final distance measures how much the
  -- assisted segmentation actually helped.
  tap_x         numeric(10,2),
  tap_y         numeric(10,2),

  -- [[x,y],...] in image pixel coordinates.
  polygon       jsonb not null,

  source        text not null
                check (source in ('grower_tap','grower_corrected','expert','model')),
  was_corrected boolean not null default false,

  review_status text not null default 'unreviewed'
                check (review_status in ('unreviewed','approved','rejected')),
  reviewed_by   uuid references profiles(id) on delete set null,
  reviewed_at   timestamptz,

  created_by    uuid references profiles(id) on delete set null,
  created_at    timestamptz not null default now()
);
create index on leaf_annotations (capture_id);
create index on leaf_annotations (review_status, leaf_class);

-- ---------------------------------------------------------------- measurements

create table measurements (
  id             uuid primary key default gen_random_uuid(),
  annotation_id  uuid not null references leaf_annotations(id) on delete cascade,
  plant_id       uuid not null references plants(id) on delete cascade,

  -- Client-generated, like captures and annotations: a measurement is created
  -- offline alongside its annotation, so it needs the same idempotency key or a
  -- lost response on retry duplicates a point in the growth series.
  client_uuid    uuid not null unique,

  measured_at    timestamptz not null,

  length_px      numeric(10,2) not null,
  width_px       numeric(10,2) not null,
  area_px        numeric(14,2),

  -- Null when the capture had no usable scale. Deliberately nullable rather
  -- than defaulted, so unscaled measurements cannot masquerade as millimetres.
  px_per_mm      numeric(10,4),
  length_mm      numeric(10,3) generated always as
                 (case when px_per_mm > 0 then length_px / px_per_mm end) stored,
  width_mm       numeric(10,3) generated always as
                 (case when px_per_mm > 0 then width_px / px_per_mm end) stored,

  method         text not null default 'tap_assisted'
                 check (method in ('tap_assisted','manual_polygon','model','caliper')),
  -- Ground truth from a physical caliper, for validating everything else.
  is_ground_truth boolean not null default false,

  created_at     timestamptz not null default now()
);
create index on measurements (plant_id, measured_at desc);
create index on measurements (annotation_id);

-- ---------------------------------------------------------------- model tracking

-- organisation_id is nullable on purpose. NULL means a shared model trained on
-- the pooled dataset and readable by everyone; a value means a model fine-tuned
-- for one grower, whose metrics and notes are that grower's business alone.
-- Without this column the read policy had to be `using (true)`, which published
-- every tenant's model notes to every other tenant.
create table model_versions (
  id            uuid primary key default gen_random_uuid(),
  organisation_id uuid references organisations(id) on delete cascade,
  name          text not null,
  version       text not null,
  trained_on    timestamptz,
  dataset_size  integer,
  metrics       jsonb,
  notes         text,
  created_at    timestamptz not null default now(),
  unique (name, version)
);

-- ---------------------------------------------------------------- growth view

-- Growth rate between consecutive measurements of the same plant.
-- Restricted to scaled measurements: a rate in px/day is meaningless across
-- captures taken at different camera heights.
--
-- security_invoker is essential. A Postgres view runs with the OWNER's rights by
-- default, and the owner here is the table owner, who bypasses RLS. Since the
-- view sits in `public` it is exposed by PostgREST, so without this any
-- authenticated user could read every organisation's growth series through it —
-- a complete tenancy bypass around policies that are otherwise correct.
create view v_plant_growth with (security_invoker = true) as
select
  m.plant_id,
  p.code            as plant_code,
  b.code            as batch_code,
  m.measured_at,
  m.length_mm,
  lag(m.length_mm)  over w as prev_length_mm,
  lag(m.measured_at) over w as prev_measured_at,
  extract(epoch from (m.measured_at - lag(m.measured_at) over w)) / 86400.0
                    as days_elapsed,
  case
    when lag(m.measured_at) over w is null then null
    when m.measured_at = lag(m.measured_at) over w then null
    else (m.length_mm - lag(m.length_mm) over w)
         / (extract(epoch from (m.measured_at - lag(m.measured_at) over w)) / 86400.0)
  end               as mm_per_day
from measurements m
join plants  p on p.id = m.plant_id
join batches b on b.id = p.batch_id
where m.px_per_mm is not null
window w as (partition by m.plant_id order by m.measured_at);
