/**
 * Geometry tests.
 *
 * The invariants that matter are rotation-invariance of length (a leaf does not
 * grow when the grower turns the phone) and refusal to fabricate millimetres
 * when there is no scale.
 */

import { describe, expect, it } from 'vitest';
import {
  extents,
  foreshorteningFactor,
  imageToScreen,
  polygonArea,
  polygonCentroid,
  principalAxis,
  screenToImage,
  toMm,
} from '../measure/geometry';
import type { Point } from '../types';

/** Ellipse sampled as a polygon: a serviceable stand-in for a leaf blade. */
function ellipse(cx: number, cy: number, a: number, b: number, rotDeg = 0, n = 64): Point[] {
  const r = (rotDeg * Math.PI) / 180;
  const pts: Point[] = [];
  for (let i = 0; i < n; i++) {
    const t = (2 * Math.PI * i) / n;
    const x = a * Math.cos(t);
    const y = b * Math.sin(t);
    pts.push({
      x: cx + x * Math.cos(r) - y * Math.sin(r),
      y: cy + x * Math.sin(r) + y * Math.cos(r),
    });
  }
  return pts;
}

describe('polygonArea', () => {
  it('measures a unit square', () => {
    expect(
      polygonArea([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
        { x: 0, y: 10 },
      ]),
    ).toBe(100);
  });

  it('is independent of winding order', () => {
    const sq = [
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 4, y: 4 },
      { x: 0, y: 4 },
    ];
    expect(polygonArea(sq)).toBe(polygonArea([...sq].reverse()));
  });

  it('approximates an ellipse', () => {
    const a = polygonArea(ellipse(0, 0, 100, 40, 0, 512));
    expect(a).toBeCloseTo(Math.PI * 100 * 40, -1);
  });

  it('returns zero for degenerate input', () => {
    expect(polygonArea([])).toBe(0);
    expect(polygonArea([{ x: 1, y: 1 }, { x: 2, y: 2 }])).toBe(0);
  });
});

describe('polygonCentroid', () => {
  it('finds the centre of an ellipse', () => {
    const c = polygonCentroid(ellipse(300, 700, 90, 30, 25));
    expect(c.x).toBeCloseTo(300, 1);
    expect(c.y).toBeCloseTo(700, 1);
  });

  it('is area-weighted, so extra vertices along one edge do not drag it', () => {
    const square = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ];
    // Same shape, but the bottom edge is finely subdivided the way a traced
    // leaf tip is. A vertex-mean centroid would move; an area centroid must not.
    const dense: Point[] = [];
    for (let x = 0; x <= 100; x += 2) dense.push({ x, y: 0 });
    dense.push({ x: 100, y: 100 }, { x: 0, y: 100 });

    const a = polygonCentroid(square);
    const b = polygonCentroid(dense);
    expect(b.x).toBeCloseTo(a.x, 6);
    expect(b.y).toBeCloseTo(a.y, 6);
  });

  it('handles a degenerate zero-area polygon without NaN', () => {
    const c = polygonCentroid([
      { x: 0, y: 0 },
      { x: 5, y: 5 },
      { x: 10, y: 10 },
    ]);
    expect(Number.isFinite(c.x)).toBe(true);
    expect(Number.isFinite(c.y)).toBe(true);
  });
});

describe('principalAxis', () => {
  it('finds the long axis of a horizontal leaf', () => {
    const poly = ellipse(0, 0, 100, 20);
    const ax = principalAxis(poly, polygonCentroid(poly));
    expect(Math.abs(ax.x)).toBeCloseTo(1, 2);
    expect(Math.abs(ax.y)).toBeCloseTo(0, 2);
  });

  it('follows a rotated leaf', () => {
    const poly = ellipse(0, 0, 100, 20, 30);
    const ax = principalAxis(poly, polygonCentroid(poly));
    const deg = (Math.atan2(ax.y, ax.x) * 180) / Math.PI;
    expect(Math.abs(((deg % 180) + 180) % 180)).toBeCloseTo(30, 0);
  });

  it('returns a unit vector even for an isotropic blob', () => {
    const ax = principalAxis(ellipse(0, 0, 50, 50), { x: 0, y: 0 });
    expect(Math.hypot(ax.x, ax.y)).toBeCloseTo(1, 6);
  });
});

describe('extents', () => {
  it('recovers the axes of an ellipse', () => {
    const e = extents(ellipse(0, 0, 100, 25, 0, 512));
    expect(e.lengthPx).toBeCloseTo(200, 0);
    expect(e.widthPx).toBeCloseTo(50, 0);
  });

  it('length is rotation-invariant — the leaf does not grow when the phone turns', () => {
    const base = extents(ellipse(500, 500, 120, 35, 0, 512)).lengthPx;
    for (const deg of [15, 30, 45, 60, 90, 137]) {
      const rotated = extents(ellipse(500, 500, 120, 35, deg, 512)).lengthPx;
      // Within a quarter of one percent, i.e. polygon sampling error only.
      expect(Math.abs(rotated - base) / base).toBeLessThan(0.0025);
    }
  });

  it('length is translation-invariant', () => {
    const a = extents(ellipse(0, 0, 80, 20, 20)).lengthPx;
    const b = extents(ellipse(2500, 3100, 80, 20, 20)).lengthPx;
    expect(b).toBeCloseTo(a, 6);
  });

  it('scales linearly, so a 2x zoom doubles the pixel length', () => {
    const a = extents(ellipse(0, 0, 60, 18)).lengthPx;
    const b = extents(ellipse(0, 0, 120, 36)).lengthPx;
    expect(b / a).toBeCloseTo(2, 6);
  });

  it('length is always the longer of the two extents', () => {
    // A cupped leaf traced end-on can come out wider than it is long; the
    // labelling of length vs width must not flip on it.
    const e = extents(ellipse(0, 0, 20, 90, 0, 256));
    expect(e.lengthPx).toBeGreaterThanOrEqual(e.widthPx);
  });

  it('does not throw on an empty polygon', () => {
    const e = extents([]);
    expect(e.lengthPx).toBe(0);
    expect(e.areaPx).toBe(0);
  });
});

describe('screen <-> image coordinates', () => {
  const view = { width: 390, height: 844 };
  const image = { width: 3024, height: 4032 };

  it('round-trips', () => {
    for (const p of [
      { x: 0, y: 0 },
      { x: 195, y: 422 },
      { x: 389, y: 843 },
    ]) {
      const back = imageToScreen(screenToImage(p, view, image), view, image);
      expect(back.x).toBeCloseTo(p.x, 6);
      expect(back.y).toBeCloseTo(p.y, 6);
    }
  });

  it('maps the screen centre to the image centre', () => {
    const c = screenToImage({ x: view.width / 2, y: view.height / 2 }, view, image);
    expect(c.x).toBeCloseTo(image.width / 2, 6);
    expect(c.y).toBeCloseTo(image.height / 2, 6);
  });

  it('a fill-crop puts the screen edge INSIDE the image, not at its border', () => {
    // The aspect ratios differ (0.462 vs 0.750), so the preview crops the
    // sides. A tap at screen x=0 is therefore not image x=0 — which is exactly
    // the bug that silently ruins polygons if screen coordinates are stored.
    const left = screenToImage({ x: 0, y: 0 }, view, image);
    expect(left.x).toBeGreaterThan(0);
  });

  it('is identity when the aspect ratios match', () => {
    const v = { width: 300, height: 400 };
    const im = { width: 3000, height: 4000 };
    const p = screenToImage({ x: 150, y: 100 }, v, im);
    expect(p.x).toBeCloseTo(1500, 6);
    expect(p.y).toBeCloseTo(1000, 6);
  });
});

describe('toMm', () => {
  it('converts when scale is known', () => {
    expect(toMm(620, 6.2)).toBeCloseTo(100, 6);
  });

  it('returns null rather than a fallback when scale is unknown', () => {
    // A default here would let pixel numbers enter a growth series disguised as
    // millimetres, producing a plausible-looking but meaningless rate.
    expect(toMm(620, null)).toBeNull();
    expect(toMm(620, 0)).toBeNull();
    expect(toMm(620, -3)).toBeNull();
    expect(toMm(620, NaN)).toBeNull();
    expect(toMm(620, Infinity)).toBeNull();
  });
});

describe('foreshorteningFactor', () => {
  it('is 1 when level or unknown', () => {
    expect(foreshorteningFactor(0)).toBe(1);
    expect(foreshorteningFactor(null)).toBe(1);
  });

  it('grows with tilt and is symmetric in sign', () => {
    expect(foreshorteningFactor(10)).toBeCloseTo(1 / Math.cos(Math.PI / 18), 6);
    expect(foreshorteningFactor(-10)).toBeCloseTo(foreshorteningFactor(10), 6);
    expect(foreshorteningFactor(15)).toBeGreaterThan(foreshorteningFactor(5));
  });

  it('saturates at the reject threshold instead of extrapolating', () => {
    // Beyond 20 degrees the frame is rejected outright, so the correction must
    // not keep growing — a large correction on a bad frame is a guess.
    expect(foreshorteningFactor(45)).toBeCloseTo(foreshorteningFactor(20), 6);
    expect(foreshorteningFactor(89)).toBeCloseTo(foreshorteningFactor(20), 6);
  });

  it('a 10-degree tilt is a ~1.5% correction — small but systematic', () => {
    const f = foreshorteningFactor(10);
    expect(f).toBeGreaterThan(1.014);
    expect(f).toBeLessThan(1.016);
  });
});
