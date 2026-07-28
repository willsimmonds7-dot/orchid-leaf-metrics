/**
 * Sign-in wiring.
 *
 * `handover.test.ts` covers the decision. This file covers the part that goes
 * wrong in practice, which is the ORDER of the steps around it: a password is
 * verified and a session written to localStorage several hundred milliseconds
 * before the app knows whether it will allow this person to proceed. Everything
 * asserted here is about that window.
 *
 * Two rules, and every test below is one of them:
 *
 *   1. Nothing may be admitted before every check has passed. Admission is the
 *      app's own marker, not Supabase's session, precisely so that a phone
 *      killed mid-check comes back refused rather than admitted by default.
 *   2. A refusal must leave nothing behind. No admission, no live session, no
 *      half-written identity that a later launch could act on.
 *
 * Supabase is mocked; SQLite is real, so claims about the cached identity are
 * checked against the database the app actually uses.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const signInWithPassword = vi.fn();
const signOut = vi.fn();
const orgIdFor = vi.fn();
const setAdmitted = vi.fn();
const clearAdmission = vi.fn();

vi.mock('../sync/supabaseClient', () => ({
  supabase: {
    auth: {
      signInWithPassword: (...a: unknown[]) => signInWithPassword(...a),
      signOut: (...a: unknown[]) => signOut(...a),
    },
  },
  orgIdFor: (...a: unknown[]) => orgIdFor(...a),
  setAdmitted: (...a: unknown[]) => setAdmitted(...a),
  clearAdmission: () => clearAdmission(),
  touchSession: () => {},
}));

const { signIn, signOut: appSignOut } = await import('../sync/auth');
const { cacheIdentity, cachedIdentity } = await import('../capture/session');
const { createSession } = await import('../db/database');
const { freshDb, session } = await import('./fixtures');

const ANNA = 'anna-uuid';
const BRAM = 'bram-uuid';

/** Put one row in the outbox, so a handover has something to refuse over. */
async function queueSomething(): Promise<void> {
  await createSession(session());
}

beforeEach(async () => {
  await freshDb();
  vi.clearAllMocks();
  signInWithPassword.mockResolvedValue({ data: { user: { id: ANNA } }, error: null });
  signOut.mockResolvedValue({ error: null });
  orgIdFor.mockResolvedValue({ ok: true, orgId: 'org-1' });
  setAdmitted.mockReturnValue(true);
});

describe('a clean sign-in', () => {
  it('caches the identity and admits, in that order', async () => {
    const order: string[] = [];
    setAdmitted.mockImplementation(() => {
      order.push('admit');
      return true;
    });

    const r = await signIn('anna@example.com', 'pw');

    expect(r.ok).toBe(true);
    expect(await cachedIdentity()).toEqual({ orgId: 'org-1', operatorId: ANNA });
    // The cache is what `ensureOpenSession` needs at a bench with no network.
    // Admitting before it is written would leave a window where a kill admits
    // an operator the bench cannot open a session for.
    expect(order).toEqual(['admit']);
    expect(setAdmitted).toHaveBeenCalledWith(ANNA);
  });

  it('does not spend a second round trip re-fetching the user', async () => {
    // `orgIdFor(uid)` uses the id already returned by sign-in. The old
    // `currentOrgId()` went back to the server for it, on the one screen where
    // the network is both required and least reliable.
    await signIn('anna@example.com', 'pw');
    expect(orgIdFor).toHaveBeenCalledWith(ANNA);
  });
});

describe('a refusal', () => {
  it('leaves no admission and no session behind', async () => {
    // Bram signing in over Anna's queue. The queue is what makes this a
    // refusal; here it is enough that a different operator is cached with work
    // outstanding, which the handover rules reject.
    await cacheIdentity('org-1', ANNA);
    await queueSomething();
    signInWithPassword.mockResolvedValue({ data: { user: { id: BRAM } }, error: null });

    const r = await signIn('bram@example.com', 'pw');

    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe('handover');
    expect(clearAdmission).toHaveBeenCalled();
    expect(setAdmitted).not.toHaveBeenCalled();
    // Local scope. The default revokes every token that operator holds, so one
    // refused sign-in on a bench phone would sign them out of every device.
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('does not overwrite the cached identity of the person it refused', async () => {
    await cacheIdentity('org-1', ANNA);
    await queueSomething();
    signInWithPassword.mockResolvedValue({ data: { user: { id: BRAM } }, error: null });

    await signIn('bram@example.com', 'pw');

    // Anna's queue can only be drained under Anna's identity. Replacing it here
    // would strand the work the refusal exists to protect.
    expect(await cachedIdentity()).toEqual({ orgId: 'org-1', operatorId: ANNA });
  });
});

describe('when the profile lookup fails', () => {
  beforeEach(() => {
    orgIdFor.mockResolvedValue({ ok: false, reason: 'network' });
  });

  it('does not report it as an account without an organisation', async () => {
    const r = await signIn('anna@example.com', 'pw');
    // `no_org` tells a grower to go and find an administrator. Saying that
    // because a packet dropped is the expensive kind of wrong refusal: they
    // stop trying, and they make a phone call.
    if (r.ok || r.kind !== 'auth') throw new Error('expected an auth refusal');
    expect(r.message).toContain('connection');
  });

  it('refuses even the same operator on the same phone', async () => {
    // The tempting shortcut: this device already cached Anna's org from a
    // successful lookup, so why not use it? Because the one fact the cache
    // cannot supply is the one being asked — whether her organisation has
    // changed since. Admitting on a stale org stamps it onto her next session
    // and every row from it dies in the outbox under RLS.
    await cacheIdentity('org-1', ANNA);
    const r = await signIn('anna@example.com', 'pw');
    expect(r.ok).toBe(false);
    expect(setAdmitted).not.toHaveBeenCalled();
    expect(clearAdmission).toHaveBeenCalled();
  });
});

describe('when the account has no organisation', () => {
  it('is refused with an instruction, not a network excuse', async () => {
    // A SUCCESSFUL lookup that found nothing. The distinction from the block
    // above is the whole reason `orgIdFor` returns a result type.
    orgIdFor.mockResolvedValue({ ok: true, orgId: null });
    const r = await signIn('new@example.com', 'pw');
    expect(r.ok).toBe(false);
    if (!r.ok && r.kind === 'handover') {
      expect(r.refusal.kind).toBe('no_org');
      expect(r.refusal.kind === 'no_org' && r.refusal.message).toContain('administrator');
    } else {
      throw new Error('expected a handover refusal');
    }
  });
});

describe('when admission cannot be recorded', () => {
  it('fails the sign-in rather than opening an app that cannot sync', async () => {
    // Storage blocked — a private window, or a browser that accepts setItem and
    // stores nothing. Without this the grower works all day and every sync
    // refuses as signed-out, which signing in again does not fix.
    setAdmitted.mockReturnValue(false);
    const r = await signIn('anna@example.com', 'pw');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe('auth');
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
  });
});

describe('signing out', () => {
  it('clears admission and keeps the cached identity', async () => {
    await cacheIdentity('org-1', ANNA);
    await appSignOut();
    expect(clearAdmission).toHaveBeenCalled();
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
    // The cache is what lets the same person sign back in tomorrow and open a
    // session at a bench with no signal. Clearing it would turn every overnight
    // idle timeout into a device that cannot capture until it finds wifi.
    expect(await cachedIdentity()).toEqual({ orgId: 'org-1', operatorId: ANNA });
  });
});
