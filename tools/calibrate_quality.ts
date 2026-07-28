/**
 * Calibrate the quality-gate thresholds by running the SHIPPING code.
 *
 * This replaces an earlier Python calibrator. That version reimplemented the
 * metrics, and the reimplementation drifted from the app: it used area-average
 * resampling where the app used nearest-neighbour, and CIELAB L* where the app
 * used gamma-encoded luma. The published thresholds were therefore calibrated
 * against numbers the app never computed. Importing qualityGate.ts directly
 * makes that class of error impossible.
 *
 * Degradations are applied at NATIVE resolution, before the frame reaches the
 * gate. A defocused capture is defocused on the sensor; blurring a frame that
 * has already been downsampled to 1024 px simulates a far more extreme defocus
 * than any real camera produces, and flatters the threshold enormously.
 *
 *   npx tsx tools/calibrate_quality.ts <image.jpg> [...]
 */

import * as fs from 'fs';
import * as path from 'path';
import jpeg from 'jpeg-js';
import {
  blurScore,
  computeMetrics,
  resizeToWorkingWidth,
  THRESHOLDS,
  WORK_WIDTH,
} from '../app/src/quality/qualityGate';
import type { RgbaImage } from '../app/src/types';

function load(file: string): RgbaImage {
  const raw = jpeg.decode(fs.readFileSync(file), { useTArray: true });
  return {
    data: new Uint8ClampedArray(raw.data.buffer, raw.data.byteOffset, raw.data.length),
    width: raw.width,
    height: raw.height,
  };
}

/**
 * Approximate Gaussian, sigma in ORIGINAL pixels.
 *
 * Three box passes, because an exact Gaussian at these radii on a 24-megapixel
 * frame is minutes of work in JS and three boxes are within a couple of percent
 * of Gaussian by the central limit theorem. Running-sum boxes are O(1) per
 * pixel regardless of radius, which is what makes native-resolution
 * degradation tractable at all — and degrading at native resolution is the
 * whole point of this file.
 */
function gaussian(img: RgbaImage, sigma: number): RgbaImage {
  // Box width that makes three passes match the target sigma.
  const r = Math.max(1, Math.round(Math.sqrt((12 * sigma * sigma) / 3 + 1) / 2));
  let cur = img;
  for (let pass = 0; pass < 3; pass++) {
    cur = boxH(boxV(cur, r), r);
  }
  return cur;
}

function boxH(img: RgbaImage, r: number): RgbaImage {
  const { width: w, height: h, data } = img;
  const out = new Uint8ClampedArray(w * h * 4);
  const win = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let a = 0;
    let b = 0;
    let c = 0;
    for (let i = -r; i <= r; i++) {
      const si = (row + Math.min(w - 1, Math.max(0, i))) * 4;
      a += data[si];
      b += data[si + 1];
      c += data[si + 2];
    }
    for (let x = 0; x < w; x++) {
      const di = (row + x) * 4;
      out[di] = a / win;
      out[di + 1] = b / win;
      out[di + 2] = c / win;
      out[di + 3] = 255;
      const add = (row + Math.min(w - 1, x + r + 1)) * 4;
      const sub = (row + Math.max(0, x - r)) * 4;
      a += data[add] - data[sub];
      b += data[add + 1] - data[sub + 1];
      c += data[add + 2] - data[sub + 2];
    }
  }
  return { data: out, width: w, height: h };
}

/**
 * Vertical box pass, carrying one accumulator PER COLUMN so the loop still
 * walks the buffer in row order. The obvious column-major version is ~50x
 * slower on a 24-megapixel frame: every step of the inner loop jumps a full
 * row stride and misses cache on each access.
 */
function boxV(img: RgbaImage, r: number): RgbaImage {
  const { width: w, height: h, data } = img;
  const out = new Uint8ClampedArray(w * h * 4);
  const win = 2 * r + 1;
  const acc = new Float64Array(w * 3);

  for (let i = -r; i <= r; i++) {
    const row = Math.min(h - 1, Math.max(0, i)) * w * 4;
    for (let x = 0; x < w; x++) {
      acc[x * 3] += data[row + x * 4];
      acc[x * 3 + 1] += data[row + x * 4 + 1];
      acc[x * 3 + 2] += data[row + x * 4 + 2];
    }
  }

  for (let y = 0; y < h; y++) {
    const orow = y * w * 4;
    for (let x = 0; x < w; x++) {
      out[orow + x * 4] = acc[x * 3] / win;
      out[orow + x * 4 + 1] = acc[x * 3 + 1] / win;
      out[orow + x * 4 + 2] = acc[x * 3 + 2] / win;
      out[orow + x * 4 + 3] = 255;
    }
    const addRow = Math.min(h - 1, y + r + 1) * w * 4;
    const subRow = Math.max(0, y - r) * w * 4;
    for (let x = 0; x < w; x++) {
      acc[x * 3] += data[addRow + x * 4] - data[subRow + x * 4];
      acc[x * 3 + 1] += data[addRow + x * 4 + 1] - data[subRow + x * 4 + 1];
      acc[x * 3 + 2] += data[addRow + x * 4 + 2] - data[subRow + x * 4 + 2];
    }
  }
  return { data: out, width: w, height: h };
}

function brighten(img: RgbaImage, gain: number): RgbaImage {
  const out = new Uint8ClampedArray(img.data.length);
  for (let i = 0; i < img.data.length; i += 4) {
    out[i] = img.data[i] * gain;
    out[i + 1] = img.data[i + 1] * gain;
    out[i + 2] = img.data[i + 2] * gain;
    out[i + 3] = 255;
  }
  return { data: out, width: img.width, height: img.height };
}

function roll(img: RgbaImage, dx: number): RgbaImage {
  const { width: w, height: h } = img;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = (x + dx + w) % w;
      const si = (y * w + sx) * 4;
      const di = (y * w + x) * 4;
      out[di] = img.data[si];
      out[di + 1] = img.data[si + 1];
      out[di + 2] = img.data[si + 2];
      out[di + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}

interface Row {
  frame: string;
  variant: string;
  blur: number;
  highlight: number;
  centre: number;
  coverage: number;
}

/**
 * Quantifies the claim the docstring above makes, rather than asserting it.
 *
 * Runs each defocus twice: once on the sensor-resolution frame the way a camera
 * does it, and once on a frame already reduced to WORK_WIDTH using the same
 * sigma = width/1000 rule. The second looks like the same experiment and is not.
 * Its numbers are in tools/calibration_output.txt; regenerate them here rather
 * than reimplementing the blur, because a second copy of `gaussian` is exactly
 * the drift that made the previous Python calibrator wrong.
 */
function orderProbe(files: string[]): void {
  console.log(
    `\n${'frame'.padEnd(10)}${'sigma'.padEnd(9)}${'native-first'.padStart(13)}` +
      `${'resample-first'.padStart(16)}${'ratio'.padStart(9)}`,
  );
  for (const div of [1000, 500, 250]) {
    for (const file of files) {
      const img = load(file);
      const small = resizeToWorkingWidth(img);
      // Native-first must be resampled before scoring, because blurScore is
      // resolution-dependent — that is why the gate resamples at all.
      const a = blurScore(resizeToWorkingWidth(gaussian(img, img.width / div)));
      const b = blurScore(gaussian(small, WORK_WIDTH / div));
      console.log(
        path.basename(file, path.extname(file)).padEnd(10) +
          `w/${div}`.padEnd(9) +
          a.toFixed(1).padStart(13) +
          b.toFixed(1).padStart(16) +
          `${(a / b).toFixed(1)}x`.padStart(9),
      );
    }
  }
  console.log(
    '\nratio = how much LOWER the resample-first score is. Largest at the mildest\n' +
      'defocus, which is the case that fixes the threshold.',
  );
}

function main(): void {
  let files = process.argv.slice(2);
  if (!files.length) {
    console.error('usage: tsx tools/calibrate_quality.ts [--order-probe] <image.jpg> [...]');
    process.exit(2);
  }
  if (files[0] === '--order-probe') {
    files = files.slice(1);
    orderProbe(files);
    return;
  }

  const rows: Row[] = [];
  for (const file of files) {
    const name = path.basename(file, path.extname(file));
    const img = load(file);
    // Blur radii chosen relative to the native frame so they mean the same
    // thing on any phone: sigma as a fraction of frame width.
    const variants: [string, RgbaImage][] = [
      ['as shot', img],
      ['defocus sigma=w/1000', gaussian(img, img.width / 1000)],
      ['defocus sigma=w/500', gaussian(img, img.width / 500)],
      ['defocus sigma=w/250', gaussian(img, img.width / 250)],
      ['overexposed x1.6', brighten(img, 1.6)],
      ['rolled w/3', roll(img, Math.round(img.width / 3))],
    ];
    for (const [variant, v] of variants) {
      const m = computeMetrics(v);
      rows.push({
        frame: name,
        variant,
        blur: m.blurScore,
        highlight: m.highlightFraction,
        centre: m.centreOccupancy,
        coverage: m.leafCoverage,
      });
    }
    console.error(`  scored ${name} (${img.width}x${img.height})`);
  }

  console.log(
    `\n${'frame'.padEnd(10)}${'variant'.padEnd(24)}${'blur'.padStart(10)}` +
      `${'highlight'.padStart(11)}${'centre'.padStart(9)}${'coverage'.padStart(10)}`,
  );
  for (const r of rows) {
    console.log(
      r.frame.padEnd(10) +
        r.variant.padEnd(24) +
        r.blur.toFixed(1).padStart(10) +
        r.highlight.toFixed(4).padStart(11) +
        r.centre.toFixed(3).padStart(9) +
        r.coverage.toFixed(3).padStart(10),
    );
  }

  const sharp = rows.filter((r) => r.variant === 'as shot');
  const mild = rows.filter((r) => r.variant === 'defocus sigma=w/1000');
  const mid = rows.filter((r) => r.variant === 'defocus sigma=w/500');
  const hard = rows.filter((r) => r.variant === 'defocus sigma=w/250');
  const glare = rows.filter((r) => r.variant.startsWith('overexposed'));
  const rolled = rows.filter((r) => r.variant === 'rolled w/3');

  const min = (xs: number[]) => Math.min(...xs);
  const max = (xs: number[]) => Math.max(...xs);

  console.log(`\nworking width         ${WORK_WIDTH}`);
  console.log(`sharp blur      min   ${min(sharp.map((r) => r.blur)).toFixed(1)}`);
  console.log(`sigma=w/1000    max   ${max(mild.map((r) => r.blur)).toFixed(1)}`);
  console.log(`sigma=w/500     max   ${max(mid.map((r) => r.blur)).toFixed(1)}`);
  console.log(`sigma=w/250     max   ${max(hard.map((r) => r.blur)).toFixed(1)}`);
  console.log(`sharp highlight max   ${max(sharp.map((r) => r.highlight)).toFixed(4)}`);
  console.log(`glare highlight min   ${min(glare.map((r) => r.highlight)).toFixed(4)}`);
  console.log(`sharp centre    min   ${min(sharp.map((r) => r.centre)).toFixed(3)}`);
  console.log(
    `rolled centre   range ${min(rolled.map((r) => r.centre)).toFixed(3)}` +
      ` - ${max(rolled.map((r) => r.centre)).toFixed(3)}`,
  );

  const softestSharp = min(sharp.map((r) => r.blur));
  const worstBlurred = max(mid.map((r) => r.blur));
  console.log(`\ncurrent blurReject    ${THRESHOLDS.blurReject}`);
  console.log(
    `  margin below softest sharp   ${(softestSharp / THRESHOLDS.blurReject).toFixed(2)}x`,
  );
  console.log(
    `  margin above worst sigma/500 ${(THRESHOLDS.blurReject / worstBlurred).toFixed(2)}x`,
  );
  if (softestSharp <= THRESHOLDS.blurReject) {
    console.log('  WARNING: a real as-shot frame would be REJECTED');
  }
  if (worstBlurred >= THRESHOLDS.blurReject) {
    console.log('  WARNING: a defocused frame would be ACCEPTED');
  }
}

main();
