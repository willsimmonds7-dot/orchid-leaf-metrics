-- Scale settings — pot diameter and scale method as grower-editable configuration.
--
-- Until now `POT_DIAMETER_MM` was a hardcoded placeholder in the prototype
-- (`prototype/orchid_pipeline.py:17`), which is the single largest unlabelled
-- assumption in the millimetre path: a wrong pot diameter does not produce a
-- wrong-looking answer, it produces a perfectly normal-looking growth curve
-- scaled by a constant nobody wrote down. This migration makes it data.
--
-- WHY EDITING THESE SETTINGS IS SAFE, AND THE ONE CASE WHERE IT IS NOT
--
-- Scale is resolved at capture time and frozen into `captures.px_per_mm`. These
-- settings are therefore an INPUT to future captures, not a lens over past ones:
-- correcting a pot diameter next season does not silently re-scale a series
-- already recorded. That is the whole reason `px_per_mm` is stored per capture
-- rather than derived on read.
--
-- The case it does not cover is a diameter that was wrong at the time. Those
-- captures are wrong on disk, and the fix is a backfill that recomputes
-- `px_per_mm` for an explicit set of captures — not an edit here. `length_px` is
-- kept raw precisely so that backfill is possible.

-- ---------------------------------------------------------------- batch level

-- The batch is the unit of truth. A batch is potted at one size, and a pot-up
-- mid-cycle creates a new batch rather than mutating this value — which is what
-- makes per-batch the only scope that survives a pot-up without corrupting the
-- measurements taken either side of it.
alter table batches
  add column pot_diameter_mm numeric(6,2)
    check (pot_diameter_mm > 0);

comment on column batches.pot_diameter_mm is
  'Outer rim diameter of the pots in this batch, mm. NULL means fall back to '
  'sites.default_pot_diameter_mm; NULL at both levels means no pot_rim scale is '
  'available and px_per_mm must stay NULL.';

-- ----------------------------------------------------------------- site level

alter table sites
  add column default_pot_diameter_mm numeric(6,2)
    check (default_pot_diameter_mm > 0),

  -- Which scale reference this site is set up for. Same vocabulary as
  -- `captures.scale_method`, deliberately: the capture records what was actually
  -- used, this records what was configured, and the two being comparable is how
  -- a misconfigured site is detected after the fact.
  add column scale_method text not null default 'none'
    check (scale_method in
           ('fiducial','pot_rim','depth_sensor','fixed_rig','manual','none')),

  -- Printed side length of the ArUco tag, mm. Measure the printed tag with a
  -- caliper rather than trusting the PDF: printer scaling of a few percent goes
  -- straight into every measurement as a constant bias.
  add column fiducial_size_mm numeric(6,2)
    check (fiducial_size_mm > 0);

-- A site set to 'fiducial' with no tag size configured would pass every check in
-- the app and then produce NULL px/mm on every capture, which reads as "the
-- camera failed" rather than "the site is misconfigured". Refuse the state.
alter table sites
  add constraint sites_fiducial_needs_size
    check (scale_method <> 'fiducial' or fiducial_size_mm is not null);

-- There is deliberately NO equivalent constraint for scale_method = 'pot_rim'.
-- The diameter that method needs may live on the batch, which this table cannot
-- see, so a site-level check would reject valid configurations. That case is
-- resolved per plant in v_plant_scale below and, when unresolvable, yields NULL
-- rather than an error or a default.

-- --------------------------------------------------- removing the third source

-- `benches.pot_diameter_mm` shipped in the initial schema and is read by
-- nothing. Leaving it would give pot diameter three possible homes with no
-- defined precedence between them, which is exactly how a scale bug becomes
-- untraceable — two of the three would drift and the app would keep answering.
--
-- `pot_pitch_mm` stays. Pitch is genuinely bench geometry (the spacing of the
-- lattice, not the size of a pot), it answers a different question, and it is
-- the independent cross-check on a scale derived from rim diameter.
alter table benches drop column pot_diameter_mm;

-- ------------------------------------------------------------ effective scale

-- Resolution in one place, so the app cannot implement the precedence rule
-- slightly differently from the export or the analysis.
--
-- `pot_diameter_source` is not decoration. When a millimetre figure is later
-- found to be wrong, the first question is which number produced it, and
-- 'batch' / 'site' / NULL answers it without re-deriving anything.
--
-- security_invoker for the reason spelled out on v_plant_growth: a view in
-- `public` is exposed by PostgREST and would otherwise run with the owner's
-- RLS-bypassing rights.
create view v_plant_scale with (security_invoker = true) as
select
  p.id            as plant_id,
  p.code          as plant_code,
  b.id            as batch_id,
  s.id            as site_id,
  coalesce(b.pot_diameter_mm, s.default_pot_diameter_mm) as pot_diameter_mm,
  case
    when b.pot_diameter_mm is not null          then 'batch'
    when s.default_pot_diameter_mm is not null  then 'site'
    else null
  end             as pot_diameter_source,
  s.scale_method,
  s.fiducial_size_mm,
  -- Whether the site's configured method can actually be satisfied for this
  -- plant. False means the app should refuse to report millimetres, not that it
  -- should pick something plausible.
  case s.scale_method
    when 'pot_rim'  then coalesce(b.pot_diameter_mm, s.default_pot_diameter_mm) is not null
    when 'fiducial' then s.fiducial_size_mm is not null
    when 'none'     then false
    else true
  end             as scale_resolvable
from plants p
join batches b on b.id = p.batch_id
join sites   s on s.id = b.site_id;

comment on view v_plant_scale is
  'Effective scale configuration per plant: batch pot diameter over site '
  'default over nothing. Never substitutes a value; an unresolvable scale '
  'surfaces as NULL diameter and scale_resolvable = false.';
