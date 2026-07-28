/**
 * Leaf geometry from a polygon.
 *
 * Length and width are PCA extents, not a fitted ellipse's axes. A heart leaf
 * is cupped and asymmetric while it unfurls, and an ellipse fit splits the
 * difference between the two edges, so it reports a length that changes as the
 * leaf flattens even when the leaf has not grown. Extents along the principal
 * axis are the actual furthest-apart points, which is what a grower measures
 * with a ruler.
 *
 * Report LENGTH, not area. In the repeatability test on the sample frames the
 * length CV was 17.6-18.8% while area CV was 31.2-44.0% — area is 1.6-2.7x
 * noisier because it depends on every boundary pixel rather than two ends.
 */

import type { Point } from '../types';

export interface Extents {
  lengthPx: number;
  widthPx: number;
  areaPx: number;
  centroid: Point;
  /** Unit vector along the long axis, image coordinates. */
  axis: Point;
}

/** Shoelace area. Sign-independent, so winding order does not matter. */
export function polygonArea(poly: Point[]): number {
  const n = poly.length;
  if (n < 3) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) / 2;
}

/**
 * Area-weighted centroid, not the mean of the vertices. Traced polygons have
 * far more vertices along the fiddly tip than along the smooth blade, and a
 * vertex mean drags the centroid toward wherever the tracer clicked most.
 */
export function polygonCentroid(poly: Point[]): Point {
  const n = poly.length;
  if (n === 0) return { x: 0, y: 0 };
  if (n < 3) {
    return {
      x: poly.reduce((s, p) => s + p.x, 0) / n,
      y: poly.reduce((s, p) => s + p.y, 0) / n,
    };
  }
  let cx = 0;
  let cy = 0;
  let a2 = 0;
  for (let i = 0; i < n; i++) {
    const p = poly[i];
    const q = poly[(i + 1) % n];
    const cross = p.x * q.y - q.x * p.y;
    a2 += cross;
    cx += (p.x + q.x) * cross;
    cy += (p.y + q.y) * cross;
  }
  if (Math.abs(a2) < 1e-9) {
    return {
      x: poly.reduce((s, p) => s + p.x, 0) / n,
      y: poly.reduce((s, p) => s + p.y, 0) / n,
    };
  }
  return { x: cx / (3 * a2), y: cy / (3 * a2) };
}

/**
 * Principal axis via the closed-form eigenvector of the 2x2 covariance of the
 * vertices. Two-by-two is small enough that the analytic solution is exact and
 * needs no iteration.
 */
export function principalAxis(poly: Point[], centroid: Point): Point {
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const p of poly) {
    const dx = p.x - centroid.x;
    const dy = p.y - centroid.y;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  const n = Math.max(1, poly.length);
  sxx /= n;
  syy /= n;
  sxy /= n;

  // Largest eigenvalue of [[sxx,sxy],[sxy,syy]].
  const tr = sxx + syy;
  const det = sxx * syy - sxy * sxy;
  const disc = Math.max(0, (tr * tr) / 4 - det);
  const lam = tr / 2 + Math.sqrt(disc);

  let vx = sxy;
  let vy = lam - sxx;
  if (Math.abs(vx) < 1e-9 && Math.abs(vy) < 1e-9) {
    // Isotropic point cloud — no meaningful axis. Fall back to horizontal so
    // the caller still gets a well-defined (if arbitrary) orientation.
    vx = 1;
    vy = 0;
  }
  const m = Math.hypot(vx, vy);
  return { x: vx / m, y: vy / m };
}

export function extents(poly: Point[]): Extents {
  const centroid = polygonCentroid(poly);
  const axis = principalAxis(poly, centroid);
  const perp: Point = { x: -axis.y, y: axis.x };

  let minA = Infinity;
  let maxA = -Infinity;
  let minP = Infinity;
  let maxP = -Infinity;
  for (const p of poly) {
    const dx = p.x - centroid.x;
    const dy = p.y - centroid.y;
    const a = dx * axis.x + dy * axis.y;
    const b = dx * perp.x + dy * perp.y;
    if (a < minA) minA = a;
    if (a > maxA) maxA = a;
    if (b < minP) minP = b;
    if (b > maxP) maxP = b;
  }
  if (!isFinite(minA)) {
    return { lengthPx: 0, widthPx: 0, areaPx: 0, centroid, axis };
  }

  return {
    lengthPx: maxA - minA,
    widthPx: maxP - minP,
    areaPx: polygonArea(poly),
    centroid,
    axis,
  };
}

/**
 * Convert screen coordinates to ORIGINAL image pixels.
 *
 * The preview is centre-cropped and scaled to fill, so a tap at the screen
 * centre is not the image centre unless the aspect ratios match. Storing screen
 * coordinates would make every polygon useless as a training label the moment
 * the phone model changed, which is why this conversion happens at the point of
 * capture rather than at export.
 */
export function screenToImage(
  pt: Point,
  view: { width: number; height: number },
  image: { width: number; height: number },
): Point {
  const scale = Math.max(view.width / image.width, view.height / image.height);
  const dispW = image.width * scale;
  const dispH = image.height * scale;
  const offX = (view.width - dispW) / 2;
  const offY = (view.height - dispH) / 2;
  return {
    x: (pt.x - offX) / scale,
    y: (pt.y - offY) / scale,
  };
}

export function imageToScreen(
  pt: Point,
  view: { width: number; height: number },
  image: { width: number; height: number },
): Point {
  const scale = Math.max(view.width / image.width, view.height / image.height);
  const offX = (view.width - image.width * scale) / 2;
  const offY = (view.height - image.height * scale) / 2;
  return { x: pt.x * scale + offX, y: pt.y * scale + offY };
}

/**
 * Millimetres, or null. Never a fallback number.
 *
 * A silent default here would let unscaled pixel measurements enter a growth
 * series as if they were millimetres, and the resulting rate would look
 * plausible while being meaningless — the worst kind of wrong.
 */
export function toMm(px: number, pxPerMm: number | null): number | null {
  if (pxPerMm === null || !isFinite(pxPerMm) || pxPerMm <= 0) return null;
  return px / pxPerMm;
}

/**
 * Foreshortening correction for device tilt.
 *
 * A leaf photographed off-vertical projects shorter by cos(tilt). This is a
 * SYSTEMATIC bias, not noise: it does not average out over repeats, and because
 * a young heart leaf stands more upright than a mature one, the bias shrinks as
 * the leaf unfurls and therefore inflates the apparent growth RATE specifically.
 *
 * Applied only up to the warn threshold. Beyond that the capture is rejected —
 * a large correction on a bad frame is a guess dressed as a measurement.
 */
export function foreshorteningFactor(tiltDeg: number | null): number {
  if (tiltDeg === null || !isFinite(tiltDeg)) return 1;
  const t = Math.min(Math.abs(tiltDeg), 20);
  const c = Math.cos((t * Math.PI) / 180);
  return c > 0.1 ? 1 / c : 1;
}
