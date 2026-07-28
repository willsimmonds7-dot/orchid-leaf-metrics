/**
 * Device tilt from vertical, in degrees.
 *
 * The quality gate rejects above 20 degrees and warns above 10, and
 * `foreshorteningFactor()` divides by cos(tilt), so this number is not
 * decoration: it both blocks captures and scales measurements. A wrong tilt is
 * therefore worse than no tilt at all, and every path here that cannot produce
 * an honest angle returns null instead of a plausible one. `QualityMetrics.tiltDeg`
 * is nullable precisely so that "unknown" is expressible, and `evaluate()` skips
 * the tilt checks entirely when it is null rather than assuming zero.
 *
 * Derived from the gravity vector rather than from Euler angles. Two reasons:
 *
 * 1. Euler angles need a convention, and the convention differs between iOS and
 *    Android and between expo-sensors versions. Combining pitch and roll into a
 *    single tilt requires knowing the rotation order — `beta + gamma` is simply
 *    wrong (30 degrees of pitch and 30 of roll is 41.4 degrees of tilt, not 60),
 *    and even the correct composition `acos(cos b * cos g)` is only correct for
 *    one of the possible orders. The angle between two vectors has no such
 *    ambiguity.
 * 2. The accelerometer reading carries its own validity check. A phone being
 *    moved reads a gravity magnitude well away from 9.81, so a sample taken
 *    mid-swing can be recognised and discarded instead of being turned into a
 *    confident measurement of nothing.
 */

/** Standard gravity, m/s^2. */
const G = 9.80665;

/**
 * How far the measured magnitude may stray from g before the sample is treated
 * as contaminated by hand motion.
 *
 * 15% is deliberately loose. The purpose is to catch a phone being swung or
 * set down, not to demand a tripod: a grower walking a bench and steadying the
 * phone over a plant produces a few percent of residual acceleration, and
 * rejecting that would leave tiltDeg null on most real captures and quietly turn
 * the tilt gate off. Tightening this does not make measurements more accurate;
 * it makes them unscreened.
 */
const MAGNITUDE_TOLERANCE = 0.15;

export interface Vector3 {
  x: number;
  y: number;
  z: number;
}

/**
 * Angle between the device's screen normal (its z axis) and gravity.
 *
 * Returns 0 for a phone held perfectly flat, screen up or screen down. The
 * absolute value on `z` is what makes both orientations read as flat, and it is
 * correct here: foreshortening depends on how far the optical axis is from
 * vertical, not on which way it points. A phone pointed at the ceiling is not a
 * usable orchid capture, but it is the framing that rejects it, not the tilt.
 *
 * Returns null when the vector cannot be trusted: a zero or non-finite reading,
 * or a magnitude far enough from g that the device was plainly in motion.
 */
export function tiltFromGravity(v: Vector3 | null | undefined): number | null {
  if (!v) return null;
  const { x, y, z } = v;
  if (!isFinite(x) || !isFinite(y) || !isFinite(z)) return null;

  const mag = Math.hypot(x, y, z);
  if (mag < 1e-6) return null;

  // Some platforms report gravity in units of g rather than m/s^2. Both are
  // accepted, because the alternative -- picking one and being wrong -- would
  // make every sample on the other platform fail the magnitude check and silently
  // disable the tilt gate for that whole platform.
  const inG = Math.abs(mag - 1) <= MAGNITUDE_TOLERANCE;
  const inMs2 = Math.abs(mag - G) <= G * MAGNITUDE_TOLERANCE;
  if (!inG && !inMs2) return null;

  // Clamped before acos: floating point can push the ratio a hair past 1 when
  // the phone is dead flat, and acos(1.0000000000000002) is NaN, which would
  // turn the flattest possible capture into an unknown tilt.
  const cos = Math.min(1, Math.abs(z) / mag);
  return (Math.acos(cos) * 180) / Math.PI;
}

/**
 * Fallback for platforms that expose orientation but no usable gravity vector.
 *
 * `acos(cos(pitch) * cos(roll))` is the tilt of the z axis under an intrinsic
 * ZXY rotation, which is the order both iOS and Android use for the attitude
 * they report. It is exact for that order, not an approximation — but it depends
 * on the convention being right, which is why this is the fallback and not the
 * primary. Angles are radians in, degrees out, matching expo-sensors' `rotation`.
 */
export function tiltFromEuler(pitchRad: number, rollRad: number): number | null {
  if (!isFinite(pitchRad) || !isFinite(rollRad)) return null;
  const c = Math.cos(pitchRad) * Math.cos(rollRad);
  const clamped = Math.min(1, Math.max(-1, c));
  return (Math.acos(Math.abs(clamped)) * 180) / Math.PI;
}

/**
 * Pitch and roll in degrees, for the two columns the capture row stores
 * separately from the combined tilt.
 *
 * These are kept alongside `tiltDeg` rather than instead of it because they are
 * answers to a different question: tilt decides whether the frame is usable,
 * while pitch and roll say which way the grower was leaning, and that is what
 * makes a systematic bias diagnosable after the fact — a bench that is always
 * shot from the aisle side produces a consistent roll, and a consistent roll
 * that correlates with a growth rate is a finding, not noise.
 */
export function pitchRollFromGravity(
  v: Vector3 | null | undefined,
): { pitchDeg: number; rollDeg: number } | null {
  if (tiltFromGravity(v) === null) return null;
  const { x, y, z } = v as Vector3;
  const deg = 180 / Math.PI;
  return {
    pitchDeg: Math.atan2(y, Math.hypot(x, z)) * deg,
    rollDeg: Math.atan2(-x, Math.hypot(y, z)) * deg,
  };
}
