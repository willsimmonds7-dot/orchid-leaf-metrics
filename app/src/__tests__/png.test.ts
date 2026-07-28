/**
 * PNG decoder tests.
 *
 * This decoder sits between the camera and every number the app produces, and
 * its failure mode is not an exception. A defiltering bug yields an image that
 * still looks like an image; a variance-of-Laplacian score computed over subtly
 * corrupt pixels is a plausible number, and the gate would go on passing and
 * failing captures for a season on the strength of it. So the tests below are
 * round-trips against real encoded PNGs — built here with pako's deflate, the
 * inverse of the inflate under test — rather than assertions about shape.
 *
 * Every filter type gets its own round-trip, because the filters are chosen per
 * scanline by the encoder and an app that only ever met filter 0 in testing will
 * meet all five in the field.
 */

import { describe, it, expect } from 'vitest';
import { deflate } from 'pako';
import { decodePng, decodeBase64Png, PngError } from '../capture/png';

// ---------------------------------------------------------------------------
// A minimal PNG encoder, used only to build fixtures.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u32(v: number): number[] {
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

function chunk(type: string, data: number[] | Uint8Array, lengthOverride?: number): number[] {
  const body = [...type].map((ch) => ch.charCodeAt(0)).concat(Array.from(data));
  return [
    ...u32(lengthOverride ?? data.length),
    ...body,
    ...u32(crc32(new Uint8Array(body))),
  ];
}

interface EncodeOptions {
  width: number;
  height: number;
  bitDepth?: number;
  colourType: number;
  /** Filter applied to each row; a number applies it to all of them. */
  filters?: number | number[];
  palette?: number[];
  transparency?: number[];
  /** Split IDAT across this many chunks. */
  idatChunks?: number;
  interlace?: number;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Apply the forward filter, which is the exact inverse of `defilter`. */
function filterRow(row: Uint8Array, prev: Uint8Array | null, bpp: number, filter: number): number[] {
  const out: number[] = [filter];
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let v: number;
    switch (filter) {
      case 0: v = row[i]; break;
      case 1: v = row[i] - a; break;
      case 2: v = row[i] - b; break;
      case 3: v = row[i] - ((a + b) >> 1); break;
      case 4: v = row[i] - paeth(a, b, c); break;
      default: v = row[i]; break;
    }
    out.push(v & 0xff);
  }
  return out;
}

/** `samples` is the raw sample stream, row-major, already at the target depth. */
function encodePng(samples: Uint8Array, o: EncodeOptions): Uint8Array {
  const bitDepth = o.bitDepth ?? 8;
  const sampleBytes = bitDepth === 16 ? 2 : 1;
  const bpp = CHANNELS[o.colourType] * sampleBytes;
  const stride = o.width * bpp;

  const filters = typeof o.filters === 'number' || o.filters === undefined
    ? new Array(o.height).fill(o.filters ?? 0)
    : o.filters;

  const scan: number[] = [];
  let prev: Uint8Array | null = null;
  for (let y = 0; y < o.height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    scan.push(...filterRow(row, prev, bpp, filters[y]));
    prev = row;
  }

  const compressed = deflate(new Uint8Array(scan));
  const chunks = o.idatChunks ?? 1;
  const per = Math.ceil(compressed.length / chunks);

  const out: number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  out.push(
    ...chunk('IHDR', [
      ...u32(o.width),
      ...u32(o.height),
      bitDepth,
      o.colourType,
      0,
      0,
      o.interlace ?? 0,
    ]),
  );
  if (o.palette) out.push(...chunk('PLTE', o.palette));
  if (o.transparency) out.push(...chunk('tRNS', o.transparency));
  for (let i = 0; i < chunks; i++) {
    out.push(...chunk('IDAT', Array.from(compressed.subarray(i * per, (i + 1) * per))));
  }
  out.push(...chunk('IEND', []));
  return new Uint8Array(out);
}

/** A deterministic image with enough variation to expose an off-by-one. */
function noise(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    out[i] = (s >>> 16) & 0xff;
  }
  return out;
}

function pixel(img: { data: Uint8ClampedArray; width: number }, x: number, y: number) {
  const d = (y * img.width + x) * 4;
  return [img.data[d], img.data[d + 1], img.data[d + 2], img.data[d + 3]];
}

// ---------------------------------------------------------------------------

describe('decodePng — round trips', () => {
  it('decodes an 8-bit RGB image', () => {
    const samples = noise(8 * 6 * 3);
    const img = decodePng(encodePng(samples, { width: 8, height: 6, colourType: 2 }));
    expect(img.width).toBe(8);
    expect(img.height).toBe(6);
    for (let i = 0; i < 8 * 6; i++) {
      expect([img.data[i * 4], img.data[i * 4 + 1], img.data[i * 4 + 2]]).toEqual([
        samples[i * 3], samples[i * 3 + 1], samples[i * 3 + 2],
      ]);
      expect(img.data[i * 4 + 3]).toBe(255);
    }
  });

  it('decodes an 8-bit RGBA image and keeps the alpha', () => {
    const samples = noise(5 * 4 * 4, 7);
    const img = decodePng(encodePng(samples, { width: 5, height: 4, colourType: 6 }));
    expect(Array.from(img.data)).toEqual(Array.from(samples));
  });

  it('expands greyscale into all three channels', () => {
    const samples = noise(6 * 6, 3);
    const img = decodePng(encodePng(samples, { width: 6, height: 6, colourType: 0 }));
    for (let i = 0; i < 36; i++) {
      const v = samples[i];
      expect([img.data[i * 4], img.data[i * 4 + 1], img.data[i * 4 + 2], img.data[i * 4 + 3]])
        .toEqual([v, v, v, 255]);
    }
  });

  it('decodes greyscale with alpha', () => {
    const samples = noise(4 * 4 * 2, 11);
    const img = decodePng(encodePng(samples, { width: 4, height: 4, colourType: 4 }));
    for (let i = 0; i < 16; i++) {
      expect(pixel(img, i % 4, Math.floor(i / 4))).toEqual([
        samples[i * 2], samples[i * 2], samples[i * 2], samples[i * 2 + 1],
      ]);
    }
  });

  it('resolves palette indices through PLTE', () => {
    const palette = [255, 0, 0, 0, 255, 0, 0, 0, 255];
    const indices = new Uint8Array([0, 1, 2, 2, 1, 0]);
    const img = decodePng(
      encodePng(indices, { width: 3, height: 2, colourType: 3, palette }),
    );
    expect(pixel(img, 0, 0)).toEqual([255, 0, 0, 255]);
    expect(pixel(img, 1, 0)).toEqual([0, 255, 0, 255]);
    expect(pixel(img, 2, 1)).toEqual([255, 0, 0, 255]);
  });

  it('applies tRNS to a palette image', () => {
    const img = decodePng(
      encodePng(new Uint8Array([0, 1]), {
        width: 2, height: 1, colourType: 3,
        palette: [255, 0, 0, 0, 255, 0],
        transparency: [0, 128],
      }),
    );
    expect(pixel(img, 0, 0)[3]).toBe(0);
    expect(pixel(img, 1, 0)[3]).toBe(128);
  });

  it('treats palette entries past the end of tRNS as opaque', () => {
    // tRNS is truncated whenever the trailing entries are opaque. Reading a
    // missing entry as 0 would turn an opaque image transparent.
    const img = decodePng(
      encodePng(new Uint8Array([0, 1]), {
        width: 2, height: 1, colourType: 3,
        palette: [255, 0, 0, 0, 255, 0],
        transparency: [64],
      }),
    );
    expect(pixel(img, 0, 0)[3]).toBe(64);
    expect(pixel(img, 1, 0)[3]).toBe(255);
  });

  it('takes the high byte of 16-bit samples', () => {
    // Truncated rather than scaled: the gate works in 8-bit sRGB throughout and
    // carrying 16 bits would cost phone memory for precision nothing reads.
    const samples = new Uint8Array([0x12, 0x34, 0xab, 0xcd, 0x00, 0xff]);
    const img = decodePng(
      encodePng(samples, { width: 1, height: 1, bitDepth: 16, colourType: 2 }),
    );
    expect(pixel(img, 0, 0)).toEqual([0x12, 0xab, 0x00, 255]);
  });
});

describe('decodePng — scanline filters', () => {
  it.each([0, 1, 2, 3, 4])('round-trips an image filtered entirely with type %s', (f) => {
    const samples = noise(12 * 9 * 3, f + 1);
    const img = decodePng(
      encodePng(samples, { width: 12, height: 9, colourType: 2, filters: f }),
    );
    for (let i = 0; i < samples.length; i += 3) {
      const px = (i / 3) | 0;
      expect(pixel(img, px % 12, Math.floor(px / 12)).slice(0, 3)).toEqual([
        samples[i], samples[i + 1], samples[i + 2],
      ]);
    }
  });

  it('round-trips an image with a different filter on every row', () => {
    // What a real encoder emits. An implementation that reset its neighbour
    // state per filter type, rather than per row, passes the uniform cases and
    // fails this one.
    const samples = noise(10 * 5 * 4, 21);
    const img = decodePng(
      encodePng(samples, { width: 10, height: 5, colourType: 6, filters: [0, 1, 2, 3, 4] }),
    );
    expect(Array.from(img.data)).toEqual(Array.from(samples));
  });

  it('uses a floor, not a round, in the Average filter', () => {
    // Rounding decodes almost correctly, which is worse than decoding wrongly:
    // the error is one level per pixel and accumulates along the scanline. Each
    // (a + b) below is odd, so the two implementations diverge immediately.
    const samples = new Uint8Array([10, 30, 51, 70, 11, 33, 55, 77]);
    const img = decodePng(
      encodePng(samples, { width: 4, height: 2, colourType: 0, filters: [0, 3] }),
    );
    expect([pixel(img, 0, 1)[0], pixel(img, 1, 1)[0], pixel(img, 2, 1)[0], pixel(img, 3, 1)[0]])
      .toEqual([11, 33, 55, 77]);
  });

  it('rejects an unknown filter type instead of passing the row through', () => {
    // A row silently left unfiltered is a band of garbage in an otherwise sound
    // image, which no downstream metric would flag.
    const samples = noise(4 * 2 * 3, 5);
    const png = encodePng(samples, { width: 4, height: 2, colourType: 2, filters: 9 });
    expect(() => decodePng(png)).toThrow(/filter type/i);
  });
});

describe('decodePng — chunk handling', () => {
  it('reassembles IDAT split across several chunks', () => {
    // Split at boundaries with no relationship to scanlines, which is what real
    // encoders do. Inflating each chunk separately fails on every image large
    // enough to matter — that is, every image this app produces.
    const samples = noise(20 * 20 * 3, 33);
    const one = decodePng(encodePng(samples, { width: 20, height: 20, colourType: 2 }));
    const many = decodePng(
      encodePng(samples, { width: 20, height: 20, colourType: 2, idatChunks: 5 }),
    );
    expect(Array.from(many.data)).toEqual(Array.from(one.data));
  });

  it('ignores ancillary chunks it does not understand', () => {
    const samples = noise(4 * 4 * 3, 9);
    const png = Array.from(encodePng(samples, { width: 4, height: 4, colourType: 2 }));
    // Insert a gAMA chunk directly after the signature+IHDR.
    const at = 8 + 25;
    png.splice(at, 0, ...chunk('gAMA', u32(45455)));
    expect(() => decodePng(new Uint8Array(png))).not.toThrow();
  });

  it('reads a chunk length with the high bit set as a large positive number', () => {
    // Assembled arithmetically, not with `<<`. Under signed bitwise operators
    // 0x80000000 becomes negative, the chunk pointer walks backwards, and the
    // parse ends somewhere it should never have reached.
    const samples = noise(4 * 4 * 3, 13);
    const png = Array.from(encodePng(samples, { width: 4, height: 4, colourType: 2 }));
    //
    // The chunk TYPE is named in the assertion on purpose. A bare /past the end/
    // matches the signed version too: the pointer lands two billion bytes before
    // the buffer, reads the undefined bytes there as zeros, and crawls forward
    // twelve at a time until it stumbles into real data and throws about some
    // garbage chunk — the right words, about the wrong chunk, a hundred and
    // seventy million iterations later. Naming `junk` is the whole assertion.
    const at = 8 + 25;
    png.splice(at, 0, ...chunk('junk', [], 0x80000000));
    expect(() => decodePng(new Uint8Array(png))).toThrow(/chunk junk runs past the end/);
  });

  it('rejects an over-long chunk on the spot, without walking the file', () => {
    // The signed version does not only report the wrong chunk, it stalls: a
    // negative length sends the pointer two billion bytes backwards and the loop
    // crawls back. On a phone that is the review screen frozen mid-round, which
    // a grower reads as a crashed app rather than a rejected file. Asserting on
    // elapsed time is ordinarily a bad idea; the margin here is three orders of
    // magnitude, so it is measuring a stall and not machine speed.
    const samples = noise(4 * 4 * 3, 13);
    const png = Array.from(encodePng(samples, { width: 4, height: 4, colourType: 2 }));
    png.splice(8 + 25, 0, ...chunk('junk', [], 0x80000000));
    const started = Date.now();
    expect(() => decodePng(new Uint8Array(png))).toThrow(PngError);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('decodePng — refusals', () => {
  it('refuses a file that is not a PNG', () => {
    expect(() => decodePng(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]))).toThrow(PngError);
    expect(() => decodePng(new Uint8Array(8))).toThrow(/signature/i);
  });

  it('refuses an interlaced PNG rather than decoding it wrongly', () => {
    // A guessed Adam7 layout scrambles the image, and a scrambled image does not
    // look scrambled to a variance-of-Laplacian score — it looks sharp.
    const png = encodePng(noise(4 * 4 * 3), { width: 4, height: 4, colourType: 2, interlace: 1 });
    expect(() => decodePng(png)).toThrow(/interlac/i);
  });

  it('refuses sub-byte bit depths', () => {
    const png = encodePng(noise(8), { width: 8, height: 1, bitDepth: 4, colourType: 0 });
    expect(() => decodePng(png)).toThrow(/bit depth/i);
  });

  it('refuses an unknown colour type', () => {
    const png = encodePng(noise(8), { width: 8, height: 1, colourType: 5 });
    expect(() => decodePng(png)).toThrow(/colour type/i);
  });

  it('refuses a palette image with no PLTE chunk', () => {
    const png = encodePng(new Uint8Array([0, 1]), { width: 2, height: 1, colourType: 3 });
    expect(() => decodePng(png)).toThrow(/PLTE/);
  });

  it('refuses a header claiming a degenerate size', () => {
    const png = Array.from(encodePng(noise(3), { width: 1, height: 1, colourType: 2 }));
    png.splice(8 + 8, 4, ...u32(0)); // width := 0
    expect(() => decodePng(new Uint8Array(png))).toThrow(/degenerate/i);
  });

  it('refuses a file with no image data', () => {
    const png = Array.from(encodePng(noise(3), { width: 1, height: 1, colourType: 2 }));
    const idatAt = png.findIndex(
      (_v, i) => png[i] === 0x49 && png[i + 1] === 0x44 && png[i + 2] === 0x41 && png[i + 3] === 0x54,
    );
    const trimmed = png.slice(0, idatAt - 4).concat(chunk('IEND', []));
    expect(() => decodePng(new Uint8Array(trimmed))).toThrow(/no image data/i);
  });

  it('refuses data too short for the declared size', () => {
    // The case that would otherwise read past the buffer and fill the bottom of
    // the frame with zeros — a black band the gate would score as very sharp.
    const png = Array.from(encodePng(noise(4 * 2 * 3), { width: 4, height: 2, colourType: 2 }));
    png.splice(8 + 12, 4, ...u32(400)); // height := 400
    expect(() => decodePng(new Uint8Array(png))).toThrow(/truncated/i);
  });
});

describe('decodeBase64Png', () => {
  const samples = noise(4 * 3 * 3, 17);
  const png = encodePng(samples, { width: 4, height: 3, colourType: 2 });
  const b64 = Buffer.from(png).toString('base64');

  it('decodes bare base64', () => {
    expect(decodeBase64Png(b64).width).toBe(4);
  });

  it('strips a data URI prefix rather than failing on it', () => {
    // Expo has returned base64 both ways across versions, and failing on that
    // difference would be a capture lost to a version bump.
    const img = decodeBase64Png(`data:image/png;base64,${b64}`);
    expect(img.width).toBe(4);
    expect(img.height).toBe(3);
  });

  it('produces the same pixels either way', () => {
    expect(Array.from(decodeBase64Png(b64).data)).toEqual(
      Array.from(decodeBase64Png(`data:image/png;base64,${b64}`).data),
    );
  });
});
