# Capture protocol

This is the operational protocol the app enforces. Every number in it comes from
`tools/calibrate_quality.ts` run against real greenhouse frames and deliberately
degraded copies of them, and every number is implemented in
`app/src/quality/qualityGate.ts`. The measured table the calibrator produced is
in `tools/calibration_output.txt`; re-run the calibrator and replace that file
whenever a threshold moves.

`tools/check_schema.py` guards the one way the two can drift apart that nobody
would notice: it reads the three reject constants out of `qualityGate.ts` and the
three matching constants out of `tools/export_coco.py` and fails if the export's
are looser. That is a comparison of literals, not a simulation — it cannot tell
you the export applies the check at all, only that the numbers it applies are no
weaker than the app's.

## What is built, and what this document is describing

The build order was data layer and capture spec first, on the argument that
those are what decide whether the collected images are trainable at all; the UI
sits on top afterwards and can be changed cheaply. So this document describes the
protocol in full, but two parts of it are specification rather than shipped
behaviour, and each is flagged where it appears:

| Area | State |
| --- | --- |
| Postgres schema, RLS, sync RPCs | built (`supabase/migrations/`) |
| Offline store, outbox, sync engine | built and mutation-tested (`app/src/db`, `app/src/sync`) |
| Quality gate and its thresholds | built and calibrated (`app/src/quality`) |
| Geometry and measurement maths | built (`app/src/measure`) |
| COCO export and QC | built (`tools/export_coco.py`) |
| Scale settings and plant picker screens | built (`app/src/app`) |
| Capture screen, tap-to-measure UI | built and mutation-tested (`app/src/app`, `app/src/capture`, `app/src/measure`) |
| Foreshortening correction applied to a measurement | **not built** (see Tilt) |
| QR / datamatrix plant identification | **not built**, and deliberately deferred |

Everything the quality gate enforces is real and running today; anything
described as something the *grower* does is the specification the UI must meet.

## What the grower does

Hold the phone flat and point it straight down at the plant, roughly 30–40 cm
above the crown, so that the plant fills most of the frame. Put the crown — the
point the leaves radiate from — under the reticle. Wait for the focus indicator
before pressing the shutter. If the sun is on the bench, shade the plant with
your body; direct sun on a waxy Phalaenopsis leaf blows the highlights out and
the leaf edge disappears into white.

Select the plant from the list, or type its label code, *before* taking the
photograph. The app will not let a capture be saved without a plant attached,
because a measurement not tied to a plant identity cannot enter a growth series
and is therefore worthless as anything except a training image.

Then tap the emerging heart leaf. The app segments outward from the tap and
draws a polygon; drag its handles if the outline is wrong. Correcting it is not
a failure — the app records that the polygon was corrected, and the difference
between the tap and the final outline is the measurement of how much the
assisted segmentation is actually helping.

## What the app enforces, and why

All three metrics below were calibrated by `tools/calibrate_quality.ts`, which
imports the shipping gate module and degrades each of the three sample frames at
its native 4284×5712 resolution.

Degradation order matters, and in the direction that is easy to get backwards. A
real camera defocuses on the sensor, before any resampling. Blurring a frame that
has *already* been reduced to the 1024 px working width — with the same σ =
width/1000 rule, so it looks like the same experiment — makes the defocused
frames score 15, 16 and 18 instead of 32, 35 and 40, about 2.2× lower than the
same defocus really produces. The distortion is worst exactly where it does
damage, at the mildest blur, which is the case that fixes the threshold; by σ =
width/250 the two orders agree to within 10%, and by then the frame is
unusable either way. Taken at face value it makes the gap between a sharp frame
and a marginal one look twice as wide as it is, which invites a threshold high
enough to start rejecting photographs a grower would call fine.

**Focus.** Blur is scored as the variance of the Laplacian on the green channel,
after the frame is resampled to a fixed 1024 px working width. The resampling is
mandatory, not a performance shortcut: Laplacian variance scales with resolution,
so the threshold is meaningless on a native-resolution frame. It also has to
*average* when it downsamples; nearest-neighbour resampling carries a subset of
the original pixels through untouched, so a defocused frame keeps its
full-resolution neighbour contrast and scores as sharp.

As shot, the three frames scored 826, 993 and 1113. A Gaussian defocus of
σ = width/1000 — the gentlest blur tested, and about the softest a grower would
still consider a usable photograph — dropped them to 32, 35 and 40. At σ =
width/500 they fall to 5–6.

The reject threshold is 120. That is 6.9× below the softest sharp frame and 3.0×
above the sharpest mildly-defocused one. The margins are deliberately asymmetric:
a blur slightly milder than σ = width/1000 can pass. That is the intended failure
direction, because a marginally soft frame is still annotatable and a false
reject costs the grower a walk back to the bench.

**Glare.** The highlight fraction is the proportion of *leaf* pixels — not frame
pixels — that are clipped, measured on CIELAB L\*. Measuring it over the whole
frame would be dominated by the white bench and the aisle. As shot, the sample
frames sat at 0.013, 0.027 and 0.035; copies exposed up ×1.6 went to 0.36, 0.38
and 0.40 — an order of magnitude apart. Reject is 0.15, warn is 0.08.

This metric is not redundant with focus. Every overexposed copy scored *higher*
on blur than its own original (1257 vs 993, 1235 vs 826, 1366 vs 1113), because
clipping to white manufactures hard edges and a Laplacian rewards exactly that.
A gate that scored only sharpness would rate all three blown frames excellent.

**Framing.** Centre occupancy is the fraction of a central box that is leaf
tissue, and it is a weak check — weaker than originally assumed. Rolling each
test frame sideways by a third of its width moved it from 0.528 to 0.423, from
0.386 to 0.578, and from 0.476 to 0.382: erratically, in both directions, and in
no case below the 0.25 reject threshold. In a canopy this dense, whatever lands
in the centre box is still somebody's leaf.

So this metric catches one thing only: framing a gap, a path, or bare substrate.
It cannot tell you the *right* plant is under the reticle, and the roll test says
it cannot reliably tell you the plant is centred either. That is precisely why
plant identity comes from the label rather than being inferred from where the
camera was pointing — and why the QR/datamatrix rollout matters far more than any
improvement to this metric would.

**Tilt.** Device attitude is recorded on every capture, in `device_pitch_deg` and
`device_roll_deg`. Beyond 20° from vertical the capture is rejected; between 10°
and 20° it warns. Both of those are enforced today.

The correction itself is *not* yet applied. `foreshorteningFactor()` in
`app/src/measure/geometry.ts` implements 1/cos(tilt), clamped at the 20° reject
threshold, and is covered by tests — but nothing calls it, because the
measurement pipeline that would consume it is not built yet. It belongs at the
point where pixels become millimetres, alongside `pxToMm()`, not at capture time:
the stored `length_px` must stay the raw observation so a corrected series can be
recomputed if the correction is ever found to be wrong. Until it is wired up,
every millimetre figure the app produces is uncorrected and slightly short.

It matters because foreshortening is a *systematic* bias, not noise: it does not
average out over repeats. Worse, a young heart leaf stands more upright than a
mature one, so the bias shrinks as the leaf unfurls and therefore inflates the
apparent growth *rate* specifically — the very quantity the app exists to
measure. A 10° tilt is only a 1.5% length correction (1/cos 10° = 1.015), but a
drift from a habitual 15° to a habitual 5° across a growing season fabricates
3.1% of growth out of nothing (cos 5° / cos 15° = 1.031).

## Scale

Millimetres require a known px/mm. The app stores `scale_method` on every
capture because the error model differs per method, and mixing methods without
recording which is which makes the resulting rates uninterpretable.

A fiducial marker (an ArUco tag stuck to the pot rim) is the recommended primary
method. It is a known physical size in the same focal plane as the crown, it
degrades visibly rather than silently, and it works on any phone.

Depth-sensor scale is available on Pro iPhones but is weaker than it sounds. The
depth field locks onto the upper canopy while the heart leaf sits 2–4 cm below
it. At a 30 cm working distance that is a 6.7% scale error at 2 cm, rising to
13.3% at 4 cm — and biased in the same direction every time, so it behaves like
the tilt problem rather than like noise. The offset also shrinks as the rosette
fills out, which puts the error directly into the growth rate.

`px_per_mm` is nullable throughout, and `length_mm` in Postgres is a generated
column that is NULL whenever `px_per_mm` is. There is deliberately no fallback
value anywhere in the stack. An unscaled measurement that defaulted to some
plausible scale would produce a growth rate that looked entirely normal and meant
nothing, which is worse than no measurement at all.

## What is reported

Report **length**, not area. In the repeatability test on the sample frames the
length coefficient of variation was 17.6% and 18.8%, while area CV ran 31.2% to
44.0%. Taking the extremes of those two ranges, area is between 1.7× and 2.5×
noisier, because it depends on every boundary pixel rather than on two endpoints.

Both numbers are recorded; only length should drive decisions. And 18% is not
good enough to resolve a week of growth, which is the honest reason this app
collects training data rather than shipping the classical pipeline: the
tap-assisted measurement is the *labelling tool*, and the accuracy target is met
by the model it trains, not by the tool itself. See `FINDINGS.md`.

## Rejected frames are kept

A capture that fails the gate is still written to the database, with its metrics.
Rejected frames are the training data for a future "is this shot usable"
classifier, and throwing them away would mean collecting them again later. The
gate blocks a frame from becoming a *measurement*; it does not block it from
becoming a *record*.

## What reaches the training set

Only annotations that an agronomist has approved. A grower's polygon, drawn in an
aisle on a phone, is a perfectly good measurement and unsafe ground truth. The
`neighbour` and `unclear` leaf classes are collected but never exported as
positive examples. Splits in `tools/export_coco.py` are grouped by plant, not by
image: the same plant is photographed repeatedly over weeks and consecutive
captures are near-duplicates, so a random image split puts them on both sides of
the line and the validation score then measures memorisation rather than
generalisation.

## Checking this repository

```bash
python3 tools/check_schema.py            # migrations, RPCs, payloads, QC vs gate
python3 tools/export_coco.py --self-test # export QC against a synthetic dataset
cd app && npx tsc --noEmit && npx vitest run
cd tools/pg_harness && npm install && node --test  # the migrations, executed
python3 tools/mutate_data_layer.py       # do the data-layer tests actually fail?
python3 tools/mutate_rls.py              # do the policy and RPC tests actually fail?
```

The last two are easy to skip and shouldn't be. A green suite is
not evidence; it is evidence only if it goes red when the code is wrong.
`mutate_data_layer.py` reintroduces fifty-four specific bugs this project has had
or narrowly avoided, and requires the suite to catch every one. All fifty-four
are currently caught. Anything it reports as MISSED is a test that is decoration.
`mutate_rls.py` does the same for the fifty-seven ways the migrations could be
wrong; all fifty-seven are currently caught by the 116 tests in
`tools/pg_harness`, which execute the migrations against a real Postgres.

That harness is worth its setup cost for a specific reason: executing the SQL
found three bugs that reading it had not, in migrations that had been reviewed
line by line. `unique (name, version)` on `model_versions` was global, so two
tenants that both trained a model called heart-seg 1.0 collided and the second
could not save — with the conflicting row invisible to them, because it belonged
to someone else. And two upserts erased work on replay. `sync_capture` folded an
insert-time default into the value it then coalesced against, so a lost response
made the device re-send its original payload and write `scale_method = 'none'`
over a measured pot rim, while `px_per_mm` survived: the capture kept a
millimetre scale and denied having measured one. `sync_session` had no guard at
all, so the same lost response re-opened a round the grower had closed. None of
the three is reachable from the UI on a good network, and all three were sitting
under comments explaining why they could not happen.

The mutations divide into two kinds, and the second kind is the reason the file
exists. Some reintroduce bugs that *lose* a grower's work — the `insert or
replace` that cascaded away annotations, the non-atomic `commitUpload`, the
blocked set that was not seeded from `notReady()`, a `randomUUID` that throws at
the shutter. Those are loud: a measurement goes missing and somebody notices. The
rest reintroduce bugs that *keep* the work and scale it wrongly — a default pot
diameter substituted for one that was never set, batch and site precedence
reversed, `pxPerMmFromPotRim` reading its pixel argument as a radius, a frozen
scale that aliases the live settings object, two taps given an estimated width.
Those are silent. Nothing looks wrong; the millimetres are simply not the
plant's, and the error only surfaces weeks later as a growth curve that cannot be
reconciled with anything. A suite that could not tell the difference would be
worse than no suite, because it would license trusting the numbers.

Four footnotes worth keeping, because each one changed how a test is written.

Mutation 24 was originally a reordering of `parseMm` that turned out to be
provably identical on every input, and the harness duly reported it MISSED. An
equivalent mutant is a flaw in the mutation, not a gap in the tests; it was
replaced with one that genuinely changes behaviour rather than by adding a test to
chase it. Mutation 30 had the same defect — a spread placed where the explicit
keys overrode it — and was likewise rewritten rather than tested around.

Mutation 35 deletes the `endSession` call for a stale session. It survived
because the test asked `getOpenSession()` which session came back, and that query
is `where ended_at is null order by started_at desc limit 1` — it returns the
newest session whether or not the old one was ever closed. An abandoned row is
invisible to it. The test now asserts on the old row's `ended_at` and on the
outbox entry that tells the server the round finished.

Mutation 43 reads chunk lengths with signed shifts. It survived a
`/past the end/` assertion because the signed version *also* throws those words:
the pointer lands two billion bytes before the buffer, reads the undefined bytes
there as zeros, and crawls forward twelve at a time for some hundred and seventy
million iterations until it stumbles into real data and complains about a garbage
chunk. The test now names the chunk, and a second test bounds the elapsed time,
because the stall is itself the bug a grower would see.

Mutation 40 removes the clamp before `acos`. It could not be reached at all
through V8's `Math.hypot`, which is correctly rounded, so `|z| / mag` never
exceeds 1. But `Math.hypot` is implementation-approximated in the specification
and Hermes — the engine this ships on — carries no such guarantee, which is the
entire reason the clamp is there. The test supplies the sloppy `hypot` the clamp
defends against rather than pretending V8 can produce one.

To re-derive the thresholds you need the three original greenhouse frames:

```bash
npx tsx tools/calibrate_quality.ts IMG_2371.jpeg IMG_2372.jpeg IMG_2373.jpeg
npx tsx tools/calibrate_quality.ts --order-probe IMG_237{1,2,3}.jpeg
```
