-- Row level security.
--
-- Everything is scoped to the caller's organisation. The helper is marked
-- STABLE and SECURITY DEFINER so Postgres caches it per statement instead of
-- re-querying profiles for every row, which otherwise makes list queries on
-- captures very slow.

create or replace function auth_org_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select organisation_id from profiles where id = auth.uid()
$$;

create or replace function auth_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select role from profiles where id = auth.uid()
$$;

alter table organisations    enable row level security;
alter table profiles         enable row level security;
alter table sites            enable row level security;
alter table benches          enable row level security;
alter table batches          enable row level security;
alter table plants           enable row level security;
alter table capture_sessions enable row level security;
alter table captures         enable row level security;
alter table leaf_annotations enable row level security;
alter table measurements     enable row level security;
alter table model_versions   enable row level security;

create policy org_read on organisations
  for select using (id = auth_org_id());

create policy profile_self on profiles
  for select using (organisation_id = auth_org_id());

create policy sites_rw on sites
  for all using (organisation_id = auth_org_id())
  with check (organisation_id = auth_org_id());

create policy benches_rw on benches
  for all using (site_id in (select id from sites where organisation_id = auth_org_id()))
  with check (site_id in (select id from sites where organisation_id = auth_org_id()));

create policy batches_rw on batches
  for all using (site_id in (select id from sites where organisation_id = auth_org_id()))
  with check (site_id in (select id from sites where organisation_id = auth_org_id()));

create policy plants_rw on plants
  for all using (batch_id in (
      select b.id from batches b
      join sites s on s.id = b.site_id
      where s.organisation_id = auth_org_id()))
  with check (batch_id in (
      select b.id from batches b
      join sites s on s.id = b.site_id
      where s.organisation_id = auth_org_id()));

create policy sessions_rw on capture_sessions
  for all using (organisation_id = auth_org_id())
  with check (organisation_id = auth_org_id());

-- Both foreign keys are constrained, not just the one that establishes
-- ownership. Foreign key checks bypass RLS, so a policy that only constrains
-- session_id lets a caller attach a capture to ANOTHER organisation's plant.
-- The row stays unreadable by that org, so it is not a data leak — it is worse
-- than one. It silently corrupts their growth series with a plant that was
-- never photographed, and nothing in their tenancy shows where it came from.
--
-- sync_capture() also checks this, but that check only protects the RPC path.
-- `captures` is a table in an exposed schema, so PostgREST will happily accept
-- a direct insert; the policy is the boundary that actually holds.
create policy captures_rw on captures
  for all using (session_id in (
      select id from capture_sessions where organisation_id = auth_org_id()))
  with check (
    session_id in (
      select id from capture_sessions where organisation_id = auth_org_id())
    and plant_id in (
      select p.id from plants p
      join batches b on b.id = p.batch_id
      join sites s on s.id = b.site_id
      where s.organisation_id = auth_org_id()));

create policy annotations_rw on leaf_annotations
  for all using (capture_id in (
      select c.id from captures c
      join capture_sessions cs on cs.id = c.session_id
      where cs.organisation_id = auth_org_id()))
  with check (capture_id in (
      select c.id from captures c
      join capture_sessions cs on cs.id = c.session_id
      where cs.organisation_id = auth_org_id()));

-- Same reasoning as captures: plant_id alone left annotation_id unconstrained,
-- so a measurement could be hung off another organisation's annotation.
create policy measurements_rw on measurements
  for all using (plant_id in (
      select p.id from plants p
      join batches b on b.id = p.batch_id
      join sites s on s.id = b.site_id
      where s.organisation_id = auth_org_id()))
  with check (
    plant_id in (
      select p.id from plants p
      join batches b on b.id = p.batch_id
      join sites s on s.id = b.site_id
      where s.organisation_id = auth_org_id())
    and annotation_id in (
      select la.id from leaf_annotations la
      join captures c on c.id = la.capture_id
      join capture_sessions cs on cs.id = c.session_id
      where cs.organisation_id = auth_org_id()));

-- Only agronomists and admins may sign off a training label. Growers can
-- create and correct annotations but must not approve their own.
--
-- This is a TRIGGER, not a policy, and the distinction is the whole point.
-- Postgres ORs permissive policies of the same command together, so adding a
-- second permissive UPDATE policy alongside `annotations_rw` (which is FOR ALL)
-- could only ever widen access — it would have looked like a restriction and
-- done nothing. Marking it AS RESTRICTIVE would work but would then block
-- growers from every annotation update, including the ordinary polygon re-sync
-- they must be able to do. The requirement is column-level, so it needs a
-- column-level mechanism.
create or replace function guard_annotation_review()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text := coalesce(auth_role(), '');
  v_reviewer boolean := v_role in ('agronomist','admin');
begin
  -- INSERT is guarded too, and it has to be. Guarding only UPDATE leaves the
  -- approval gate wide open: sync_annotation() takes review_status straight
  -- from the device payload, so a grower's phone could create a row that is
  -- already 'approved' with reviewed_by NULL, and it would flow into the
  -- training set without any agronomist ever seeing it. Nothing downstream
  -- would notice, because 'approved' is exactly what the export filters on.
  if TG_OP = 'INSERT' then
    if new.review_status is distinct from 'unreviewed' and not v_reviewer then
      new.review_status := 'unreviewed';
    end if;
    if new.review_status is distinct from 'unreviewed' then
      new.reviewed_by := auth.uid();
      new.reviewed_at := now();
    else
      new.reviewed_by := null;
      new.reviewed_at := null;
    end if;
    return new;
  end if;

  if new.review_status is distinct from old.review_status and not v_reviewer then
    raise exception 'only an agronomist or admin may change review_status'
      using errcode = 'insufficient_privilege';
  end if;
  if new.review_status is distinct from old.review_status then
    new.reviewed_by := auth.uid();
    new.reviewed_at := now();
  end if;
  return new;
end;
$$;

-- A grower inserting 'approved' is silently downgraded rather than rejected.
-- Raising would be more honest, but the device cannot act on the error: the row
-- is already in its outbox and would retry forever. Downgrading keeps the
-- measurement and loses only the unauthorised claim, which is the right thing
-- to lose.
drop trigger if exists annotations_review_guard on leaf_annotations;
create trigger annotations_review_guard
  before insert or update on leaf_annotations
  for each row execute function guard_annotation_review();

-- Scoped to the organisation. `using (true)` exposed every tenant's model
-- metrics and notes to every authenticated user of every other tenant.
create policy models_read on model_versions
  for select using (organisation_id is null or organisation_id = auth_org_id());

-- ---------------------------------------------------------------- storage

insert into storage.buckets (id, name, public)
values ('captures', 'captures', false)
on conflict (id) do nothing;

-- Objects are keyed <organisation_id>/<session_id>/<client_uuid>.jpg so the
-- org can be authorised from the path prefix without a table lookup.
create policy "captures read own org"
  on storage.objects for select
  using (bucket_id = 'captures'
         and (storage.foldername(name))[1] = auth_org_id()::text);

create policy "captures insert own org"
  on storage.objects for insert
  with check (bucket_id = 'captures'
              and (storage.foldername(name))[1] = auth_org_id()::text);

-- UPDATE is required for the client's upsert-on-retry. Without it a retry after
-- a lost response fails with a permission error rather than harmlessly
-- overwriting — and since the object key is derived from the capture's
-- client_uuid, an overwrite is always byte-for-byte the same image.
--
-- The WITH CHECK below is defence in depth rather than the thing that stops an
-- object being moved into another organisation's folder, and it is worth being
-- clear about which. An UPDATE reads the row it is updating, so Postgres applies
-- the SELECT policy to it, and it applies that same SELECT policy to the row as
-- it will be after the update. `captures read own org` therefore already refuses
-- the move on its own — verified by mutation, not assumed: weakening this WITH
-- CHECK to `bucket_id = 'captures'` changes no observable behaviour while the
-- SELECT policy stands. What this policy uniquely decides is whether UPDATE is
-- permitted at all; delete it and the retry path breaks.
create policy "captures update own org"
  on storage.objects for update
  using (bucket_id = 'captures'
         and (storage.foldername(name))[1] = auth_org_id()::text)
  with check (bucket_id = 'captures'
              and (storage.foldername(name))[1] = auth_org_id()::text);
