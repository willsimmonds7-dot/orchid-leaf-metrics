/**
 * Capture quality gate.
 *
 * Thresholds are calibrated by tools/calibrate_quality.ts, which imports THIS
 * file and runs it over real 4284x5712 greenhouse frames plus degraded copies.
 * Degradation is applied at native resolution, before the gate sees the frame,
 * because a defocused capture is defocused on the sensor. Measured:
 *
 * Every figure below is a min-max across all three frames, each variant scored
 * on each frame — no range is extrapolated from a single sample.
 *
 *   variant                blurScore    highlightFraction   centreOccupancy
 *   as shot                826 - 1113     0.0133 - 0.0353    0.386 - 0.528
 *   defocus sigma = w/1000   32 -   40    0.0100 - 0.0334    0.385 - 0.528
 *   defocus sigma = w/500      5 -   6    0.0072 - 0.0297    0.382 - 0.529
 *   defocus sigma = w/250      2 -   3    0.0027 - 0.0184    0.373 - 0.532
 *   overexposed x1.6       1235 - 1366    0.3617 - 0.4030    0.477 - 0.514
 *   rolled by w/3           834 - 1121    0.0133 - 0.0354    0.382 - 0.578
 *
 * blurReject = 120 sits 6.9x below the softest sharp frame and 3.0x above the
 * sharpest mildly-defocused one, so it is clear of both populations rather than
 * tuned to a boundary. Note that w/1000 is a *mild* defocus — about 4 px of
 * sigma on a 4284 px frame — and it already drops the score by a factor of 24
 * to 31 (993.1/32.1, 825.7/34.6, 1112.9/39.7). An earlier version of this
 * comment said "a factor of 25", which is the bottom of that range quoted as
 * though it were the middle.
 *
 * An earlier version of this calibration was wrong in a way worth recording.
 * It lived in Python and reimplemented these metrics, and the reimplementation
 * drifted: it resampled with area-averaging where this file used
 * nearest-neighbour, and used CIELAB L* for highlights where this file used
 * gamma-encoded luma. The published thresholds were therefore validated against
 * numbers the app never actually computed, and nearest-neighbour resampling
 * aliased defocus away so badly that a genuinely blurred capture scored as
 * sharp. The calibrator now imports this module instead of restating it.
 *
 * IMPORTANT: Laplacian variance scales with resolution, so the frame MUST be
 * resampled to WORK_WIDTH before scoring. resizeToWorkingWidth() enforces this,
 * and it must remain an AVERAGING resample — see the note on that function.
 *
 * Two caveats that shaped the design:
 *
 * 1. centreOccupancy does NOT verify the right plant is centred, and is weaker
 *    than it looks. Rolling a test frame by a third of its width moved it by
 *    -0.105, +0.192 and -0.094 on the three samples — erratically, in both
 *    directions, and never below the reject threshold. In a canopy this dense
 *    every part of the frame is leaves. It catches framing a gap, a path or
 *    bare substrate, and nothing finer. Getting the intended plant under the
 *    reticle remains the grower's job, which is exactly why plant identity has
 *    to come from the label rather than be inferred from framing.
 *
 * 2. Overexposure RAISES blurScore (1235-1366 against 826-1113 as shot),
 *    because clipping steepens edges. The two metrics must therefore both be
 *    evaluated; a blur check alone would rate a badly blown frame as excellent.
 */

import type { QualityIssue, QualityMetrics, QualityResult, RgbaImage } from '../types';

export const WORK_WIDTH = 1024;

export const THRESHOLDS = {
  blurReject: 120,
  blurWarn: 250,
  highlightReject: 0.15,
  highlightWarn: 0.08,
  centreReject: 0.25,
  centreWarn: 0.35,
  leafCoverageWarn: 0.25,
  tiltRejectDeg: 20,
  tiltWarnDeg: 10,
  /** Central box half-size as a fraction of the shorter image side. */
  centreBoxFrac: 0.22,
} as const;

/** a* below this is leaf tissue. */
export const A_STAR_MAX = -10;

/** L* above this is a clipped highlight. */
export const HIGHLIGHT_L = 92;

/**
 * Box-average (area) resample.
 *
 * This MUST be an averaging filter, not nearest-neighbour. Nearest-neighbour
 * point-samples, so sensor noise and fine leaf texture alias straight through
 * and the downsampled frame looks sharp regardless of whether the original was
 * in focus. Measured on the sample frames, a nearest-neighbour resize scores a
 * genuinely defocused capture roughly as high as a sharp one, which destroys
 * the only thing this metric is for. Averaging low-passes first, so
 * defocus at capture time survives into the score.
 */
export function resizeToWorkingWidth(img: RgbaImage, workWidth = WORK_WIDTH): RgbaImage {
  if (img.width <= workWidth) return img;
  const scale = workWidth / img.width;
  const w = workWidth;
  const h = Math.max(1, Math.round(img.height * scale));
  const out = new Uint8ClampedArray(w * h * 4);
  const inv = img.width / w;
  const invY = img.height / h;

  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * invY);
    const y1 = Math.max(y0 + 1, Math.min(img.height, Math.floor((y + 1) * invY)));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * inv);
      const x1 = Math.max(x0 + 1, Math.min(img.width, Math.floor((x + 1) * inv)));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let sy = y0; sy < y1; sy++) {
        let si = (sy * img.width + x0) * 4;
        for (let sx = x0; sx < x1; sx++) {
          r += img.data[si];
          g += img.data[si + 1];
          b += img.data[si + 2];
          si += 4;
          n++;
        }
      }
      const di = (y * w + x) * 4;
      out[di] = r / n;
      out[di + 1] = g / n;
      out[di + 2] = b / n;
      out[di + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}

/**
 * Leaf tissue mask via CIELAB a*, which is strongly negative for green tissue.
 *
 * Do not be tempted to use excess-green (2G-R-B) here: on these images the
 * yellow pot labels score ~140 under ExG against ~70 for actual leaf tissue,
 * so an ExG mask classifies labels as foliage more confidently than foliage.
 */
interface Lab {
  /** 1 where the pixel is leaf tissue. */
  mask: Uint8Array;
  /** CIELAB L*, 0-100. */
  L: Float32Array;
}

/**
 * One pass producing both the leaf mask and L*.
 *
 * L* is used for the highlight test rather than an sRGB luma sum, because
 * gamma-encoded luma reads roughly half the clipped-pixel fraction that
 * perceptual lightness does on these frames. Deriving both from the same
 * conversion also removes a whole class of drift: there is exactly one place
 * where sRGB becomes Lab, so the mask and the highlight test can never end up
 * disagreeing about what a pixel is.
 */
function toLab(img: RgbaImage): Lab {
  const n = img.width * img.height;
  const mask = new Uint8Array(n);
  const L = new Float32Array(n);
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

  for (let i = 0; i < n; i++) {
    const r = img.data[i * 4] / 255;
    const g = img.data[i * 4 + 1] / 255;
    const b = img.data[i * 4 + 2] / 255;
    // sRGB -> linear
    const lr = r <= 0.04045 ? r / 12.92 : Math.pow((r + 0.055) / 1.055, 2.4);
    const lg = g <= 0.04045 ? g / 12.92 : Math.pow((g + 0.055) / 1.055, 2.4);
    const lb = b <= 0.04045 ? b / 12.92 : Math.pow((b + 0.055) / 1.055, 2.4);
    // linear RGB -> XYZ (D65)
    const X = lr * 0.4124 + lg * 0.3576 + lb * 0.1805;
    const Y = lr * 0.2126 + lg * 0.7152 + lb * 0.0722;
    const fx = f(X / 0.95047);
    const fy = f(Y / 1.0);
    L[i] = 116 * fy - 16;
    mask[i] = 500 * (fx - fy) < A_STAR_MAX ? 1 : 0;
  }
  return { mask, L };
}

/** Variance of the 4-neighbour Laplacian on the green channel. */
export function blurScore(img: RgbaImage): number {
  const { width: w, height: h, data } = img;
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4 + 1;
      const lap =
        -4 * data[i] +
        data[i - 4] +
        data[i + 4] +
        data[i - w * 4] +
        data[i + w * 4];
      sum += lap;
      sumSq += lap * lap;
      n++;
    }
  }
  if (n === 0) return 0;
  const mean = sum / n;
  return sumSq / n - mean * mean;
}

export function computeMetrics(
  original: RgbaImage,
  tiltDeg: number | null = null,
): QualityMetrics {
  const img = resizeToWorkingWidth(original);
  const { mask, L } = toLab(img);
  const n = img.width * img.height;

  let leafCount = 0;
  let blown = 0;
  for (let i = 0; i < n; i++) {
    if (mask[i]) {
      leafCount++;
      if (L[i] > HIGHLIGHT_L) blown++;
    }
  }

  const r = Math.floor(Math.min(img.width, img.height) * THRESHOLDS.centreBoxFrac);
  const cx = img.width >> 1;
  const cy = img.height >> 1;
  let centreLeaf = 0;
  let centreTotal = 0;
  for (let y = cy - r; y < cy + r; y++) {
    if (y < 0 || y >= img.height) continue;
    for (let x = cx - r; x < cx + r; x++) {
      if (x < 0 || x >= img.width) continue;
      centreTotal++;
      centreLeaf += mask[y * img.width + x];
    }
  }

  return {
    blurScore: blurScore(img),
    highlightFraction: leafCount > 0 ? blown / leafCount : 0,
    centreOccupancy: centreTotal > 0 ? centreLeaf / centreTotal : 0,
    leafCoverage: leafCount / n,
    tiltDeg,
  };
}

export function evaluate(metrics: QualityMetrics): QualityResult {
  const errors: QualityIssue[] = [];
  const warnings: QualityIssue[] = [];
  const T = THRESHOLDS;

  if (metrics.blurScore < T.blurReject) errors.push('blurred');
  else if (metrics.blurScore < T.blurWarn) warnings.push('blurred');

  if (metrics.highlightFraction > T.highlightReject) errors.push('overexposed');
  else if (metrics.highlightFraction > T.highlightWarn) warnings.push('overexposed');

  if (metrics.centreOccupancy < T.centreReject) errors.push('centre_not_plant');
  else if (metrics.centreOccupancy < T.centreWarn) warnings.push('centre_not_plant');

  if (metrics.leafCoverage < T.leafCoverageWarn) warnings.push('low_leaf_coverage');

  if (metrics.tiltDeg !== null) {
    if (metrics.tiltDeg > T.tiltRejectDeg) errors.push('tilted');
    else if (metrics.tiltDeg > T.tiltWarnDeg) warnings.push('tilted');
  }

  return { metrics, passed: errors.length === 0, errors, warnings };
}

export function assess(img: RgbaImage, tiltDeg: number | null = null): QualityResult {
  return evaluate(computeMetrics(img, tiltDeg));
}

export const ISSUE_MESSAGES: Record<QualityIssue, string> = {
  blurred: 'Photo is blurred — hold still and let the camera focus.',
  overexposed: 'Too much glare on the leaves — shade the plant or move out of direct sun.',
  centre_not_plant: 'Centre the plant crown under the circle.',
  low_leaf_coverage: 'Move closer so the plant fills more of the frame.',
  tilted: 'Hold the phone flat, pointing straight down.',
};
