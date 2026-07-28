/**
 * Local SQLite schema.
 *
 * The device is the source of truth until a row is confirmed on the server.
 * A greenhouse regularly has no usable signal, so a grower must be able to
 * work a full bench offline and have nothing depend on connectivity.
 *
 * Every row carries a client_uuid generated on the device. Sync is an upsert
 * keyed on that uuid, which makes retries idempotent — the classic offline
 * failure is a request that succeeds server-side but whose response is lost,
 * and without a client key the retry silently duplicates the measurement.
 */

export const SCHEMA_VERSION = 2;

/**
 * Pragmas that must be issued on EVERY connection, not once at migration time.
 *
 * `foreign_keys` is per-connection state and SQLite's default is OFF. expo-sqlite
 * 14 never issues it — there is no mention of it anywhere in the package, native
 * side included — so it is on only if this code turns it on. It used to sit at
 * the top of the v1 migration, which meant it was applied on the very first
 * launch and never again: `migrate()` returns early once `user_version` is
 * current, so every launch after the first ran with foreign key enforcement off.
 * Cascades from sessions down through measurements silently stopped firing, and
 * orphaned children were accepted.
 *
 * The suite could not have caught it, which is the more important half of the
 * story. The test double opens `node:sqlite`, which enables foreign keys by
 * default and is additionally handed an explicit `pragma foreign_keys = ON` by
 * `fakeSqlite.ts` — so the tests always ran with the guarantee the app had lost.
 * That is why this is a named export rather than an inline string in `getDb`:
 * a test can call it against a connection with the pragma off and assert it
 * comes on.
 *
 * `journal_mode = WAL` is persisted in the database file and would survive
 * without being re-issued, but it is kept here so one place answers "what state
 * is this connection in".
 */
export const CONNECTION_PRAGMAS = `
  pragma journal_mode = WAL;
  pragma foreign_keys = ON;
`;

export const MIGRATIONS: string[] = [
  // v1
  `
  create table if not exists sessions (
    client_uuid      text primary key,
    organisation_id  text not null,
    bench_id         text,
    operator_id      text,
    started_at       text not null,
    ended_at         text,
    protocol_version text not null,
    app_version      text,
    device_model     text,
    synced           integer not null default 0
  );

  create table if not exists captures (
    client_uuid      text primary key,
    session_uuid     text not null references sessions(client_uuid) on delete cascade,
    plant_id         text not null,
    captured_at      text not null,
    local_uri        text not null,
    storage_path     text,
    image_width      integer not null,
    image_height     integer not null,
    quality_json     text not null,
    quality_passed   integer not null default 0,
    px_per_mm        real,
    scale_method     text not null default 'none',
    scale_confidence real,
    device_pitch_deg real,
    device_roll_deg  real,
    upload_state     text not null default 'pending',
    upload_attempts  integer not null default 0,
    synced           integer not null default 0
  );
  create index if not exists idx_captures_plant on captures(plant_id, captured_at desc);
  create index if not exists idx_captures_upload on captures(upload_state);

  create table if not exists annotations (
    client_uuid      text primary key,
    capture_uuid     text not null references captures(client_uuid) on delete cascade,
    leaf_class       text not null default 'heart',
    tap_x            real,
    tap_y            real,
    polygon_json     text not null,
    source           text not null,
    was_corrected    integer not null default 0,
    review_status    text not null default 'unreviewed',
    created_at       text not null,
    synced           integer not null default 0
  );
  create index if not exists idx_annotations_capture on annotations(capture_uuid);

  create table if not exists measurements (
    client_uuid        text primary key,
    annotation_uuid    text not null references annotations(client_uuid) on delete cascade,
    plant_id           text not null,
    measured_at        text not null,
    length_px          real not null,
    width_px           real not null,
    area_px            real,
    px_per_mm          real,
    method             text not null,
    is_ground_truth    integer not null default 0,
    synced             integer not null default 0
  );
  create index if not exists idx_measurements_plant on measurements(plant_id, measured_at desc);

  -- Cached reference data so plant selection works offline.
  create table if not exists plants_cache (
    id           text primary key,
    batch_id     text not null,
    bench_id     text,
    code         text not null,
    tag_payload  text,
    status       text not null default 'active',
    batch_code   text,
    cached_at    text not null
  );
  create index if not exists idx_plants_code on plants_cache(code);
  create index if not exists idx_plants_batch on plants_cache(batch_id);

  create table if not exists outbox (
    id              integer primary key autoincrement,
    entity          text not null,
    client_uuid     text not null,
    payload         text not null,
    attempts        integer not null default 0,
    last_error      text,
    next_attempt_at integer not null default 0,
    created_at      integer not null,
    unique (entity, client_uuid)
  );
  create index if not exists idx_outbox_ready on outbox(next_attempt_at);

  create table if not exists meta (
    key   text primary key,
    value text not null
  );
  `,

  // v2 — scale settings, cached so millimetres survive a shift with no signal.
  //
  // The INPUTS to the precedence rule are cached, not the resolved answer. A
  // resolved `pot_diameter_mm` denormalised onto each plant row would be a
  // fourth copy of the number that goes stale independently of the other three,
  // and the failure would be invisible: every capture would still produce a
  // px/mm and a growth curve, just the wrong one. Caching batch and site rows
  // and resolving locally means the device runs the same precedence the server
  // view `v_plant_scale` runs, from the same two fields.
  //
  // Neither table has a foreign key to the other, deliberately. These are
  // downstream mirrors refreshed independently and often partially — a bench
  // refresh pulls the batches it needs and no others — so an enforced reference
  // would reject a perfectly good partial cache. Resolution treats a missing row
  // exactly as it treats a null column: no diameter, therefore no millimetres.
  `
  create table if not exists batches_cache (
    id              text primary key,
    site_id         text not null,
    code            text,
    -- NULL means "not set for this batch", which falls through to the site
    -- default. It never means zero and never means "use something sensible".
    pot_diameter_mm real,
    cached_at       text not null
  );
  create index if not exists idx_batches_site on batches_cache(site_id);

  create table if not exists sites_cache (
    id                      text primary key,
    name                    text,
    default_pot_diameter_mm real,
    scale_method            text not null default 'none',
    fiducial_size_mm        real,
    cached_at               text not null
  );
  `,
];

/**
 * Parents must exist server-side before children, so the outbox drains in
 * dependency order rather than insertion order. Sorting by this rank avoids
 * a foreign-key failure whenever rows are created in one offline burst.
 */
export const ENTITY_ORDER: Record<string, number> = {
  session: 0,
  capture: 1,
  annotation: 2,
  measurement: 3,
};
