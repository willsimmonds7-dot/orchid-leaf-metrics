/**
 * What happens between the shutter and the row.
 *
 * All of it is here, and all of it is pure: no camera, no database, no clock.
 * The screen is left with nothing but rendering and I/O, which matters because
 * the decisions this module makes are the ones that quietly decide whether a
 * season of data is worth anything, and a decision embedded in a React component
 * is a decision that can only be tested by driving a camera.
 *
 * Three rules, in order of how expensive they are to get wrong:
 *
 * 1. No plant, no capture. A frame not tied to a plant identity cannot enter a
 *    growth series. It is not saved as an orphan "to be assigned later", because
 *    nobody has ever assigned one later.
 * 2. A frame the gate rejects is not saved at all. This is the one place the
 *    project throws data away on purpose. A blurred or blown frame is not a
 *    lesser measurement, it is a wrong one, and it is not salvageable training
 *    data either — a segmentation label traced on a defocused leaf teaches a
 *    model the wrong boundary. Retaking costs the grower four seconds.
 * 3. An unresolvable SCALE never blocks anything. This is the opposite call to
 *    rule 2 and the difference is worth stating: a frame with no scale is a
 *    perfectly good photograph of a real leaf on a known plant at a known time.
 *    Everything except the millimetres survives, and the millimetres can be
 *    recovered later from `length_px` once the diameter is entered. Blocking
 *    here would discard sound data over a settings field.
 *
 * The scale is FROZEN at this point, and that is the whole reason this function
 * takes a `ResolvedScale` rather than looking one up. The grower may edit the
 * pot diameter ten minutes after walking the bench; the captures already taken
 * must keep the diameter that was in force when the shutter fired, or the
 * settings screen becomes a machine for silently rewriting history.
 */

import type {
  Capture,
  QualityIssue,
  QualityResult,
  ResolvedScale,
  Uuid,
} from '../types';

export interface CaptureInput {
  clientUuid: Uuid;
  sessionId: Uuid | null;
  plantId: Uuid | null;
  capturedAt: string;
  localUri: string;
  imageWidth: number;
  imageHeight: number;
  quality: QualityResult;
  scale: ResolvedScale | null;
  pitchDeg: number | null;
  rollDeg: number | null;
}

export type RefusalReason =
  | 'no_plant'
  | 'no_session'
  | 'no_image'
  | 'quality_failed';

export interface FrozenScale {
  scaleMethod: Capture['scaleMethod'];
  /** The diameter actually in force at the shutter, or null. */
  potDiameterMm: number | null;
  fiducialSizeMm: number | null;
  /** Which settings level supplied the diameter — the audit trail. */
  potDiameterSource: 'batch' | 'site' | null;
  resolvable: boolean;
}

export type CaptureOutcome =
  | { ok: true; capture: Capture; frozen: FrozenScale; warnings: QualityIssue[] }
  | { ok: false; reason: RefusalReason; issues: QualityIssue[] };

export function buildCapture(input: CaptureInput): CaptureOutcome {
  if (!input.plantId) return { ok: false, reason: 'no_plant', issues: [] };
  if (!input.sessionId) return { ok: false, reason: 'no_session', issues: [] };
  if (!(input.imageWidth > 0) || !(input.imageHeight > 0)) {
    return { ok: false, reason: 'no_image', issues: [] };
  }
  if (!input.quality.passed) {
    return { ok: false, reason: 'quality_failed', issues: input.quality.errors };
  }

  const frozen = freezeScale(input.scale);

  return {
    ok: true,
    warnings: input.quality.warnings,
    frozen,
    capture: {
      clientUuid: input.clientUuid,
      sessionId: input.sessionId,
      plantId: input.plantId,
      capturedAt: input.capturedAt,
      localUri: input.localUri,
      storagePath: null,
      imageWidth: input.imageWidth,
      imageHeight: input.imageHeight,
      quality: input.quality.metrics,
      qualityPassed: true,
      // Null, and it stays null until something measures the pixel side of the
      // ratio. The phone has the physical size of the pot but not yet its size
      // in this frame, and no rim detector runs on device — so there is nothing
      // here to divide. Writing a value now would mean inventing one.
      pxPerMm: null,
      scaleMethod: frozen.scaleMethod,
      scaleConfidence: null,
      devicePitchDeg: input.pitchDeg,
      deviceRollDeg: input.rollDeg,
      uploadState: 'pending',
    },
  };
}

/**
 * Reduce the resolved settings to the subset a capture must remember.
 *
 * A missing `ResolvedScale` — which happens when the plant's batch is not in the
 * local cache — is recorded as method `none` with everything null, not as an
 * error. The photograph is real and belongs on the plant; what is absent is
 * knowledge of how to scale it, and `none` states that accurately.
 */
export function freezeScale(scale: ResolvedScale | null): FrozenScale {
  if (!scale) {
    return {
      scaleMethod: 'none',
      potDiameterMm: null,
      fiducialSizeMm: null,
      potDiameterSource: null,
      resolvable: false,
    };
  }
  return {
    scaleMethod: scale.scaleMethod,
    // Only carried when the configured method actually uses it. A site set to
    // 'fiducial' may still have a pot diameter on file, and freezing it here
    // would let the measure screen scale by a number the site does not measure
    // with -- a plausible answer arrived at by the wrong route.
    potDiameterMm: scale.scaleMethod === 'pot_rim' ? scale.potDiameterMm : null,
    fiducialSizeMm: scale.scaleMethod === 'fiducial' ? scale.fiducialSizeMm : null,
    potDiameterSource: scale.scaleMethod === 'pot_rim' ? scale.potDiameterSource : null,
    resolvable: scale.resolvable,
  };
}

export const REFUSAL_MESSAGES: Record<RefusalReason, string> = {
  no_plant: 'No plant selected. Choose the plant before taking the photo.',
  no_session: 'No capture session is open. Return to the home screen and start one.',
  no_image: 'The camera returned an empty frame. Try again.',
  quality_failed: 'This photo cannot be used:',
};

/**
 * The single sentence shown under the shutter once a capture is saved.
 *
 * Deliberately states the unscaled case in terms of what the grower still gets,
 * not what they have lost. The message has to be accurate without being alarming
 * — a grower who reads "no scale" as "wasted photo" will stop and go hunting for
 * a settings screen mid-round, which costs far more data than the missing
 * millimetres do.
 */
export function scaleBanner(frozen: FrozenScale): { text: string; warn: boolean } {
  if (frozen.scaleMethod === 'none') {
    return { text: 'Saved. Pixels only — no scale is configured.', warn: false };
  }
  if (!frozen.resolvable) {
    return {
      text: 'Saved in pixels. Set the pot diameter and the millimetres can be filled in later.',
      warn: true,
    };
  }
  if (frozen.potDiameterMm !== null) {
    return {
      text: `Saved. ${frozen.potDiameterMm} mm pot (${frozen.potDiameterSource}).`,
      warn: false,
    };
  }
  return { text: 'Saved.', warn: false };
}
