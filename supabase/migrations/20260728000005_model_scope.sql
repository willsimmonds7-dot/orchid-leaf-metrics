-- Scope the model_versions uniqueness to the organisation.
--
-- `unique (name, version)` was global. Two tenants both training a model they
-- call heart-seg 1.0 — which is the obvious name for the only model this system
-- produces — collide, and the second one cannot save. That is a tenancy bug
-- wearing a constraint's clothes, and RLS makes it worse rather than better:
-- the conflicting row belongs to another organisation and is invisible to the
-- caller, so the failure is a unique violation naming a row the user cannot
-- see, about a name nobody in their organisation has used. It is also a small
-- leak on its own — probing names and reading which ones are refused tells you
-- what another tenant has trained.
--
-- NULLS NOT DISTINCT is the part that needs care. organisation_id is nullable
-- because a shared baseline model belongs to no tenant, and under the default
-- NULLS DISTINCT two rows with a null organisation never conflict — so the
-- shared models, the one set every tenant can see, would be the only ones with
-- no uniqueness at all. Requires Postgres 15; Supabase is well past that.

alter table model_versions drop constraint if exists model_versions_name_version_key;

alter table model_versions
  add constraint model_versions_org_name_version_key
  unique nulls not distinct (organisation_id, name, version);
