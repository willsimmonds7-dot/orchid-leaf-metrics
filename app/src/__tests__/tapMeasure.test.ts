/**
 * Tap-to-measure tests.
 *
 * The asymmetry in tapMeasure.ts is what these tests are shaped around. A scale
 * error is multiplicative, invisible, and permanent; a length error affects one
 * row and shows up as an outlier. So the scale half gets the adversarial cases
 * — centre-to-rim instead of rim-to-rim, a double tap, a zero diameter — and the
 * length half is checked mostly for what it refuses to invent.
 *
 * The one assertion here that is easy to delete and expensive to lose: two taps
 * must produce widthPx and areaPx of exactly zero. A width estimated from a
 * typical length-to-width ratio would vary smoothly, correlate with length, look
 * entirely reasonable in a chart, and be fabricated.
 */

import { describe, it, expect } from 'vitest';
import {
  distance,
  scaleFromTaps,
  measureFromTaps,
  MIN_TAP_SEPARATION_PX,
  MIN_IMPLIED_FRAME_MM,
  MAX_IMPLIED_FRAME_MM,
  MIN_OUTLINE_POINTS,
  SCALE_TAP_MESSAGES,
} from '../measure/tapMeasure';
import type { Point } from '../types';

const FRAME = { width: 4284, height: 5712 };
const p = (x: number, y: number): Point => ({ x, y });

describe('distance', () => {
  it('is the Euclidean distance', () => {
    expect(distance(p(0, 0), p(3, 4))).toBe(5);
  });

  it('is symmetric', () => {
    expect(distance(p(10, 20), p(40, 60))).toBe(distance(p(40, 60), p(10, 20)));
  });
});

describe('scaleFromTaps', () => {
  it('divides the tapped span by the known physical size', () => {
    // A 120 mm pot spanning 1200 px is 10 px/mm, and the frame is then 428.4 mm
    // across.
    const r = scaleFromTaps(p(1000, 2000), p(2200, 2000), 120, FRAME);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.pxPerMm).toBeCloseTo(10, 9);
      expect(r.spanPx).toBeCloseTo(1200, 9);
      expect(r.impliedFrameMm).toBeCloseTo(428.4, 6);
    }
  });

  it('measures the span diagonally, not along an axis', () => {
    const r = scaleFromTaps(p(0, 0), p(900, 1200), 150, FRAME);
    if (r.ok) expect(r.spanPx).toBeCloseTo(1500, 9);
  });

  it('rejects two taps in nearly the same place', () => {
    const r = scaleFromTaps(p(2000, 2000), p(2010, 2005), 120, FRAME);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toBe('taps_too_close');
  });

  it('accepts a span exactly at the minimum separation', () => {
    // The boundary is inclusive. A test that only probed well inside it would
    // pass against a `>` and a `>=` alike. 1.5 mm keeps the implied frame at
    // 268 mm, so this probes the separation rule and nothing else.
    const r = scaleFromTaps(p(0, 0), p(MIN_TAP_SEPARATION_PX, 0), 1.5, FRAME);
    expect(r.ok).toBe(true);
  });

  it('rejects a span one pixel under the minimum', () => {
    const r = scaleFromTaps(p(0, 0), p(MIN_TAP_SEPARATION_PX - 1, 0), 1.5, FRAME);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toBe('taps_too_close');
  });

  it('does NOT catch a centre-to-rim tap on a normally framed pot', () => {
    // Recorded because it is a real limitation, not an oversight. A 120 mm pot
    // spans ~1714 px in a 300 mm frame; tapping centre-to-rim gives 857 px,
    // 7.14 px/mm, an implied frame of 600 mm — comfortably inside the band, and
    // every millimetre afterwards is doubled.
    //
    // Widening the check to catch it is not available: 600 mm is a perfectly
    // possible frame for a wider shot, so any threshold tight enough to reject
    // this would reject legitimate captures. The defence is therefore the word
    // "across" in the on-screen prompt, and if that wording is ever softened,
    // nothing downstream will notice. The band catches gross errors — tapping
    // the same rim edge twice, or across two different pots — not this one.
    const r = scaleFromTaps(p(2000, 2000), p(2857, 2000), 120, FRAME);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.impliedFrameMm).toBeCloseTo(600, 0);
  });

  it('rejects a calibration implying an absurdly wide frame', () => {
    // Two taps 30 px apart called a 120 mm pot: 0.25 px/mm, a 17-metre frame.
    const r = scaleFromTaps(p(0, 0), p(30, 0), 120, FRAME);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toBe('implausible_scale');
  });

  it('rejects a calibration implying an absurdly narrow frame', () => {
    // The whole frame tapped across and called a 2 mm object.
    const r = scaleFromTaps(p(0, 0), p(4000, 0), 2, FRAME);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toBe('implausible_scale');
  });

  it('accepts a real top-down orchid frame comfortably', () => {
    // ~300 mm across at 30-40 cm, per FINDINGS.md. The band is far wider than
    // this on purpose: it checks that the taps landed on the right thing, not
    // that the grower framed the shot well.
    const r = scaleFromTaps(p(1200, 2800), p(2914, 2800), 120, FRAME);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.impliedFrameMm).toBeGreaterThan(280);
      expect(r.impliedFrameMm).toBeLessThan(310);
    }
  });

  it('leaves a wide margin either side of a real frame', () => {
    expect(MIN_IMPLIED_FRAME_MM).toBeLessThan(280);
    expect(MAX_IMPLIED_FRAME_MM).toBeGreaterThan(310);
  });

  it('refuses when no physical size is configured', () => {
    const r = scaleFromTaps(p(1000, 2000), p(2200, 2000), null, FRAME);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toBe('no_known_size');
  });

  it('refuses a zero or negative known size instead of dividing by it', () => {
    // 120 px / 0 mm is Infinity, which a numeric column stores without complaint.
    for (const mm of [0, -120, Number.NaN]) {
      const r = scaleFromTaps(p(1000, 2000), p(2200, 2000), mm, FRAME);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.problem).toBe('no_known_size');
    }
  });

  it('has a message for every problem it can report', () => {
    for (const k of ['taps_too_close', 'implausible_scale', 'no_known_size'] as const) {
      expect(SCALE_TAP_MESSAGES[k]).toBeTruthy();
    }
  });

  it('tells the grower what to do about a centre-to-rim tap', () => {
    expect(SCALE_TAP_MESSAGES.implausible_scale).toMatch(/across|centre/i);
  });
});

describe('measureFromTaps — two taps', () => {
  it('returns the length and nothing else', () => {
    const m = measureFromTaps([p(1000, 1000), p(1000, 1300)], 10);
    expect(m?.lengthPx).toBeCloseTo(300, 9);
    expect(m?.lengthMm).toBeCloseTo(30, 9);
    expect(m?.isOutline).toBe(false);
  });

  it('reports width and area as exactly zero, not estimated', () => {
    // There is genuinely no information about width in two points. A ratio-based
    // guess would be the hardest kind of bad data to notice downstream.
    const m = measureFromTaps([p(1000, 1000), p(1000, 1300)], 10);
    expect(m?.widthPx).toBe(0);
    expect(m?.areaPx).toBe(0);
  });

  it('is not a training label', () => {
    const m = measureFromTaps([p(1000, 1000), p(1000, 1300)], 10);
    expect(m?.isOutline).toBe(false);
  });

  it('refuses a stutter tap rather than recording a near-zero leaf', () => {
    // A near-zero length is not an obvious outlier — it reads as a plant that
    // has just been repotted.
    expect(measureFromTaps([p(1000, 1000), p(1005, 1002)], 10)).toBeNull();
  });

  it('returns null for fewer than two taps', () => {
    expect(measureFromTaps([], 10)).toBeNull();
    expect(measureFromTaps([p(1000, 1000)], 10)).toBeNull();
  });
});

describe('measureFromTaps — outlines', () => {
  const square: Point[] = [p(1000, 1000), p(1400, 1000), p(1400, 1200), p(1000, 1200)];

  it('treats three or more taps as an outline', () => {
    const m = measureFromTaps(square, null);
    expect(m?.isOutline).toBe(true);
  });

  it('measures the long axis by PCA, matching the prototype', () => {
    const m = measureFromTaps(square, null);
    expect(m?.lengthPx).toBeCloseTo(400, 6);
    expect(m?.widthPx).toBeCloseTo(200, 6);
  });

  it('gives a non-zero area for an outline', () => {
    const m = measureFromTaps(square, null);
    expect(m?.areaPx).toBeGreaterThan(0);
  });

  it('is orientation-invariant — a rotated leaf is the same leaf', () => {
    const t = rad(37);
    const rotated = square.map((q) => ({
      x: q.x * Math.cos(t) - q.y * Math.sin(t),
      y: q.x * Math.sin(t) + q.y * Math.cos(t),
    }));
    const a = measureFromTaps(square, null);
    const b = measureFromTaps(rotated, null);
    expect(b?.lengthPx).toBeCloseTo(a?.lengthPx as number, 6);
    expect(b?.widthPx).toBeCloseTo(a?.widthPx as number, 6);
  });
});

describe('measureFromTaps — millimetres', () => {
  it('returns null millimetres when px/mm is unknown', () => {
    // Never a fallback. The pixels are kept and the millimetres are recoverable
    // once the diameter is entered.
    const m = measureFromTaps([p(1000, 1000), p(1000, 1300)], null);
    expect(m?.lengthPx).toBeCloseTo(300, 9);
    expect(m?.lengthMm).toBeNull();
  });

  it('returns null millimetres for a zero, negative or non-finite px/mm', () => {
    // Each of these divides to Infinity, a negative length, or NaN, and a
    // numeric column would store all three without complaint.
    for (const s of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      const m = measureFromTaps([p(1000, 1000), p(1000, 1300)], s);
      expect(m?.lengthMm).toBeNull();
    }
  });

  it('does not apply a foreshortening correction', () => {
    // length_px is stored raw with pitch, roll and tilt beside it, so the
    // correction can be applied at analysis time and revised. Baking it in
    // would be irreversible, and it is the part of the pipeline most likely to
    // change.
    const m = measureFromTaps([p(0, 0), p(0, 300)], 10);
    expect(m?.lengthPx).toBe(300);
  });
});

describe('MIN_OUTLINE_POINTS', () => {
  it('matches the exporter, so the UI cannot promise a label that gets dropped', () => {
    // Mirrors QC["min_polygon_points"] in tools/export_coco.py. If that moves,
    // this moves with it — a grower told their trace was saved, when the export
    // will silently drop it, has been lied to by the interface.
    expect(MIN_OUTLINE_POINTS).toBe(6);
  });

  it('is above the threshold at which taps start counting as an outline', () => {
    // An outline (3+ taps) and a training label (6+) are different things, and
    // conflating them is what this gap prevents.
    expect(MIN_OUTLINE_POINTS).toBeGreaterThan(3);
  });
});

function rad(d: number) {
  return (d * Math.PI) / 180;
}
