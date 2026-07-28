/**
 * Getting pixels out of a photo, on a platform that does not want to give them
 * to you.
 *
 * The camera hands back a JPEG in OPFS. The quality gate needs an `RgbaImage`.
 * `platform/imageLoader.ts` bridges the two with `createImageBitmap` and a
 * canvas readback — one decode per shutter press, off the render path.
 *
 * ## The resampling problem, stated plainly
 *
 * `THRESHOLDS.blurReject` was calibrated on frames taken full-resolution and
 * reduced to 1024 px by `resizeToWorkingWidth`, a box average. Variance of
 * Laplacian is extremely sensitive to which filter did the reduction — that is
 * the entire reason `resizeToWorkingWidth` is an averaging filter and says so at
 * length. If this module asked the browser for a 1024 px image, the browser's
 * own resampler — which differs between Safari and Chrome and is specified by
 * nothing — would be what set the blur score, and the calibrated threshold would
 * be measuring something it was never calibrated against.
 *
 * So the reduction is split. The browser takes the photo down to DECODE_WIDTH,
 * and `resizeToWorkingWidth` takes it the rest of the way with the calibrated
 * box average. The final, score-setting resample is the one the thresholds were
 * derived from.
 *
 * This narrows the discrepancy; it does not eliminate it. A 4032 px frame
 * reduced 4032 -> 2048 -> 1024 is not bit-identical to one reduced 4032 -> 1024,
 * and the absolute blur score will differ by some amount that cannot be
 * determined without the original greenhouse frames. What the test suite pins
 * instead is the property that survives: the ORDERING and the classification are
 * preserved, so a sharp frame still scores above a soft one and still lands on
 * the same side of the threshold. Before this app's first real season, the
 * thresholds should be re-derived with `tools/calibrate_quality.ts` on frames
 * that have been through this exact path. Until then the blur number is
 * directionally right and its absolute value is provisional, and that is
 * recorded here rather than discovered later.
 */

import type { RgbaImage } from '../types';

/**
 * Intermediate width handed to the platform resizer.
 *
 * Twice WORK_WIDTH, so the calibrated box average performs a clean 2:1
 * reduction — the case where a box filter is exactly a 2x2 average and is at its
 * least surprising. Larger would cost decode time and memory on a phone for no
 * gain, since everything above 1024 is discarded moments later; smaller would
 * hand more of the reduction to the uncalibrated platform filter.
 */
export const DECODE_WIDTH = 2048;

/**
 * The seam.
 *
 * Everything above this line is reasoning about images; everything below is the
 * platform. Keeping the dependency behind an injectable interface is what lets
 * the capture path be tested at all — `createImageBitmap` and `canvas` do not
 * exist under vitest's node environment, so a test that reached for them
 * directly would be a test that never runs.
 *
 * The loader is now REQUIRED rather than optional. Under Expo there was a
 * sensible default to fall back to; here the fallback would have to be a canvas,
 * and a canvas in a node test process throws something obscure about
 * `document`. Failing with a sentence that names the missing wiring is the
 * difference between a five-minute fix and an afternoon.
 */
export interface ImageLoader {
  /** Returns pixels for the gate, at most `maxWidth` wide. */
  load(uri: string, maxWidth: number): Promise<RgbaImage>;
}

let loader: ImageLoader | null = null;

export function setImageLoader(l: ImageLoader | null): void {
  loader = l;
}

/**
 * Pixels for the quality gate.
 *
 * Note what this does NOT return: the original image. Polygons and taps are
 * stored in original captured-image space, and the reduced copy exists only to
 * be measured and discarded. Handing the reduced buffer to anything that records
 * coordinates would produce labels at 2048 px scale that claim to be at 4032,
 * which is a silent factor-of-two error in every stored annotation.
 */
export async function loadForGate(uri: string): Promise<RgbaImage> {
  if (!loader) {
    throw new Error(
      'no ImageLoader is installed; call setImageLoader(browserImageLoader) ' +
        'during app start, or install a fake in the test',
    );
  }
  return loader.load(uri, DECODE_WIDTH);
}
