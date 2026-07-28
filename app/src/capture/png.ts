/**
 * PNG to RGBA.
 *
 * The quality gate operates on raw pixels, and React Native has no way to get
 * them. `expo-image-manipulator` can resize a photo and hand back a PNG, but
 * nothing in the Expo SDK will hand back a pixel buffer, so the last step has to
 * happen in JavaScript. This module is that step and nothing more: it is the
 * bridge between "there is a JPEG at this file URI" and the `RgbaImage` the rest
 * of the measurement code is written against.
 *
 * Inflate is delegated to pako rather than hand-rolled. DEFLATE with dynamic
 * Huffman tables is a few hundred lines of bit-level code whose failure mode is
 * subtly corrupt pixels rather than an exception — precisely the kind of bug
 * that would show up as an unexplained drift in blur scores months later. The
 * chunk parsing and defiltering below are ours because they are short, total,
 * and directly testable; the entropy coder is not.
 *
 * Scope is deliberately narrow. This decodes what an image resizer emits, not
 * the whole PNG specification: 8- and 16-bit samples, colour types 0, 2, 3, 4
 * and 6, non-interlaced. Anything else throws with the reason named. Throwing is
 * the right answer — a decoder that guessed at an unsupported layout would feed
 * the quality gate a scrambled image, and a scrambled image does not look
 * scrambled to a variance-of-Laplacian score, it just looks sharp.
 */

import { inflate } from 'pako';
import type { RgbaImage } from '../types';

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Bytes per pixel in the decompressed stream, by colour type. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export class PngError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PngError';
  }
}

export function decodePng(bytes: Uint8Array): RgbaImage {
  for (let i = 0; i < SIGNATURE.length; i++) {
    if (bytes[i] !== SIGNATURE[i]) {
      throw new PngError('not a PNG file (signature mismatch)');
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  let sawHeader = false;

  // IDAT is frequently split across several chunks with no relationship to
  // scanline boundaries, so the compressed stream has to be reassembled whole
  // before inflating. Decompressing each chunk independently would fail on any
  // image large enough to matter, which is every image this app produces.
  const idat: Uint8Array[] = [];
  let idatLength = 0;

  let p = 8;
  while (p + 8 <= bytes.length) {
    const length = readU32(bytes, p);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    const start = p + 8;
    const end = start + length;
    if (end > bytes.length) throw new PngError(`chunk ${type} runs past the end of the file`);

    if (type === 'IHDR') {
      width = readU32(bytes, start);
      height = readU32(bytes, start + 4);
      bitDepth = bytes[start + 8];
      colourType = bytes[start + 9];
      interlace = bytes[start + 12];
      sawHeader = true;
    } else if (type === 'PLTE') {
      palette = bytes.subarray(start, end);
    } else if (type === 'tRNS') {
      transparency = bytes.subarray(start, end);
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(start, end));
      idatLength += length;
    } else if (type === 'IEND') {
      break;
    }

    p = end + 4; // skip the CRC
  }

  if (!sawHeader) throw new PngError('no IHDR chunk');
  if (width <= 0 || height <= 0) throw new PngError(`degenerate size ${width}x${height}`);
  if (interlace !== 0) throw new PngError('interlaced PNG is not supported');
  if (bitDepth !== 8 && bitDepth !== 16) {
    throw new PngError(`bit depth ${bitDepth} is not supported (need 8 or 16)`);
  }
  const channels = CHANNELS[colourType];
  if (channels === undefined) throw new PngError(`colour type ${colourType} is not supported`);
  if (colourType === 3) {
    if (bitDepth !== 8) throw new PngError('palette images must be 8-bit here');
    if (!palette) throw new PngError('palette image with no PLTE chunk');
  }
  if (idatLength === 0) throw new PngError('no image data');

  const raw = inflate(concat(idat, idatLength));

  const sampleBytes = bitDepth === 16 ? 2 : 1;
  const bpp = channels * sampleBytes;
  const stride = width * bpp;
  const expected = (stride + 1) * height;
  if (raw.length < expected) {
    throw new PngError(`truncated image data: ${raw.length} bytes, expected ${expected}`);
  }

  defilter(raw, width, height, bpp, stride);

  return {
    data: toRgba(raw, width, height, stride, colourType, sampleBytes, palette, transparency),
    width,
    height,
  };
}

function readU32(b: Uint8Array, i: number): number {
  // Assembled arithmetically rather than with `<<`, because a 32-bit chunk
  // length with the top bit set becomes negative under JavaScript's signed
  // bitwise operators, and a negative length silently reads backwards.
  return b[i] * 0x1000000 + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
}

function concat(parts: Uint8Array[], total: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * Undo the per-scanline filters, in place.
 *
 * Each filter is defined against the already-reconstructed bytes above and to
 * the left, so this must run strictly top to bottom and cannot be parallelised
 * or done lazily per row on demand. The filter byte occupies the first position
 * of each scanline in the compressed stream and is not part of the image.
 */
function defilter(raw: Uint8Array, width: number, height: number, bpp: number, stride: number): void {
  let pos = 0;
  let prevRow = -1;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos];
    const row = pos + 1;
    for (let i = 0; i < stride; i++) {
      const x = row + i;
      const a = i >= bpp ? raw[x - bpp] : 0;
      const b = prevRow >= 0 ? raw[prevRow + i] : 0;
      const c = prevRow >= 0 && i >= bpp ? raw[prevRow + i - bpp] : 0;
      switch (filter) {
        case 0:
          break;
        case 1:
          raw[x] = (raw[x] + a) & 0xff;
          break;
        case 2:
          raw[x] = (raw[x] + b) & 0xff;
          break;
        case 3:
          // Average uses a floor, not a round. Rounding here decodes almost
          // correctly, which is worse than decoding wrongly: the error is one
          // level per pixel and accumulates left to right along the scanline.
          raw[x] = (raw[x] + ((a + b) >> 1)) & 0xff;
          break;
        case 4:
          raw[x] = (raw[x] + paeth(a, b, c)) & 0xff;
          break;
        default:
          throw new PngError(`unknown filter type ${filter} on row ${y}`);
      }
    }
    prevRow = row;
    pos = row + stride;
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  // The tie-break order is part of the specification, not a free choice: on a
  // tie the left neighbour wins, then the one above. Reversing it decodes most
  // images correctly and a few with visible seams.
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Widen whatever the file held into straight RGBA.
 *
 * 16-bit samples are truncated to their high byte rather than scaled. The
 * quality gate works in 8-bit sRGB throughout and a photo resized by
 * expo-image-manipulator is 8-bit anyway; carrying 16 bits further would cost
 * memory on a phone for precision nothing downstream reads.
 */
function toRgba(
  raw: Uint8Array,
  width: number,
  height: number,
  stride: number,
  colourType: number,
  sampleBytes: number,
  palette: Uint8Array | null,
  transparency: Uint8Array | null,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  const channels = CHANNELS[colourType];

  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1) + 1;
    for (let x = 0; x < width; x++) {
      const s = row + x * channels * sampleBytes;
      const d = (y * width + x) * 4;
      switch (colourType) {
        case 0: {
          const v = raw[s];
          out[d] = v;
          out[d + 1] = v;
          out[d + 2] = v;
          out[d + 3] = 255;
          break;
        }
        case 2:
          out[d] = raw[s];
          out[d + 1] = raw[s + sampleBytes];
          out[d + 2] = raw[s + 2 * sampleBytes];
          out[d + 3] = 255;
          break;
        case 3: {
          const i = raw[s] * 3;
          const pal = palette as Uint8Array;
          out[d] = pal[i];
          out[d + 1] = pal[i + 1];
          out[d + 2] = pal[i + 2];
          // tRNS on a palette image is shorter than the palette whenever the
          // trailing entries are opaque, so a missing entry means 255.
          out[d + 3] = transparency && raw[s] < transparency.length ? transparency[raw[s]] : 255;
          break;
        }
        case 4: {
          const v = raw[s];
          out[d] = v;
          out[d + 1] = v;
          out[d + 2] = v;
          out[d + 3] = raw[s + sampleBytes];
          break;
        }
        case 6:
          out[d] = raw[s];
          out[d + 1] = raw[s + sampleBytes];
          out[d + 2] = raw[s + 2 * sampleBytes];
          out[d + 3] = raw[s + 3 * sampleBytes];
          break;
      }
    }
  }
  return out;
}

/**
 * Decode a base64 PNG, which is the form `expo-image-manipulator` returns.
 *
 * `atob` exists in React Native's Hermes runtime and in Node 16+, so this needs
 * no polyfill; the loop below is here because `atob` yields a binary string and
 * the decoder needs bytes.
 */
export function decodeBase64Png(base64: string): RgbaImage {
  // A data URI prefix is stripped rather than rejected. Different Expo versions
  // have returned base64 with and without it, and failing on that difference
  // would be a capture lost to a version bump.
  const clean = base64.replace(/^data:image\/png;base64,/, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return decodePng(bytes);
}
