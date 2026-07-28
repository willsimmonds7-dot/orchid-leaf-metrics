/**
 * UUID tests.
 *
 * These ids are the primary keys the whole offline design rests on: the outbox
 * upserts on them, so a duplicate id does not raise an error — it silently
 * overwrites another capture's row. That is the failure being guarded against,
 * and it is why the fallback path is tested at all rather than dismissed as
 * unreachable. It is reachable: an old Android WebView with no `crypto` object
 * is exactly the cheap device a greenhouse buys ten of, and ten devices seeded
 * identically at the same moment is the scenario that produces collisions.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { newUuid, uuidSource } from '../ids';

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const realCrypto = globalThis.crypto;

afterEach(() => {
  Object.defineProperty(globalThis, 'crypto', {
    value: realCrypto,
    configurable: true,
    writable: true,
  });
});

/** Replace the global crypto object for one test. */
function withCrypto(value: unknown) {
  Object.defineProperty(globalThis, 'crypto', {
    value,
    configurable: true,
    writable: true,
  });
}

describe('newUuid', () => {
  it('produces a well-formed version 4 UUID', () => {
    expect(newUuid()).toMatch(V4);
  });

  it('sets the version and variant nibbles on every path', () => {
    // Not cosmetic. Postgres will accept a malformed-but-parseable id, and the
    // divergence only surfaces when something downstream validates.
    for (const c of [realCrypto, { getRandomValues: realCrypto.getRandomValues.bind(realCrypto) }, undefined]) {
      withCrypto(c);
      expect(newUuid()).toMatch(V4);
    }
  });

  it('does not repeat over ten thousand draws', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 10_000; i++) seen.add(newUuid());
    expect(seen.size).toBe(10_000);
  });

  it('does not repeat on the getRandomValues path', () => {
    withCrypto({ getRandomValues: realCrypto.getRandomValues.bind(realCrypto) });
    expect(uuidSource()).toBe('crypto.getRandomValues');
    const seen = new Set<string>();
    for (let i = 0; i < 5000; i++) seen.add(newUuid());
    expect(seen.size).toBe(5000);
  });

  it('does not repeat on the fallback path', () => {
    // The path with no entropy source at all. Uniqueness here comes almost
    // entirely from Math.random, so this passes with the counter removed — see
    // the next test for the property the counter actually buys.
    withCrypto(undefined);
    expect(uuidSource()).toBe('fallback');
    const seen = new Set<string>();
    for (let i = 0; i < 5000; i++) seen.add(newUuid());
    expect(seen.size).toBe(5000);
  });

  it('still diverges when Math.random and the clock are both frozen', () => {
    // This is the scenario the fallback exists for, and the only one in which
    // the counter is load-bearing: ten identical cheap devices, powered up
    // together, seeding their PRNGs from the same clock. Their Math.random
    // sequences agree, their Date.now agrees, and every remaining input to the
    // id is therefore identical. Stubbing both to constants is that scenario in
    // the small.
    //
    // A collision is not an error anywhere in this system — sync upserts on the
    // client uuid, so the second capture overwrites the first and the row count
    // simply comes up short, months later, with nothing to point at.
    withCrypto(undefined);
    const realRandom = Math.random;
    const realNow = Date.now;
    Math.random = () => 0.5;
    Date.now = () => 1_800_000_000_000;
    try {
      const seen = new Set<string>();
      for (let i = 0; i < 50; i++) seen.add(newUuid());
      expect(seen.size).toBe(50);
    } finally {
      Math.random = realRandom;
      Date.now = realNow;
    }
  });

  it('survives a crypto object that exists but has neither method', () => {
    // A partial polyfill is more likely than a missing one, and reading
    // `crypto.randomUUID()` off it would throw at the shutter.
    withCrypto({});
    expect(uuidSource()).toBe('fallback');
    expect(newUuid()).toMatch(V4);
  });

  it('survives a randomUUID that throws', () => {
    // Some hardened WebViews expose randomUUID and refuse to run it outside a
    // secure context. Throwing here would lose the capture.
    withCrypto({
      randomUUID: () => {
        throw new Error('insecure context');
      },
      getRandomValues: realCrypto.getRandomValues.bind(realCrypto),
    });
    expect(newUuid()).toMatch(V4);
  });
});

describe('uuidSource', () => {
  it('reports the strongest source available', () => {
    withCrypto(realCrypto);
    expect(uuidSource()).toBe('crypto.randomUUID');
  });

  it('degrades in order', () => {
    withCrypto({ getRandomValues: realCrypto.getRandomValues.bind(realCrypto) });
    expect(uuidSource()).toBe('crypto.getRandomValues');
    withCrypto(undefined);
    expect(uuidSource()).toBe('fallback');
  });
});
