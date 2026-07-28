/**
 * The gravity vector, from the browser.
 *
 * `capture/tilt.ts` turns this into the tilt angle that both blocks captures
 * above 20 degrees and divides the foreshortening correction. It is pure and
 * already tested; this file's only job is to hand it an honest vector or none at
 * all. Every path that cannot produce an honest one returns null, because
 * `tiltDeg` is nullable precisely so that "unknown" is expressible and the gate
 * skips the tilt checks rather than assuming a level phone.
 *
 * ## Two things the web adds that the native version did not have
 *
 * **Permission is gated behind a user gesture on iOS.** `DeviceMotionEvent
 * .requestPermission()` must be called from inside a click handler, and a prompt
 * that has been dismissed once cannot be raised again without a page reload. So
 * this is requested from the button that starts a round, not on app start where
 * it would be denied by default and the tilt gate would be off for the whole
 * session with nothing on screen saying so.
 *
 * **Sign conventions differ.** The DeviceMotion specification and iOS Safari
 * disagree about the sign of `accelerationIncludingGravity`: on a phone lying
 * flat with the screen up, Chrome on Android reports z near +9.81 and Safari
 * reports z near -9.81. `tiltFromGravity` takes `abs(z)`, so tilt is unaffected
 * — but `pitchRollFromGravity` does not, and pitch and roll are stored per
 * capture specifically so that a systematic lean can be correlated with a growth
 * rate later. Two phones disagreeing about the sign of roll would turn that
 * analysis into noise, so the vector is normalised here to the spec convention.
 */

import type { Vector3 } from '../capture/tilt';

type MotionEventCtor = typeof DeviceMotionEvent & {
  requestPermission?: () => Promise<'granted' | 'denied'>;
};

export type MotionPermission = 'granted' | 'denied' | 'unsupported' | 'not-required';

function ctor(): MotionEventCtor | null {
  return typeof DeviceMotionEvent === 'undefined'
    ? null
    : (DeviceMotionEvent as MotionEventCtor);
}

/**
 * True on the browsers that invert the vector, which at time of writing is iOS
 * Safari and every other iOS browser (all of them are WebKit). The gated
 * `requestPermission` is the discriminator rather than a userAgent test, because
 * it is a behaviour rather than a string and cannot be spoofed by a desktop-mode
 * toggle.
 */
function invertsGravity(): boolean {
  return typeof ctor()?.requestPermission === 'function';
}

/**
 * Ask for motion access. MUST be called synchronously from a user gesture.
 *
 * Returns 'not-required' where no permission exists, which is a different fact
 * from 'granted' and is reported as such: on those browsers a null vector means
 * the hardware said nothing, whereas under 'denied' it means the grower said no.
 * The settings screen distinguishes them, because only one of the two has a fix.
 */
export async function requestMotionPermission(): Promise<MotionPermission> {
  const C = ctor();
  if (!C) return 'unsupported';
  if (typeof C.requestPermission !== 'function') return 'not-required';
  try {
    return await C.requestPermission();
  } catch {
    // Thrown when called outside a user gesture. Reported as denied because
    // that is the effect; the caller's remedy is the same either way.
    return 'denied';
  }
}

/**
 * A running estimate of gravity, sampled while the camera is open.
 *
 * Deliberately holds only the LATEST sample rather than a smoothed average. The
 * shutter has to record the tilt at the moment the frame was taken, and an
 * average over the preceding second includes the phone being brought into
 * position — it would report a smaller tilt than the frame actually has,
 * consistently and in the direction that lets bad frames through.
 *
 * The magnitude check that rejects a moving phone lives in `tiltFromGravity`,
 * not here, so that the raw sample is what gets screened.
 */
export class GravityWatcher {
  private latest: Vector3 | null = null;
  private handler: ((e: DeviceMotionEvent) => void) | null = null;

  start(): void {
    if (this.handler) return;
    const flip = invertsGravity() ? -1 : 1;
    this.handler = (e: DeviceMotionEvent) => {
      const a = e.accelerationIncludingGravity;
      if (!a || a.x === null || a.y === null || a.z === null) return;
      this.latest = { x: a.x * flip, y: a.y * flip, z: a.z * flip };
    };
    window.addEventListener('devicemotion', this.handler);
  }

  stop(): void {
    if (!this.handler) return;
    window.removeEventListener('devicemotion', this.handler);
    this.handler = null;
    // Cleared on stop so a stale vector from the last round can never be
    // stamped onto a capture taken in the next one.
    this.latest = null;
  }

  gravity(): Vector3 | null {
    return this.latest;
  }
}
