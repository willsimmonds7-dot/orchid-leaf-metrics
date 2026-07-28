/**
 * Getting pixels out of a photo, on a platform that does not want to give them
 * to you.
 *
 * `takePictureAsync` returns a file URI. The quality gate needs an `RgbaImage`.
 * Nothing in the Expo SDK bridges the two, so the route is: ask
 * expo-image-manipulator to re-encode a reduced copy as PNG, then decode that
 * PNG in JavaScript. It is not elegant and it is not fast, but it happens once
 * per shutter press, off the render path, and it is the only way to run the gate
 * without a native module.
 *
 * ## The resampling problem, stated plainly
 *
 * `THRESHOLDS.blurReject` was calibrated on frames taken full-resolution and
 * reduced to 1024 px by `resizeToWorkingWidth`, a box average. Variance of
 * Laplacian is extremely sensitive to which filter did the reduction — that is
 * the entire reason `resizeToWorkingWidth` is an averaging filter and says so at
 * length. If this module asked expo-image-manipulator for a 1024 px image, the
 * platform's own filter would be the one that set the blur score, and the
 * calibrated threshold would be measuring something it was never calibrated
 * against.
 *
 * So the reduction is split. expo-image-manipulator takes the photo down to
 * DECODE_WIDTH using the platform filter, and `resizeToWorkingWidth` takes it
 * the rest of the way with the calibrated box average. The final, score-setting
 * resample is the one the thresholds were derived from.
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
import { decodeBase64Png } from './png';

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
 * Everything above this line is reasoning about images; everything below is
 * Expo. Keeping the dependency behind an injectable interface is what lets the
 * capture path be tested at all — `expo-image-manipulator` cannot run outside a
 * native host, so a test that imported it directly would be a test that never
 * runs.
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
  if (loader) return loader.load(uri, DECODE_WIDTH);
  return expoLoad(uri, DECODE_WIDTH);
}

async function expoLoad(uri: string, maxWidth: number): Promise<RgbaImage> {
  // Imported lazily so that importing this module on a machine with no native
  // host -- the typechecker, the test runner -- does not pull in Expo's native
  // bindings and fail at import time.
  const manipulator = await import('expo-image-manipulator');
  const result = await manipulator.manipulateAsync(
    uri,
    [{ resize: { width: maxWidth } }],
    {
      base64: true,
      // PNG, not JPEG. A JPEG round-trip would add its own ringing and blocking
      // artefacts to a frame that is about to be scored for sharpness, which
      // means the gate would partly be measuring the compressor. PNG is larger
      // and slower and costs nothing that matters here.
      format: manipulator.SaveFormat.PNG,
      compress: 1,
    },
  );
  if (!result.base64) {
    throw new Error('image manipulator returned no base64 data');
  }
  return decodeBase64Png(result.base64);
}
