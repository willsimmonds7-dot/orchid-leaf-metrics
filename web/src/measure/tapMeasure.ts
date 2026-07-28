/**
 * Turning taps into a measurement.
 *
 * Two separate things happen on the review screen and this module keeps them
 * apart, because they fail differently:
 *
 *   SCALE  — two taps across something of known physical size (the pot rim, or
 *            a printed tag) give px/mm. An error here is MULTIPLICATIVE: it
 *            scales every millimetre on the frame, and it looks entirely normal
 *            afterwards. Nothing in the data reveals it.
 *   LENGTH — taps along the heart leaf give pixels. An error here affects one
 *            measurement, is bounded by the size of the leaf, and shows up as an
 *            outlier in a series.
 *
 * The scale step therefore gets the sanity checks and the length step does not.
 * That asymmetry is deliberate: a length that looks wrong will be caught by the
 * next measurement of the same plant, while a scale that is wrong by a factor of
 * three produces a smooth, plausible, entirely fictional growth curve.
 *
 * ## Why there is no automatic rim detection here
 *
 * The Python prototype detects pot rims and it works (23-29 rims per frame,
 * self-consistent radii). None of that runs on a phone: it is OpenCV, and
 * porting it is a project rather than a screen. Two taps get the same number out
 * of the grower in about a second, with no false positives to review. When rim
 * detection does ship on device, it should propose the two points and let the
 * grower correct them — the annotation schema already records the original tap
 * separately from the final geometry precisely so that the correction distance
 * can be measured.
 *
 * ## Foreshortening is deliberately NOT applied
 *
 * `foreshorteningFactor()` exists and is correct, and it is not called here.
 * `length_px` is stored raw, and device pitch, roll and tilt are stored beside
 * it, which means the correction can be applied at analysis time and revised
 * later. Baking it into the stored pixel length would be irreversible, and the
 * correction is the part of this pipeline most likely to change: it currently
 * assumes the leaf lies in the horizontal plane, which a heart leaf standing
 * upright plainly does not.
 */

import { extents } from './geometry';
import type { Point } from '../types';

/**
 * Smallest tap separation that can be a real measurement rather than a stutter.
 *
 * In ORIGINAL image pixels, so it scales with the camera rather than with the
 * screen. Two taps this close together on a 4000 px frame span under half a
 * millimetre of leaf; treating that as a measurement would put a near-zero
 * length into a growth series, and a near-zero length is not an obvious outlier
 * — it reads as a plant that has just been repotted.
 */
export const MIN_TAP_SEPARATION_PX = 24;

/**
 * The band of implied frame widths a scale calibration must land in, in mm.
 *
 * A top-down orchid frame at 30-40 cm covers roughly 280-310 mm across, measured
 * on the three sample frames (FINDINGS.md). This band is far wider than that on
 * purpose: it is not a check that the grower framed the shot well, it is a check
 * that the two taps landed on the thing they were asked to tap. Tapping twice on
 * the same rim edge, or across two different pots, produces an implied frame
 * width off by an order of magnitude, and that is what this catches.
 *
 * What it does NOT catch is a centre-to-rim tap on a normally framed pot: half
 * the span, twice every millimetre, and an implied frame of ~600 mm that is
 * indistinguishable from a legitimately wider shot. No threshold can separate
 * the two. The only defence is the word "across" in the on-screen prompt, which
 * is why that wording is load-bearing and not copy.
 */
export const MIN_IMPLIED_FRAME_MM = 40;
export const MAX_IMPLIED_FRAME_MM = 3000;

export type ScaleTapProblem = 'taps_too_close' | 'implausible_scale' | 'no_known_size';

export type ScaleTapResult =
  | { ok: true; pxPerMm: number; spanPx: number; impliedFrameMm: number }
  | { ok: false; problem: ScaleTapProblem };

export function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/**
 * px/mm from two taps across an object of known physical size.
 *
 * `knownMm` is the pot's DIAMETER when calibrating on a rim, and the tag's side
 * length when calibrating on a fiducial. Both are the full span the grower is
 * asked to tap across, which is why one parameter serves both — and why the
 * prompt shown on screen must say "across", since a grower who taps centre-to-rim
 * halves the scale and doubles every measurement.
 */
export function scaleFromTaps(
  a: Point,
  b: Point,
  knownMm: number | null,
  image: { width: number; height: number },
): ScaleTapResult {
  if (knownMm === null || !isFinite(knownMm) || knownMm <= 0) {
    return { ok: false, problem: 'no_known_size' };
  }
  const spanPx = distance(a, b);
  if (!(spanPx >= MIN_TAP_SEPARATION_PX)) return { ok: false, problem: 'taps_too_close' };

  const pxPerMm = spanPx / knownMm;
  const impliedFrameMm = image.width / pxPerMm;
  if (
    !isFinite(impliedFrameMm) ||
    impliedFrameMm < MIN_IMPLIED_FRAME_MM ||
    impliedFrameMm > MAX_IMPLIED_FRAME_MM
  ) {
    return { ok: false, problem: 'implausible_scale' };
  }
  return { ok: true, pxPerMm, spanPx, impliedFrameMm };
}

export const SCALE_TAP_MESSAGES: Record<ScaleTapProblem, string> = {
  taps_too_close: 'Those two taps are almost on top of each other. Tap the two opposite edges.',
  implausible_scale:
    'That gives an impossible size for the frame. Check you tapped straight across the rim, not from the centre.',
  no_known_size: 'No physical size is configured for this plant, so pixels cannot be converted.',
};

export interface TapMeasurement {
  lengthPx: number;
  widthPx: number;
  areaPx: number;
  /** Null whenever px/mm is unknown. Never a fallback. */
  lengthMm: number | null;
  /** Whether the taps form a polygon a segmentation model could be trained on. */
  isOutline: boolean;
}

/**
 * Geometry from the grower's taps.
 *
 * Two taps mean a length and nothing else: `widthPx` and `areaPx` come back as
 * zero, and they are zero rather than estimated because there is genuinely no
 * information about them in two points. A width guessed from a typical
 * length-to-width ratio would be a number that varies smoothly, correlates with
 * length, and is entirely fabricated — the hardest kind of bad data to notice
 * downstream.
 *
 * Three or more taps are treated as an outline and go through `extents()`, the
 * same PCA path the prototype uses, so a tap-traced leaf and a model-predicted
 * mask are measured identically. `isOutline` is what tells the export whether
 * this annotation is a training label or only a measurement.
 */
export function measureFromTaps(points: Point[], pxPerMm: number | null): TapMeasurement | null {
  if (points.length < 2) return null;

  if (points.length === 2) {
    const lengthPx = distance(points[0], points[1]);
    if (lengthPx < MIN_TAP_SEPARATION_PX) return null;
    return { lengthPx, widthPx: 0, areaPx: 0, lengthMm: toMmOrNull(lengthPx, pxPerMm), isOutline: false };
  }

  const e = extents(points);
  if (e.lengthPx < MIN_TAP_SEPARATION_PX) return null;
  return {
    lengthPx: e.lengthPx,
    widthPx: e.widthPx,
    areaPx: e.areaPx,
    lengthMm: toMmOrNull(e.lengthPx, pxPerMm),
    isOutline: true,
  };
}

/**
 * Local rather than reusing geometry.toMm, because the guard has to be here.
 *
 * A px/mm of zero or a negative one would divide to Infinity or a negative
 * length, and both would be stored without complaint by a numeric column.
 */
function toMmOrNull(px: number, pxPerMm: number | null): number | null {
  if (pxPerMm === null || !isFinite(pxPerMm) || pxPerMm <= 0) return null;
  return px / pxPerMm;
}

/**
 * Minimum taps before an outline counts as a training label.
 *
 * Mirrors `QC["min_polygon_points"]` in tools/export_coco.py. The two must agree:
 * a grower who traces five points and is told the label is saved, when the
 * exporter will silently drop it, has been lied to by the interface. If that
 * constant moves, this moves with it.
 */
export const MIN_OUTLINE_POINTS = 6;
