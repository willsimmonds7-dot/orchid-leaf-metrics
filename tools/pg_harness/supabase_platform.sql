-- The parts of a Supabase database that exist BEFORE any migration runs.
--
-- On a real project `supabase db reset` creates all of this for you, so the
-- migrations in supabase/migrations/ can reference `auth.uid()`, insert into
-- `storage.buckets` and write policies for `authenticated` without ever
-- declaring them. Locally there is no platform, so this file stands in for it.
--
-- THIS FILE IS A FAKE, AND THAT MATTERS. Every definition here is copied from
-- Supabase's own source rather than written to satisfy the migrations, because
-- a prelude tuned to make the migrations pass would test nothing: an
-- `auth.uid()` that returned the right answer by construction, or a
-- `storage.foldername()` that split paths a little differently from the real
-- one, would let a broken policy look correct. Where a definition below differs
-- from production it is flagged inline and the difference is one that cannot
-- change a policy's verdict.
--
-- What is deliberately NOT modelled: PostgREST (so nothing here proves a policy
-- is reachable over HTTP), the storage API server (objects are rows in a table
-- here, and no file ever moves), and JWT verification (claims are set directly
-- with set_config, exactly as PostgREST would set them after verifying a token).

-- ------------------------------------------------------------------- roles
--
-- Only the three that appear in policies and grants. All are NOLOGIN because
-- nothing connects as them; the tests reach them with SET ROLE, which is what
-- makes RLS apply at all — a superuser bypasses row security entirely, so a
-- test that forgot to switch role would pass against any policy whatsoever,
-- including no policy.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end $$;

grant usage on schema public to anon, authenticated, service_role;

-- Supabase sets these so that every table a migration creates in `public` is
-- immediately reachable by the API roles. The migrations therefore contain no
-- GRANT statements at all, and without this they would produce a schema that no
-- policy could ever be exercised against — every query would fail on table
-- permissions long before row security was consulted, and the RLS tests would
-- be asserting on the wrong error.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;

-- -------------------------------------------------------------------- auth

create schema if not exists auth;
grant usage on schema auth to anon, authenticated, service_role;

-- A stand-in for auth.users, carrying only the column anything here references.
-- Production has some forty more; none are read by this project's schema, and
-- adding them would invite a test to depend on one.
create table if not exists auth.users (
  id    uuid primary key,
  email text
);
grant select on auth.users to authenticated, service_role;

-- Copied from supabase/auth, migration 20211202183645_update_auth_uid.
--
-- The two-step coalesce is not incidental. PostgREST sets the individual claim
-- GUC on some versions and the whole claims JSON on others, and a policy tested
-- against only one of them is a policy tested against one deployment.
create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(
    coalesce(
      current_setting('request.jwt.claim.sub', true),
      (current_setting('request.jwt.claims', true)::jsonb ->> 'sub')
    ),
    ''
  )::uuid
$$;

create or replace function auth.role()
returns text
language sql
stable
as $$
  select nullif(
    coalesce(
      current_setting('request.jwt.claim.role', true),
      (current_setting('request.jwt.claims', true)::jsonb ->> 'role')
    ),
    ''
  )::text
$$;

create or replace function auth.jwt()
returns jsonb
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')
  )::jsonb
$$;

-- ----------------------------------------------------------------- storage

create schema if not exists storage;
grant usage on schema storage to anon, authenticated, service_role;

create table if not exists storage.buckets (
  id                 text primary key,
  name               text not null,
  owner              uuid,
  created_at         timestamptz default now(),
  updated_at         timestamptz default now(),
  public             boolean default false,
  avif_autodetection boolean default false,
  file_size_limit    bigint,
  allowed_mime_types text[]
);

create table if not exists storage.objects (
  id               uuid primary key default gen_random_uuid(),
  bucket_id        text references storage.buckets(id),
  name             text,
  owner            uuid,
  created_at       timestamptz default now(),
  updated_at       timestamptz default now(),
  last_accessed_at timestamptz default now(),
  metadata         jsonb,
  path_tokens      text[] generated always as (string_to_array(name, '/')) stored,
  version          text
);

-- Row security on storage.objects is ON in production, and the policies in
-- 20260728000002_rls.sql are written on the assumption that it is. Enabling it
-- here is what makes those policies mean anything: with RLS off, every one of
-- them is inert and a test that inserted a cross-org object would succeed while
-- appearing to prove the opposite.
alter table storage.objects enable row level security;
alter table storage.buckets enable row level security;

grant select, insert, update, delete on storage.objects to authenticated, service_role;
grant select on storage.buckets to anon, authenticated, service_role;

-- Copied verbatim from supabase/storage's tenant migrations. Returns every path
-- segment EXCEPT the last, so 'org/session/cap.jpg' gives {org,session} and a
-- bare 'cap.jpg' gives the empty array rather than {cap.jpg} — which is the
-- behaviour the `[1] = auth_org_id()` policies depend on to reject an object
-- dropped at the bucket root.
create or replace function storage.foldername(name text)
returns text[]
language plpgsql
as $$
declare
  _parts text[];
begin
  select string_to_array(name, '/') into _parts;
  return _parts[1 : array_length(_parts, 1) - 1];
end
$$;

create or replace function storage.filename(name text)
returns text
language plpgsql
as $$
declare
  _parts text[];
begin
  select string_to_array(name, '/') into _parts;
  return _parts[array_length(_parts, 1)];
end
$$;
