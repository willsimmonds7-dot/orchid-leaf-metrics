# Orchid heart-leaf measurement — prototype findings

Built and tested against the three sample images (IMG_2371/2372/2373, 4284×5712).
Code in `prototype/`, annotated overlays in `prototype/output/`.

All figures below were re-run against the images before writing. One was later found to be
right in value and wrong in units — the luminance range at the end of this file was quoted
in OpenCV's rescaled 8-bit L rather than true L\*, which matters because the app's threshold
is in true L\*. It is corrected there, and the units of every other colour figure are stated
explicitly for the same reason.

## Summary

The colour work is solid — leaf tissue separates cleanly from bark, pot rims and yellow
labels. The blocker is instance separation: the heart leaf cannot be reliably cut away from
the mature leaves it touches, because the boundary is largely absent from the pixels.

The measured repeatability is the number that matters. Moving the measurement seed over a
grid spanning ±1.5% of frame width horizontally and ±1.2% of frame height vertically — so up
to ~2.2% of frame width at the corners — changes reported heart-leaf length by 17.6% and
18.8% (coefficient of variation, the two images with a clear heart leaf) and area by 31% to
44%. A heart leaf does not grow that much in a week, so measurement noise currently exceeds
the growth signal.

## What works

Leaf tissue is reliably isolated using CIELAB `a*` plus a hue gate. Measured distributions:
leaf tissue `a*` roughly −12 to −23 (median −16), bark +5 to +10, pot rims effectively
achromatic at `a*` ≈ 0. These are true CIELAB `a*`, which is what `A_STAR_MAX = -10` in
`app/src/quality/qualityGate.ts` is on — the app's leaf mask and this prototype agree.

Yellow labels are the trap. Under excess-green (2G−R−B) they score ~137–143 against ~70 for
leaf tissue — labels look *more* like foliage than foliage does, so any ExG-based mask will
misclassify them. They separate cleanly on `b*` (+74 to +76 versus +18 to +39 for leaves)
combined with hue (26–27 versus 40–41, in OpenCV's 0–179 half-degree units, so 52–54° versus
80–82°: yellow against green). Read as whole degrees those hue numbers would both look
orange and the separation would make no sense. Worth knowing before anyone reaches for ExG.

Measuring a leaf blob by PCA extent rather than an ellipse fit is the right call; it stays
sensible on a cupped or asymmetric heart leaf.

## What does not work, and why

**Instance separation.** Panel 2 of `output/final_IMG_2373.png` is the clearest evidence:
the heart leaf and the two mature leaves above and below it form a single connected region.
There is no colour boundary because they are the same green, and no shadow seam because the
heart leaf lies flat against the leaf behind it. Watershed on a distance transform then
either absorbs the heart leaf into a neighbour or, seeded aggressively, shatters every mature
leaf along its own midrib. I cut only on dark grooves via black-tophat, specifically to avoid
firing on midribs, and seeded from local maxima with a prominence floor rather than a global
threshold. Both are the right techniques and neither resolves it, because the boundary is
genuinely not present.

**Seed-consensus does not rescue it.** Segmenting from nine jittered seeds and keeping pixels
most runs agree on changed length CV from 17.6% to 16.9% on IMG_2373 and made it *worse* on
IMG_2371, 18.8% to 21.2%. Area CV worsened on both. The seeds share the same weak boundary
evidence, so their errors are correlated and voting buys nothing. Worth recording before
someone proposes it again.

**Scale recovery is unvalidated rather than proven wrong** — an important distinction.
Detecting all pot rims (23–29 per frame) and taking the median radius yields an implied frame
width of 277, 285 and 311 mm across the three images. That is self-consistent and physically
plausible for a portrait phone frame at ~30 cm, and the detected radii do match the visible
rims. But it rests entirely on `POT_DIAMETER_MM`, which in this prototype is still a
placeholder — so every millimetre figure *here* is indicative only until you supply the real
pot spec and check it against a caliper.

The app does not inherit that placeholder. Pot diameter is entered per batch with a site-wide
fallback (`app/src/app/settings.tsx`), resolved through `resolveScale()`, and when neither
level has a value the result is null with a stated reason rather than a substituted default —
the capture is still recorded, in pixels, and simply carries no millimetre figure. The
prototype's habit of scaling by a constant is the specific failure that design exists to
prevent.

The bench-lattice autocorrelation, which I tried on the theory that pot pitch is a frame-wide
periodic signal robust to individual rims being occluded, does not produce a usable estimate:
on all three images the peak lands on the first search bin (96 px, the 0.06·width cut-off)
rather than an interior maximum, so it is reporting the search boundary, not a lattice.

EXIF is fully stripped from the files — no focal length is available as a fallback.

## Three things worth reconsidering in the plan

**"Detect each leaf and use the smallest" is unsafe as stated.** In these frames the smallest
leaf is frequently a partially-occluded leaf belonging to a *neighbouring* plant. The rule has
to be "smallest leaf whose base attaches to the centre plant's crown", which needs crown
detection and leaf-to-crown association, not just leaf detection. I implemented this — leaf
major axes converge on the crown, solved as a weighted least-squares line intersection, in
`orchid_pipeline.find_crown` — but it is only as good as the instance masks feeding it.

**Depth sensing is a weaker scale reference than a fiducial.** This argument is physical, not
based on the measurements above. ARKit or LiDAR returns distance to a surface, and the surface
it locks onto is the upper canopy. The heart leaf sits at the bottom of the rosette, typically
2–4 cm below. At a 30 cm working distance that is a 6.7% scale error at 2 cm and 13.3% at
4 cm, applied to every measurement, and it is a *biased* error that changes as the plant
grows rather than averaging out over repeats. LiDAR is also
Pro-only. A printed ArUco tag clipped to the pot rim costs nothing, works on every handset,
sits at roughly the right height, and additionally recovers camera pose so tilt can be
corrected. I would use the tag as primary and depth as a cross-check.

**Foreshortening is a systematic bias, not noise.** An emerging heart leaf is cupped and
angled, so its top-down projected length understates true length. The understatement shrinks
as the leaf unfurls. A plant will therefore appear to grow faster than it does, purely as a
projection artefact, and the artefact is largest exactly when the leaf is smallest — so it
biases growth *rates* specifically. Camera pose from a fiducial allows partial correction;
two-angle capture would correct it properly.

Also: report length, not area. Length CV was 17.6% and 18.8%; area CV ran 31.2% to 44.0%.
Across the extremes of those two ranges area is 1.7× to 2.5× noisier, because area depends
on every boundary pixel while length depends on two endpoints.

## Recommended path

Classical CV is the wrong tool for the segmentation step. I could keep tuning until these
three images looked good, but with n=3 and no ground-truth measurements that would produce a
misleadingly good demo rather than a working product. The boundary between a heart leaf and
the leaf behind it is recoverable from shape and context priors — which is what a learned
instance-segmentation model provides and hand-written heuristics cannot.

Ship v1 as tap-to-measure with draggable end handles: the grower taps the heart leaf and
corrects the endpoints. This is honest about what is automatable today, already removes ruler
and transcription error, and every measurement produces a labelled example. A few hundred
plants measured is a training set. Pair it with a capture-quality gate that rejects blurred,
off-centre or badly occluded frames before saving.

Then train instance segmentation (YOLOv8-seg or Mask R-CNN) on roughly 500–1500 labelled
crowns and export to Core ML for on-device inference, which is the right call for greenhouse
connectivity. Validate against caliper measurements on a held-out set before trusting any
growth rate — you need a true error bar and do not have one yet.

Two protocol notes. In all three samples the "not covered by neighbouring leaves" condition is
violated; at this planting density it may not be achievable without physically moving plants
at measurement time, so decide whether that is acceptable operationally. And leaf luminance
spans L\* 24 to 85 within single frames — the waxy surface is blowing out under direct light.
A diffuser, or guidance to avoid direct sun, will stabilise every downstream stage.

(Those are true CIELAB L\*, on 0–100. The prototype measured them with OpenCV, whose Lab
channel is L\* rescaled to 0–255, and the raw readings were 61 and 216. Worth stating in the
real units, because the app's `HIGHLIGHT_L = 92` is on the 0–100 scale: read as 8-bit it
would look like a threshold near mid-grey rather than one just short of clipping.)

## Running it

```bash
pip install opencv-python numpy scipy scikit-image
cd prototype
python render_final.py    # overlays + repeatability figures -> output/
python sweep2.py          # repeatability numbers
python scale_lattice.py   # scale-recovery diagnostics
```

Set `POT_DIAMETER_MM` in `orchid_pipeline.py` and `POT_PITCH_MM` in `scale_lattice.py` to your
actual bench specs before reading any millimetre output.
