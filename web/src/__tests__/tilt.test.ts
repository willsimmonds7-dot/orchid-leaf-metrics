/**
 * Tilt tests.
 *
 * Tilt is a gate input, so the interesting failures are not exceptions — they
 * are values that are wrong by a plausible amount. Three of them are pinned
 * here:
 *
 *   - Adding Euler angles. 30° pitch plus 30° roll is 41.4° of tilt, not 60°.
 *     A summing implementation passes every axis-aligned test and fails only on
 *     the diagonal, which is the common way to hold a phone over a bench.
 *   - Unit confusion. iOS reports gravity in g, Android in m/s². Reading one as
 *     the other does not throw; it returns a number, and the gate keeps running
 *     against nonsense for a whole platform.
 *   - acos of 1 + 1 ulp. A perfectly level phone is exactly the frame the gate
 *     should be happiest with, and unclamped it comes back NaN.
 */

import { describe, it, expect } from 'vitest';
import { tiltFromGravity, tiltFromEuler, pitchRollFromGravity } from '../capture/tilt';

const G = 9.80665;
const deg = (r: number) => (r * 180) / Math.PI;
const rad = (d: number) => (d * Math.PI) / 180;

/**
 * Gravity as seen by a phone pitched then rolled by the given angles.
 *
 * Built from the rotation, not from the formulae under test, so that a wrong
 * implementation cannot satisfy it by symmetry. The magnitude is 1 by
 * construction: cos²p·(sin²r + cos²r) + sin²p = 1.
 */
function gravityAt(pitchDeg: number, rollDeg: number, scale = 1) {
  const p = rad(pitchDeg);
  const r = rad(rollDeg);
  return {
    x: -Math.sin(r) * Math.cos(p) * scale,
    y: Math.sin(p) * scale,
    z: Math.cos(p) * Math.cos(r) * scale,
  };
}

describe('tiltFromGravity', () => {
  it('reports zero for a level phone', () => {
    expect(tiltFromGravity({ x: 0, y: 0, z: 1 })).toBeCloseTo(0, 6);
  });

  it('does not return NaN when z is a hair over the magnitude', () => {
    // Weak on its own, and kept only as a regression guard: V8's Math.hypot is
    // correctly rounded, so hypot(0, 0, z) === |z| exactly and this never
    // produces a ratio above 1. The clamp is unreachable through it. The test
    // below is the one that exercises the clamp.
    const t = tiltFromGravity({ x: 0, y: 0, z: 1.0000000000000002 });
    expect(t).not.toBeNull();
    expect(Number.isNaN(t as number)).toBe(false);
    expect(t).toBeCloseTo(0, 6);
  });

  it('survives a Math.hypot that rounds the magnitude down by one ulp', () => {
    // Math.hypot is "implementation-approximated" in the spec, which is the
    // entire reason the clamp is there. V8 happens to be correctly rounded and
    // Hermes — the engine this actually ships on — carries no such guarantee, so
    // the only way to reach the clamp from a test is to supply the sloppy hypot
    // the clamp is defending against.
    //
    // One ulp low is enough: |z| / mag becomes 1.0000000000000002, acos of that
    // is NaN, and a NaN tilt is not a loud failure. It is an UNKNOWN tilt, the
    // gate skips the tilt check entirely, and the frame that skips it is the
    // dead-flat one the gate should have been happiest with.
    const real = Math.hypot;
    Math.hypot = ((...args: number[]) => {
      const exact = real(...args);
      return exact - Math.abs(exact) * Number.EPSILON;
    }) as typeof Math.hypot;
    try {
      const t = tiltFromGravity({ x: 0, y: 0, z: 1 });
      expect(t).not.toBeNull();
      expect(Number.isNaN(t as number)).toBe(false);
      expect(t).toBeCloseTo(0, 6);
    } finally {
      Math.hypot = real;
    }
  });

  it('reads m/s² as readily as g', () => {
    expect(tiltFromGravity(gravityAt(20, 0, 1))).toBeCloseTo(20, 6);
    expect(tiltFromGravity(gravityAt(20, 0, G))).toBeCloseTo(20, 6);
  });

  it.each([5, 15, 30, 45, 60, 89])('recovers a pure %s° pitch', (a) => {
    expect(tiltFromGravity(gravityAt(a, 0))).toBeCloseTo(a, 6);
  });

  it.each([5, 15, 30, 45, 60, 89])('recovers a pure %s° roll', (a) => {
    expect(tiltFromGravity(gravityAt(0, a))).toBeCloseTo(a, 6);
  });

  it('combines pitch and roll geometrically, not additively', () => {
    // The headline case. cos(t) = cos(30°)·cos(30°) => t = 41.409°.
    const t = tiltFromGravity(gravityAt(30, 30)) as number;
    expect(t).toBeCloseTo(deg(Math.acos(Math.cos(rad(30)) * Math.cos(rad(30)))), 6);
    expect(t).toBeCloseTo(41.409, 2);
    expect(Math.abs(t - 60)).toBeGreaterThan(15);
  });

  it('is unsigned — a phone tilted either way is equally tilted', () => {
    expect(tiltFromGravity(gravityAt(25, 0))).toBeCloseTo(
      tiltFromGravity(gravityAt(-25, 0)) as number,
      9,
    );
  });

  it('treats a phone held face up and face down alike', () => {
    // |z| rather than z: upside-down is 0° from horizontal, and the gate is
    // about the plane of the frame, not which way the camera points.
    expect(tiltFromGravity({ x: 0, y: 0, z: -1 })).toBeCloseTo(0, 6);
  });

  it('returns null for a missing reading rather than a number', () => {
    expect(tiltFromGravity(null)).toBeNull();
    expect(tiltFromGravity(undefined)).toBeNull();
  });

  it('returns null for a non-finite or zero vector', () => {
    expect(tiltFromGravity({ x: Number.NaN, y: 0, z: 1 })).toBeNull();
    expect(tiltFromGravity({ x: 0, y: Number.POSITIVE_INFINITY, z: 1 })).toBeNull();
    expect(tiltFromGravity({ x: 0, y: 0, z: 0 })).toBeNull();
  });

  it.each([0.5, 3, G / 2, G * 2])('rejects an implausible magnitude of %s', (mag) => {
    // The magnitude doubles as a validity check: a reading taken while the phone
    // is being swung is not gravity, and the tilt from it is meaningless rather
    // than merely imprecise.
    expect(tiltFromGravity({ x: 0, y: 0, z: mag })).toBeNull();
  });

  it('accepts the tolerance band around each unit', () => {
    // Loose on purpose. Tightening this does not improve accuracy, it leaves
    // tiltDeg null on most real captures and turns the tilt gate off.
    expect(tiltFromGravity({ x: 0, y: 0, z: 1.1 })).not.toBeNull();
    expect(tiltFromGravity({ x: 0, y: 0, z: G * 1.1 })).not.toBeNull();
  });
});

describe('tiltFromEuler', () => {
  it('agrees with the gravity route on the diagonal case', () => {
    const fromEuler = tiltFromEuler(rad(30), rad(30)) as number;
    const fromGravity = tiltFromGravity(gravityAt(30, 30)) as number;
    expect(fromEuler).toBeCloseTo(fromGravity, 6);
  });

  it('agrees with the gravity route on pure pitch', () => {
    expect(tiltFromEuler(rad(18), 0)).toBeCloseTo(
      tiltFromGravity(gravityAt(18, 0)) as number,
      6,
    );
  });

  it('returns null on non-finite input', () => {
    expect(tiltFromEuler(Number.NaN, 0)).toBeNull();
    expect(tiltFromEuler(0, Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe('pitchRollFromGravity', () => {
  it('recovers a pure pitch and leaves roll at zero', () => {
    const pr = pitchRollFromGravity({ x: 0, y: Math.sin(rad(12)), z: Math.cos(rad(12)) });
    expect(pr?.pitchDeg).toBeCloseTo(12, 6);
    expect(pr?.rollDeg).toBeCloseTo(0, 6);
  });

  it('recovers a pure roll and leaves pitch at zero', () => {
    const pr = pitchRollFromGravity({ x: -Math.sin(rad(20)), y: 0, z: Math.cos(rad(20)) });
    expect(pr?.rollDeg).toBeCloseTo(20, 6);
    expect(pr?.pitchDeg).toBeCloseTo(0, 6);
  });

  it('keeps the sign, unlike tilt', () => {
    // Stored pitch and roll are signed because the foreshortening correction
    // applied at analysis time needs the direction, not just the magnitude —
    // and because a bench always shot from the aisle side shows up as a
    // consistent roll, which is a finding rather than noise.
    const up = pitchRollFromGravity({ x: 0, y: Math.sin(rad(30)), z: Math.cos(rad(30)) });
    const down = pitchRollFromGravity({ x: 0, y: -Math.sin(rad(30)), z: Math.cos(rad(30)) });
    expect(up?.pitchDeg).toBeCloseTo(30, 6);
    expect(down?.pitchDeg).toBeCloseTo(-30, 6);
  });

  it('reports both axes as non-zero and correctly signed on a diagonal hold', () => {
    // Deliberately not asserting exact degrees: the decomposition of a combined
    // rotation into pitch and roll depends on the rotation order, and pinning a
    // value here would be pinning one convention rather than the behaviour.
    const pr = pitchRollFromGravity(gravityAt(12, -20));
    expect(pr?.pitchDeg).toBeGreaterThan(0);
    expect(pr?.rollDeg).toBeLessThan(0);
  });

  it('returns null wherever tiltFromGravity would', () => {
    expect(pitchRollFromGravity(null)).toBeNull();
    expect(pitchRollFromGravity({ x: 0, y: 0, z: 0 })).toBeNull();
    expect(pitchRollFromGravity({ x: 0, y: 0, z: 0.5 })).toBeNull();
  });
});
