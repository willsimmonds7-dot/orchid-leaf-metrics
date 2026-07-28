/**
 * Handoff validation.
 *
 * `validHandoff` is the only thing standing between a stale object — from
 * sessionStorage written by an older build, or from a history entry the browser
 * serialised days ago — and a saved measurement. Everything it rejects, it
 * rejects into the same safe state: the measure screen falls back to pixels and
 * says so on screen. So the cost of a false rejection is a sentence, and the
 * cost of a false acceptance is a row in the training set that is wrong in a way
 * nothing downstream can detect. These tests are written from that asymmetry.
 *
 * Only the pure validator is exercised here. `stashHandoff`, `recallHandoff` and
 * `clearHandoff` touch sessionStorage, which does not exist under
 * `environment: 'node'`; they are three lines of try/catch around this function
 * and are verified by hand on a phone.
 */

import { describe, expect, it } from 'vitest';
import { validHandoff, type Handoff } from '../ui/handoff';

const UUID = '11111111-2222-4333-8444-555555555555';

function good(over: Partial<Handoff> = {}): unknown {
  const base: Handoff = {
    captureUuid: UUID,
    plantId: 'plant-1',
    localUri: `opfs:/captures/${UUID}.jpg`,
    imageWidth: 1920,
    imageHeight: 1080,
    frozen: {
      scaleMethod: 'pot_rim',
      potDiameterMm: 120,
      fiducialSizeMm: null,
      potDiameterSource: 'site',
      resolvable: true,
    },
    banner: { text: 'Pot rim, 120 mm.', warn: false },
  };
  return { ...base, ...over };
}

describe('validHandoff', () => {
  it('accepts a handoff written by this build', () => {
    expect(validHandoff(good(), UUID)).not.toBeNull();
  });

  // The reason the uuid is passed in at all. Two /measure routes in a row —
  // which `replace: true` makes routine — would otherwise let the previous
  // capture's frozen scale be applied to this one's taps.
  it('refuses a handoff for a different capture', () => {
    expect(validHandoff(good(), 'a-different-uuid')).toBeNull();
  });

  it('refuses nothing at all', () => {
    expect(validHandoff(null, UUID)).toBeNull();
    expect(validHandoff(undefined, UUID)).toBeNull();
    expect(validHandoff('a string', UUID)).toBeNull();
    expect(validHandoff(42, UUID)).toBeNull();
    expect(validHandoff({}, UUID)).toBeNull();
  });

  // capturePipeline's first refusal is `no_plant`. A handoff that got this far
  // without one would route around it entirely.
  it('refuses a missing plant id', () => {
    expect(validHandoff(good({ plantId: undefined as never }), UUID)).toBeNull();
  });

  // Empty is the interesting case: `typeof '' === 'string'` passes a presence
  // check, and an empty plant id reaches the database as a foreign key to
  // nothing rather than as an obvious absence.
  it('refuses an empty plant id', () => {
    expect(validHandoff(good({ plantId: '' }), UUID)).toBeNull();
  });

  it('refuses a missing file uri', () => {
    expect(validHandoff(good({ localUri: undefined as never }), UUID)).toBeNull();
  });

  // Zero and NaN both make `screenToImage` divide by a zero-or-NaN scale, which
  // sends every stored coordinate to Infinity or NaN while the screen carries on
  // looking like it is working. That silence is why these are checked as values
  // rather than as types.
  it.each([
    ['zero width', { imageWidth: 0 }],
    ['zero height', { imageHeight: 0 }],
    ['negative width', { imageWidth: -1920 }],
    ['NaN width', { imageWidth: Number.NaN }],
    ['NaN height', { imageHeight: Number.NaN }],
    ['missing width', { imageWidth: undefined as never }],
    ['string width', { imageWidth: '1920' as never }],
  ])('refuses %s', (_label, over) => {
    expect(validHandoff(good(over), UUID)).toBeNull();
  });

  it('refuses a handoff with no frozen scale', () => {
    expect(validHandoff(good({ frozen: undefined as never }), UUID)).toBeNull();
  });

  // `scaleMethod: 'none'` is a legitimate frozen state — a site that measures in
  // pixels on purpose — and must survive. Rejecting it would push a correctly
  // configured site onto the recovery path on every capture.
  it('accepts a frozen scale of none', () => {
    const h = validHandoff(
      good({
        frozen: {
          scaleMethod: 'none',
          potDiameterMm: null,
          fiducialSizeMm: null,
          potDiameterSource: null,
          resolvable: false,
        },
      }),
      UUID,
    );
    expect(h?.frozen.scaleMethod).toBe('none');
  });
});
