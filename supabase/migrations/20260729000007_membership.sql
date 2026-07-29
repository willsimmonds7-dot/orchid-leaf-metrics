-- How a Supabase account becomes a member of an organisation.
--
-- Everything in this schema is gated on `auth_org_id()`, which reads
-- `profiles.organisation_id` for the caller. Until now nothing ever wrote that
-- row: the migrations build the tables, the RLS tests seed profiles as the
-- superuser, and a real signup through GoTrue therefore lands with a row in
-- `auth.users` and no profile at all. The app already handles that state
-- correctly — `orgIdFor` distinguishes "no profile" (PGRST116) from "could not
-- look", and the sign-in screen says to call an administrator rather than
-- claiming the account is broken — but "correctly" here means refusing every
-- user forever. Something has to do the write.
--
-- WHY NOT A TRIGGER THAT JUST JOINS EVERYONE TO THE ONE ORG
--
-- The obvious bootstrap for a single-tenant deployment is a trigger that puts
-- every new signup into whichever organisation exists. It works, and it is a
-- data breach waiting for the first person who finds the URL: Supabase projects
-- accept public signups by default, so that trigger makes "knows the hostname"
-- sufficient to read every plant, capture and measurement in the greenhouse.
-- Nothing in the app would look wrong. The org would simply acquire members.
--
-- Turning public signups off in the dashboard closes it, but as a setting in a
-- web console it is invisible from here, unversioned, and silently reversible
-- by anyone clicking through auth options a year from now. A schema that is
-- only safe while a checkbox stays ticked is not safe.
--
-- So membership is by invitation, and the trigger consumes one. An uninvited
-- signup gets an auth account and no profile, which is exactly the state the
-- app already refuses on. Public signups being left on costs nothing.

create table org_invitations (
  -- Lowercased on write, and the primary key: an email can be invited to one
  -- organisation at a time, and a second invitation replaces the first rather
  -- than creating an ambiguity the trigger would have to break arbitrarily.
  email            text primary key,
  organisation_id  uuid not null references organisations(id) on delete cascade,
  role             text not null default 'grower'
                   check (role in ('grower','agronomist','admin')),
  display_name     text,
  invited_by       uuid references auth.users(id) on delete set null,
  created_at       timestamptz not null default now(),

  -- Kept rather than deleted on use. An invitation is the audit record of how
  -- someone got access; deleting it on signup would leave no answer to "who let
  -- this account in", which is the question actually asked after an incident.
  consumed_at      timestamptz,
  consumed_by      uuid references auth.users(id) on delete set null,

  constraint email_is_lowercase check (email = lower(email))
);
create index on org_invitations (organisation_id);

alter table org_invitations enable row level security;

-- Admins only, and only their own organisation's invitations. A grower who
-- could write this table could invite themselves into another tenant.
create policy invitations_admin on org_invitations
  for all using (organisation_id = auth_org_id() and auth_role() = 'admin')
  with check (organisation_id = auth_org_id() and auth_role() = 'admin');

comment on table org_invitations is
  'Pre-authorised email addresses. handle_new_user() consumes a row here to '
  'create the profile that grants an account access to an organisation. No '
  'invitation means no profile, which every RLS policy reads as no access.';

-- ------------------------------------------------------------------ trigger

-- SECURITY DEFINER because it runs as the GoTrue role in the middle of a signup
-- transaction, which has no rights on `public` at all. `search_path` is pinned
-- for the usual reason: a definer function that resolves `profiles` through a
-- caller-controlled search_path resolves it to the caller's table.
create or replace function handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  inv org_invitations%rowtype;
begin
  -- Case-insensitively, because GoTrue preserves the case someone typed and an
  -- invitation written as `Anna@` would otherwise never match a signup as
  -- `anna@`. The table's own check constraint keeps the stored side lowercase
  -- so this comparison is against a normalised column, not a function on it.
  select * into inv from org_invitations
   where email = lower(new.email) and consumed_at is null;

  -- No invitation is not an error. Raising here would fail the whole signup
  -- transaction and GoTrue would report it as a server fault, which tells an
  -- uninvited person nothing and an invited person with a typo'd address
  -- something actively misleading. Letting the account exist without a profile
  -- lands them on the app's existing "your account is not linked to an
  -- organisation" path, which is the true statement.
  if not found then
    return new;
  end if;

  insert into profiles (id, organisation_id, display_name, role)
  values (new.id, inv.organisation_id,
          coalesce(inv.display_name, split_part(new.email, '@', 1)),
          inv.role)
  on conflict (id) do nothing;

  update org_invitations
     set consumed_at = now(), consumed_by = new.id
   where email = inv.email;

  return new;
end;
$$;

comment on function handle_new_user is
  'Creates the profile row for an invited signup. Silently does nothing for an '
  'uninvited one — the account then has no organisation and reads nothing.';

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();

-- ---------------------------------------------------------------- revocation

-- Deleting a profile is the revocation, and it is deliberately not a delete of
-- the auth account: the account may own rows through `operator_id` and
-- `invited_by`, and cascading those away turns "Anna left" into "these captures
-- were taken by nobody". Without a profile the account signs in and sees an
-- empty app, which is the intended end state.
create policy profile_admin_manage on profiles
  for all using (organisation_id = auth_org_id() and auth_role() = 'admin')
  with check (organisation_id = auth_org_id() and auth_role() = 'admin');
