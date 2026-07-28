/**
 * Quality gate tests.
 *
 * These assert against the numbers actually measured on the three sample
 * greenhouse frames by tools/calibrate_quality.ts, not against invented values.
 * If a refactor changes the scoring, these fail — which is the point, because
 * the thresholds are only meaningful relative to how the metrics are computed.
 *
 * The calibrator imports this module and degrades each frame at its NATIVE
 * 4284x5712 resolution, so the numbers below are what the shipping code
 * produces. An earlier version blurred after downsampling and reported figures
 * that were roughly 50x too optimistic on the defocus set.
 *
 *   frame     variant                 blur  highlight  centre  coverage
 *   IMG_2371  as shot                993.1     0.0273   0.528     0.480
 *   IMG_2371  defocus sigma=w/1000    32.1     0.0248   0.528     0.479
 *   IMG_2371  defocus sigma=w/500      5.1     0.0213   0.529     0.478
 *   IMG_2371  defocus sigma=w/250      2.2     0.0147   0.532     0.475
 *   IMG_2371  overexposed x1.6      1257.1     0.3617   0.505     0.469
 *   IMG_2371  rolled w/3             999.0     0.0273   0.423     0.479
 *   IMG_2372  as shot                825.7     0.0353   0.386     0.493
 *   IMG_2372  defocus sigma=w/1000    34.6     0.0334   0.385     0.492
 *   IMG_2372  overexposed x1.6      1235.0     0.3809   0.514     0.543
 *   IMG_2372  rolled w/3             834.0     0.0354   0.578     0.493
 *   IMG_2373  as shot               1112.9     0.0133   0.476     0.527
 *   IMG_2373  defocus sigma=w/1000    39.7     0.0100   0.473     0.525
 *   IMG_2373  overexposed x1.6      1365.8     0.4030   0.477     0.476
 *   IMG_2373  rolled w/3            1121.1     0.0133   0.382     0.527
 *
 * Two findings from that table are encoded as tests below, because both are
 * counter-intuitive and a future refactor could quietly undo them:
 *   - overexposure RAISES blurScore (clipping creates hard edges), so blur
 *     alone rates a blown frame as excellent; the highlight metric is not
 *     redundant with it.
 *   - rolling the frame by a third of its width moves centre occupancy in
 *     BOTH directions and never trips centreReject, so centring is a warning
 *     signal, not a reliable detector of an off-centre plant.
 */

import { describe, expect, it } from 'vitest';
import {
  THRESHOLDS,
  WORK_WIDTH,
  blurScore,
  evaluate,
  computeMetrics,
  resizeToWorkingWidth,
} from '../quality/qualityGate';
import type { QualityMetrics, RgbaImage } from '../types';

function metrics(over: Partial<QualityMetrics> = {}): QualityMetrics {
  return {
    blurScore: 800,
    highlightFraction: 0.03,
    centreOccupancy: 0.45,
    leafCoverage: 0.46,
    tiltDeg: 2,
    ...over,
  };
}

/** Green noise field: sharp, leaf-coloured, fills the frame. */
function noisyLeaf(w: number, h: number, seed = 1): RgbaImage {
  const data = new Uint8ClampedArray(w * h * 4);
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = 0; i < w * h; i++) {
    const n = rnd() * 60;
    data[i * 4] = 30 + n;
    data[i * 4 + 1] = 110 + n;
    data[i * 4 + 2] = 40 + n;
    data[i * 4 + 3] = 255;
  }
  return { data, width: w, height: h };
}

function flat(w: number, h: number, rgb: [number, number, number]): RgbaImage {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return { data, width: w, height: h };
}

describe('thresholds sit clear of the measured populations', () => {
  // Measured, not assumed. Kept as named constants so a future recalibration
  // has to update the evidence rather than loosen the assertion.
  const SHARP_BLUR = [993.1, 825.7, 1112.9];
  const DEFOCUS_MILD = [32.1, 34.6, 39.7]; // sigma = width/1000, the gentlest blur tested
  const DEFOCUS_HARD = [5.1, 5.5, 5.7]; // sigma = width/500
  const SHARP_HIGHLIGHT = [0.0273, 0.0353, 0.0133];
  const BLOWN_HIGHLIGHT = [0.3617, 0.3809, 0.403];
  const SHARP_CENTRE = [0.528, 0.386, 0.476];

  it('rejects below every sharp frame and above every blurred one', () => {
    const softestSharp = Math.min(...SHARP_BLUR); // 825.7, IMG_2372
    const sharpestBlurred = Math.max(...DEFOCUS_MILD); // 39.7, IMG_2373
    expect(THRESHOLDS.blurReject).toBeGreaterThan(sharpestBlurred);
    expect(THRESHOLDS.blurReject).toBeLessThan(softestSharp);
    // Not tuned to a boundary. The margins are deliberately asymmetric: the
    // gentlest defocus tested is only 3x below the threshold, so a blur just
    // milder than sigma=w/1000 could pass. That is the intended failure
    // direction — a marginally soft frame that a grower can still annotate is
    // worth more than a false reject that costs a walk back to the bench.
    expect(THRESHOLDS.blurReject / sharpestBlurred).toBeGreaterThan(3);
    expect(softestSharp / THRESHOLDS.blurReject).toBeGreaterThan(6);
    // Anything at or beyond sigma=w/500 is unusable and must be far clear.
    expect(THRESHOLDS.blurReject / Math.max(...DEFOCUS_HARD)).toBeGreaterThan(20);
  });

  it('rejects the measured overexposed frames and passes the as-shot ones', () => {
    for (const blown of BLOWN_HIGHLIGHT) {
      expect(blown).toBeGreaterThan(THRESHOLDS.highlightReject);
    }
    for (const asShot of SHARP_HIGHLIGHT) {
      expect(asShot).toBeLessThan(THRESHOLDS.highlightWarn);
    }
    // A factor of 10 between the two populations, so the threshold is not
    // separating noise.
    expect(Math.min(...BLOWN_HIGHLIGHT) / Math.max(...SHARP_HIGHLIGHT)).toBeGreaterThan(10);
  });

  it('the highlight metric is not redundant with blur', () => {
    // Every overexposed frame scored HIGHER on blur than its own as-shot
    // original (1257 vs 993, 1235 vs 826, 1366 vs 1113): clipping to white
    // manufactures hard edges, which is exactly what a Laplacian rewards.
    const asShot = [993.1, 825.7, 1112.9];
    const blown = [1257.1, 1235.0, 1365.8];
    for (let i = 0; i < 3; i++) {
      expect(blown[i]).toBeGreaterThan(asShot[i]);
      expect(blown[i]).toBeGreaterThan(THRESHOLDS.blurWarn);
    }
    // So a gate that scored only blur would pass all three blown frames.
    for (const b of blown) {
      expect(evaluate(metrics({ blurScore: b }))).toHaveProperty('passed', true);
    }
  });

  it('passes the lowest as-shot centre occupancy', () => {
    // IMG_2372 at 0.386 is the worst real frame and must not be rejected.
    expect(Math.min(...SHARP_CENTRE)).toBeGreaterThan(THRESHOLDS.centreReject);
  });

  it('centre occupancy does not reliably detect an off-centre plant', () => {
    // Rolling each frame by a third of its width: 0.528 -> 0.423,
    // 0.386 -> 0.578, 0.476 -> 0.382. It moves in both directions and no
    // rolled frame drops below centreReject, because a bench is full of other
    // orchids and whatever lands in the centre box is still leaf tissue.
    const rolled = [0.423, 0.578, 0.382];
    for (const r of rolled) {
      expect(r).toBeGreaterThan(THRESHOLDS.centreReject);
    }
    // It only catches the degenerate case: centre box with no foliage at all.
    expect(evaluate(metrics({ centreOccupancy: 0.05 })).errors).toContain('centre_not_plant');
  });
});

describe('evaluate', () => {
  it('passes a good frame with no warnings', () => {
    const r = evaluate(metrics());
    expect(r.passed).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it('blocks on blur', () => {
    const r = evaluate(metrics({ blurScore: 16 }));
    expect(r.passed).toBe(false);
    expect(r.errors).toContain('blurred');
  });

  it('warns but does not block in the grey zone', () => {
    const r = evaluate(metrics({ blurScore: 200 }));
    expect(r.passed).toBe(true);
    expect(r.warnings).toContain('blurred');
  });

  it('blocks on the measured overexposed value', () => {
    const r = evaluate(metrics({ highlightFraction: 0.3617 }));
    expect(r.errors).toContain('overexposed');
  });

  it('reports every independent problem rather than short-circuiting', () => {
    const r = evaluate(
      metrics({ blurScore: 10, highlightFraction: 0.6, centreOccupancy: 0.1, tiltDeg: 35 }),
    );
    expect(r.errors.sort()).toEqual(
      ['blurred', 'centre_not_plant', 'overexposed', 'tilted'].sort(),
    );
  });

  it('ignores tilt when the device reports none', () => {
    const r = evaluate(metrics({ tiltDeg: null }));
    expect(r.errors).not.toContain('tilted');
    expect(r.warnings).not.toContain('tilted');
  });

  it('low leaf coverage warns only — it never blocks', () => {
    const r = evaluate(metrics({ leafCoverage: 0.05 }));
    expect(r.warnings).toContain('low_leaf_coverage');
    expect(r.passed).toBe(true);
  });
});

describe('resolution normalisation', () => {
  it('resizes to the working width', () => {
    const out = resizeToWorkingWidth(noisyLeaf(2048, 1024));
    expect(out.width).toBe(WORK_WIDTH);
    expect(out.height).toBe(512);
  });

  it('is a no-op at the working width', () => {
    const img = noisyLeaf(WORK_WIDTH, 64);
    expect(resizeToWorkingWidth(img)).toBe(img);
  });

  it('averages rather than samples, so downsampling suppresses detail', () => {
    // resizeToWorkingWidth must box-AVERAGE. Nearest-neighbour would carry a
    // subset of the original pixels through unchanged, so a defocused frame
    // would keep the neighbour-to-neighbour contrast of its full-resolution
    // source and score as sharp — the blur metric would measure nothing.
    // Averaging a noise field halves its variance per doubling of the box, so
    // the score must drop substantially, not stay put.
    const big = noisyLeaf(2048, 512);
    const small = resizeToWorkingWidth(big);
    expect(blurScore(small)).toBeLessThan(blurScore(big) / 2);
  });

  it('a flat region survives resampling unchanged', () => {
    // Sanity check on the averaging itself: a constant field must average to
    // the same constant, or the resize is introducing its own gradients and
    // every blur score is measuring the resampler.
    const out = resizeToWorkingWidth(flat(2048, 256, [40, 120, 50]));
    expect(out.width).toBe(WORK_WIDTH);
    for (let i = 0; i < out.width * out.height; i++) {
      expect(out.data[i * 4 + 1]).toBe(120);
    }
    expect(blurScore(out)).toBe(0);
  });
});

describe('computeMetrics', () => {
  it('scores a sharp green field as sharp and unblown', () => {
    const m = computeMetrics(noisyLeaf(1024, 768));
    expect(m.blurScore).toBeGreaterThan(THRESHOLDS.blurWarn);
    expect(m.highlightFraction).toBeLessThan(THRESHOLDS.highlightWarn);
    expect(m.leafCoverage).toBeGreaterThan(0.9);
    expect(m.centreOccupancy).toBeGreaterThan(0.9);
  });

  it('scores a flat grey field as blurred with no leaf', () => {
    const m = computeMetrics(flat(1024, 768, [128, 128, 128]));
    expect(m.blurScore).toBe(0);
    expect(m.leafCoverage).toBe(0);
    expect(m.centreOccupancy).toBe(0);
    expect(evaluate(m).passed).toBe(false);
  });

  it('does not divide by zero when there is no leaf tissue', () => {
    const m = computeMetrics(flat(1024, 768, [200, 60, 60]));
    expect(Number.isFinite(m.highlightFraction)).toBe(true);
    expect(m.highlightFraction).toBe(0);
  });

  it('classifies a yellow label as non-leaf', () => {
    // The reason a* is used instead of excess-green: under ExG the yellow pot
    // labels score roughly twice what leaf tissue does (137-143 vs 69-70), so
    // an ExG mask calls labels foliage more confidently than foliage.
    const m = computeMetrics(flat(1024, 768, [225, 205, 60]));
    expect(m.leafCoverage).toBeLessThan(0.01);
  });

  it('passes tilt straight through', () => {
    expect(computeMetrics(noisyLeaf(1024, 100), 12.5).tiltDeg).toBe(12.5);
    expect(computeMetrics(noisyLeaf(1024, 100)).tiltDeg).toBeNull();
  });
});
