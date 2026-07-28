/**
 * Capture pipeline tests.
 *
 * Two of the three rules in capturePipeline.ts are refusals, and refusals are
 * easy to test. The rule worth the effort is the third one — that an
 * unresolvable scale must NOT refuse — because it is the one a well-meaning
 * change would break. "Don't save a photo we can't measure" sounds like caution;
 * it silently discards sound frames over a settings field, and the millimetres
 * were recoverable from `length_px` all along.
 *
 * The other thing under test here is the freezing. A frozen scale that quietly
 * follows the current settings is indistinguishable from a correct one at every
 * point except in the data six months later, so the assertions below check that
 * the frozen values are DETACHED from the object they came from, not merely
 * equal to it at the moment of the call.
 */

import { describe, it, expect } from 'vitest';
import {
  buildCapture,
  freezeScale,
  scaleBanner,
  REFUSAL_MESSAGES,
  type CaptureInput,
} from '../capture/capturePipeline';
import { GOOD_QUALITY } from './fixtures';
import type { QualityResult, ResolvedScale } from '../types';

const PASSING: QualityResult = {
  metrics: GOOD_QUALITY,
  passed: true,
  errors: [],
  warnings: [],
};

function potRim(over: Partial<ResolvedScale> = {}): ResolvedScale {
  return {
    potDiameterMm: 120,
    potDiameterSource: 'batch',
    scaleMethod: 'pot_rim',
    fiducialSizeMm: null,
    resolvable: true,
    reason: null,
    ...over,
  };
}

function input(over: Partial<CaptureInput> = {}): CaptureInput {
  return {
    clientUuid: 'cap-new',
    sessionId: 'sess-1',
    plantId: 'plant-1',
    capturedAt: '2026-07-28T09:00:00.000Z',
    localUri: 'file:///cache/cap-new.jpg',
    imageWidth: 4284,
    imageHeight: 5712,
    quality: PASSING,
    scale: potRim(),
    pitchDeg: 1.2,
    rollDeg: -0.4,
    ...over,
  };
}

describe('buildCapture refusals', () => {
  it('refuses a frame with no plant', () => {
    const out = buildCapture(input({ plantId: null }));
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toBe('no_plant');
  });

  it('refuses a frame with no session', () => {
    const out = buildCapture(input({ sessionId: null }));
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toBe('no_session');
  });

  it.each([
    ['zero width', { imageWidth: 0 }],
    ['zero height', { imageHeight: 0 }],
    ['negative width', { imageWidth: -1 }],
    ['NaN height', { imageHeight: Number.NaN }],
  ])('refuses %s', (_label, over) => {
    const out = buildCapture(input(over as Partial<CaptureInput>));
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toBe('no_image');
  });

  it('refuses a gate-failed frame and hands back the reasons', () => {
    const out = buildCapture(
      input({
        quality: { ...PASSING, passed: false, errors: ['blurred', 'tilted'] },
      }),
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.issues).toEqual(['blurred', 'tilted']);
  });

  it('checks plant identity before image validity', () => {
    // Order matters for the message shown. A grower who has not picked a plant
    // should be told that, not told the camera returned an empty frame.
    const out = buildCapture(input({ plantId: null, imageWidth: 0 }));
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toBe('no_plant');
  });

  it('has a message for every refusal reason', () => {
    for (const reason of ['no_plant', 'no_session', 'no_image', 'quality_failed'] as const) {
      expect(REFUSAL_MESSAGES[reason]).toBeTruthy();
    }
  });
});

describe('buildCapture acceptance', () => {
  it('saves a frame whose scale cannot be resolved', () => {
    // The rule this project would most plausibly break by accident.
    const out = buildCapture({
      ...input(),
      scale: potRim({ potDiameterMm: null, potDiameterSource: null, resolvable: false, reason: 'no_pot_diameter' }),
    });
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.capture.plantId).toBe('plant-1');
      expect(out.capture.imageWidth).toBe(4284);
    }
  });

  it('saves a frame with no scale settings at all', () => {
    const out = buildCapture(input({ scale: null }));
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.frozen.scaleMethod).toBe('none');
  });

  it('leaves px/mm null — nothing has measured the pixel side yet', () => {
    const out = buildCapture(input());
    expect(out.ok).toBe(true);
    // A resolvable pot_rim scale is the case where a fallback would be most
    // tempting: the physical diameter is known. It is still null, because the
    // diameter in pixels is not.
    if (out.ok) {
      expect(out.capture.pxPerMm).toBeNull();
      expect(out.capture.scaleConfidence).toBeNull();
    }
  });

  it('records the gate warnings without blocking on them', () => {
    const out = buildCapture(
      input({ quality: { ...PASSING, warnings: ['low_leaf_coverage'] } }),
    );
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.warnings).toEqual(['low_leaf_coverage']);
  });

  it('marks the capture pending upload and unsynced', () => {
    const out = buildCapture(input());
    if (out.ok) {
      expect(out.capture.uploadState).toBe('pending');
      expect(out.capture.storagePath).toBeNull();
    }
  });

  it('carries the device attitude through unchanged', () => {
    const out = buildCapture(input({ pitchDeg: 12.5, rollDeg: -3.25 }));
    if (out.ok) {
      expect(out.capture.devicePitchDeg).toBe(12.5);
      expect(out.capture.deviceRollDeg).toBe(-3.25);
    }
  });

  it('accepts a null attitude rather than substituting level', () => {
    // No motion sensor is not the same as a level phone, and storing 0 would
    // make an unknown tilt indistinguishable from a perfect one at analysis.
    const out = buildCapture(input({ pitchDeg: null, rollDeg: null }));
    if (out.ok) {
      expect(out.capture.devicePitchDeg).toBeNull();
      expect(out.capture.deviceRollDeg).toBeNull();
    }
  });
});

describe('freezeScale', () => {
  it('carries the pot diameter only when the method is pot_rim', () => {
    const frozen = freezeScale(potRim());
    expect(frozen.potDiameterMm).toBe(120);
    expect(frozen.potDiameterSource).toBe('batch');
    expect(frozen.fiducialSizeMm).toBeNull();
  });

  it('drops a pot diameter that a fiducial site happens to have on file', () => {
    // The wrong-route failure: scaling by the pot when the site measures by tag
    // gives a plausible number arrived at by a method nobody configured.
    const frozen = freezeScale(
      potRim({ scaleMethod: 'fiducial', fiducialSizeMm: 50, potDiameterMm: 120 }),
    );
    expect(frozen.potDiameterMm).toBeNull();
    expect(frozen.potDiameterSource).toBeNull();
    expect(frozen.fiducialSizeMm).toBe(50);
  });

  it('drops a fiducial size on a pot_rim site', () => {
    const frozen = freezeScale(potRim({ fiducialSizeMm: 50 }));
    expect(frozen.fiducialSizeMm).toBeNull();
  });

  it('reports method none with everything null when settings are missing', () => {
    expect(freezeScale(null)).toEqual({
      scaleMethod: 'none',
      potDiameterMm: null,
      fiducialSizeMm: null,
      potDiameterSource: null,
      resolvable: false,
    });
  });

  it('detaches from the settings object it was built from', () => {
    // The freeze is worthless if it aliases live settings. Mutating the source
    // after the shutter must not move the number the capture remembers.
    const live = potRim();
    const frozen = freezeScale(live);
    live.potDiameterMm = 999;
    live.scaleMethod = 'none';
    expect(frozen.potDiameterMm).toBe(120);
    expect(frozen.scaleMethod).toBe('pot_rim');
  });

  it('preserves resolvable=false so the banner can say so', () => {
    const frozen = freezeScale(potRim({ resolvable: false, potDiameterMm: null, potDiameterSource: null }));
    expect(frozen.resolvable).toBe(false);
  });
});

describe('scaleBanner', () => {
  it('states pixels-only without alarm when no scale is configured', () => {
    const b = scaleBanner(freezeScale(null));
    expect(b.warn).toBe(false);
    expect(b.text).toMatch(/no scale/i);
  });

  it('warns, and says the millimetres are recoverable, when unresolvable', () => {
    const b = scaleBanner(
      freezeScale(potRim({ resolvable: false, potDiameterMm: null, potDiameterSource: null })),
    );
    expect(b.warn).toBe(true);
    expect(b.text).toMatch(/later/i);
  });

  it('names the diameter and where it came from when resolvable', () => {
    const b = scaleBanner(freezeScale(potRim()));
    expect(b.warn).toBe(false);
    expect(b.text).toContain('120');
    expect(b.text).toContain('batch');
  });

  it('does not claim a diameter on a resolvable fiducial capture', () => {
    const b = scaleBanner(freezeScale(potRim({ scaleMethod: 'fiducial', fiducialSizeMm: 50 })));
    expect(b.text).not.toMatch(/\d+ mm pot/);
    expect(b.warn).toBe(false);
  });
});
