/**
 * Pixels out of a stored JPEG, for the quality gate.
 *
 * This is the browser implementation of the `ImageLoader` seam in
 * `capture/imageSource.ts`. That file's long comment about resampling is the
 * specification for this one, and the single rule it lays down is:
 *
 *   reduce to DECODE_WIDTH here and NOT to the working width.
 *
 * `resizeToWorkingWidth` performs the final 2048 -> 1024 step with a box
 * average, and `THRESHOLDS.blurReject` was calibrated on that filter. If this
 * loader asked `createImageBitmap` for 1024 px directly, the browser's own
 * resampler — different between Safari and Chrome, and undefined by any spec —
 * would be the one that set the blur score, and the threshold would be screening
 * a number nobody calibrated. Passing DECODE_WIDTH keeps the score-setting
 * resample inside code this repository controls and tests.
 *
 * `resizeQuality: 'high'` is asked for on the one reduction the browser does
 * perform, so that step is at least an area-average rather than a nearest
 * neighbour. Nearest neighbour aliases hard edges, and aliased edges inflate a
 * variance-of-Laplacian score — a blurred frame would score sharp, which is the
 * failure direction that lets unusable captures through.
 */

import type { RgbaImage } from '../types';
import type { ImageLoader } from '../capture/imageSource';
import { readBlob } from './blobStore';

export const browserImageLoader: ImageLoader = {
  async load(uri: string, maxWidth: number): Promise<RgbaImage> {
    const blob = new Blob([await readBlob(uri)], { type: 'image/jpeg' });
    return decodeToWidth(blob, maxWidth);
  },
};

export async function decodeToWidth(blob: Blob, maxWidth: number): Promise<RgbaImage> {
  const bmp = await createBitmap(blob, maxWidth);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    // willReadFrequently is false on purpose: this canvas is read exactly once.
    // Setting it true moves the backing store to software and makes the single
    // drawImage slower than the readback it was meant to speed up.
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('this browser refused a 2D canvas');
    ctx.drawImage(bmp, 0, 0);
    const img = ctx.getImageData(0, 0, bmp.width, bmp.height);
    return { data: img.data, width: img.width, height: img.height };
  } finally {
    bmp.close();
  }
}

async function createBitmap(blob: Blob, maxWidth: number): Promise<ImageBitmap> {
  // imageOrientation: 'from-image' applies the EXIF rotation. Without it a
  // portrait photo from a phone that stores landscape pixels plus an
  // orientation tag would be measured sideways, and `centreOccupancy` — which
  // samples a centred rectangle — would be looking at the wrong part of the
  // frame while reporting a perfectly plausible number.
  const opts: ImageBitmapOptions = { imageOrientation: 'from-image' };
  const probe = await createImageBitmap(blob, opts);
  if (probe.width <= maxWidth) return probe;

  const scale = maxWidth / probe.width;
  const target = {
    ...opts,
    resizeWidth: maxWidth,
    resizeHeight: Math.max(1, Math.round(probe.height * scale)),
    resizeQuality: 'high' as const,
  };
  probe.close();
  return createImageBitmap(blob, target);
}
