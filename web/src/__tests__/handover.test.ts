/**
 * Handover rules.
 *
 * These decide who may sign in on a shared bench phone. The failure they exist
 * to prevent is silent: `sync_annotation` stamps `created_by` with `auth.uid()`
 * at sync time, so a second operator signing in over a first operator's queue
 * files that work under their own name, with no error anywhere and RLS
 * perfectly satisfied. See handover.ts.
 *
 * The asymmetry these tests are written around: a wrong refusal costs a grower
 * a minute and a phone call. A wrong acceptance costs the dataset its
 * attribution permanently, and nothing downstream can detect it. So the
 * boundary cases lean towards refusing, and the tests below assert that
 * directly rather than only checking the happy path.
 */

import { describe, expect, it } from 'vitest';
import { handoverDecision, signOutWarning, type HandoverFacts } from '../sync/handover';

const ANNA = 'anna-uuid';
const BRAM = 'bram-uuid';
const ORG = 'org-1';
const OTHER_ORG = 'org-2';

function facts(over: Partial<HandoverFacts> = {}): HandoverFacts {
  return {
    queuedRows: 0,
    queuedCaptures: 0,
    cachedOperatorId: ANNA,
    incomingOperatorId: ANNA,
    cachedOrgId: ORG,
    incomingOrgId: ORG,
    ...over,
  };
}

describe('handoverDecision', () => {
  it('lets the same operator back in over their own queue', () => {
    // The commonest case by far: Anna taps Sign out at the end of a shift, or
    // her browser storage is cleared, and she signs back in the next morning on
    // top of a queue she could not drain in a greenhouse with no signal.
    expect(handoverDecision(facts({ queuedRows: 40 })).kind).toBe('ok');
  });

  it('lets a different operator in when nothing is queued', () => {
    expect(
      handoverDecision(facts({ queuedRows: 0, incomingOperatorId: BRAM })).kind,
    ).toBe('ok');
  });

  // The whole reason this module exists.
  it('refuses a different operator when work is queued', () => {
    const d = handoverDecision(facts({ queuedRows: 12, incomingOperatorId: BRAM }));
    expect(d.kind).toBe('queue_belongs_to_other');
  });

  // The count quoted is the CAPTURE count, not the outbox depth. A round of
  // twelve captures leaves a capture row and an annotation row each, so the
  // outbox holds twenty-four; telling a grower there are twenty-four captures
  // to recover would send them looking for photographs that never existed.
  it('names the number of captures at stake, not the number of rows', () => {
    const d = handoverDecision(
      facts({ queuedRows: 24, queuedCaptures: 12, incomingOperatorId: BRAM }),
    );
    expect(d.kind === 'queue_belongs_to_other' && d.message).toContain('12 captures');
    expect(d.kind === 'queue_belongs_to_other' && d.message).not.toContain('24');
  });

  it('says "1 capture", not "1 captures"', () => {
    const d = handoverDecision(facts({ queuedRows: 2, queuedCaptures: 1, incomingOperatorId: BRAM }));
    expect(d.kind === 'queue_belongs_to_other' && d.message).toContain('1 capture');
    expect(d.kind === 'queue_belongs_to_other' && d.message).not.toContain('1 captures');
  });

  // A queue of edited plants or a closed session holds no photographs, and
  // saying "captures" would be a small lie in a message asking someone to go
  // and find a colleague.
  it('does not call non-capture rows captures', () => {
    const d = handoverDecision(facts({ queuedRows: 3, queuedCaptures: 0, incomingOperatorId: BRAM }));
    expect(d.kind === 'queue_belongs_to_other' && d.message).toContain('3 unsent records');
    expect(d.kind === 'queue_belongs_to_other' && d.message).not.toContain('capture');
  });

  it('says "1 unsent record", not "1 unsent records"', () => {
    const d = handoverDecision(facts({ queuedRows: 1, queuedCaptures: 0, incomingOperatorId: BRAM }));
    expect(d.kind === 'queue_belongs_to_other' && d.message).toContain('1 unsent record ');
    expect(d.kind === 'queue_belongs_to_other' && d.message).not.toContain('1 unsent records');
  });

  // A refusal that mentions photographs when there are none teaches the reader
  // to disbelieve the next refusal, which is the one that matters.
  it('does not promise photographs when the queue holds none', () => {
    const d = handoverDecision(facts({ queuedRows: 3, queuedCaptures: 0, incomingOperatorId: BRAM }));
    expect(d.kind === 'queue_belongs_to_other' && d.message).not.toContain('photographs');
    expect(d.kind === 'queue_belongs_to_other' && d.message).toContain('under your name.');
  });

  it('does mention photographs when captures are at stake', () => {
    const d = handoverDecision(facts({ queuedRows: 6, queuedCaptures: 3, incomingOperatorId: BRAM }));
    expect(d.kind === 'queue_belongs_to_other' && d.message).toContain('photographs');
  });

  // The gate is the row count, never the capture count. A queue of rows with no
  // captures in it still belongs to someone.
  it('refuses on rows alone, with no captures among them', () => {
    expect(
      handoverDecision(facts({ queuedRows: 4, queuedCaptures: 0, incomingOperatorId: BRAM })).kind,
    ).toBe('queue_belongs_to_other');
  });

  // A different organisation is reported separately because the remedy is
  // different: those rows cannot be sent under this account at all, so the
  // instruction is not "sync first" but "this is not your phone yet".
  it('distinguishes a different organisation from a different colleague', () => {
    const d = handoverDecision(
      facts({ queuedRows: 5, incomingOperatorId: BRAM, incomingOrgId: OTHER_ORG }),
    );
    expect(d.kind).toBe('wrong_org');
  });

  // Same person, different org: a real state — an operator moved between
  // organisations while this phone still held their old work. The queue is
  // still unsendable under the new token, so org takes precedence over the
  // matching operator id.
  it('refuses even the same operator when their organisation has changed', () => {
    const d = handoverDecision(
      facts({ queuedRows: 5, incomingOperatorId: ANNA, incomingOrgId: OTHER_ORG }),
    );
    expect(d.kind).toBe('wrong_org');
  });

  // Checked ahead of everything, including the empty-queue shortcut.
  // `ensureOpenSession` refuses without a cached org, so this account would
  // authenticate here and then fail at the bench, offline, with a message about
  // syncing that nobody present can act on.
  it('refuses an account with no organisation, even on a clean phone', () => {
    const d = handoverDecision(
      facts({ queuedRows: 0, cachedOrgId: null, incomingOrgId: null }),
    );
    expect(d.kind).toBe('no_org');
  });

  it('refuses an account with no organisation ahead of any queue complaint', () => {
    const d = handoverDecision(
      facts({ queuedRows: 30, incomingOperatorId: BRAM, incomingOrgId: null }),
    );
    expect(d.kind).toBe('no_org');
  });

  // A phone that has never been online has no cached operator to compare
  // against. Refusing would make a brand-new device unusable; there is also
  // nothing at stake, because a queue cannot exist before a first session and a
  // first session cannot open without a cached org.
  it('admits the first operator on a device with no cached identity', () => {
    const d = handoverDecision(
      facts({ queuedRows: 0, cachedOperatorId: null, cachedOrgId: null }),
    );
    expect(d.kind).toBe('ok');
  });

  // The uncomfortable one, and it is deliberate. A queue exists but the device
  // forgot who owns it — a meta row lost, or a build that predates operator
  // caching. The queue provably belongs to SOMEONE, and it is not knowably this
  // person, so it is treated as theirs to reclaim rather than as free.
  it('refuses a queue whose owner the device has forgotten', () => {
    const d = handoverDecision(facts({ queuedRows: 7, cachedOperatorId: null }));
    expect(d.kind).toBe('queue_belongs_to_other');
  });

  // Guards the shortcut against a negative or nonsense count rather than
  // treating "not positive" as "not empty" and refusing everyone.
  it('treats a zero or negative queue as empty', () => {
    expect(handoverDecision(facts({ queuedRows: 0, incomingOperatorId: BRAM })).kind).toBe('ok');
    expect(handoverDecision(facts({ queuedRows: -1, incomingOperatorId: BRAM })).kind).toBe('ok');
  });
});

describe('signOutWarning', () => {
  it('says nothing when there is nothing to strand', () => {
    expect(signOutWarning(0, 0)).toBeNull();
  });

  it('warns, with a count, when captures are still queued', () => {
    expect(signOutWarning(6, 3)).toContain('3 captures');
  });

  it('warns about rows that are not captures without calling them captures', () => {
    expect(signOutWarning(2, 0)).toContain('2 unsent records');
  });

  it('promises nothing is deleted, because nothing is', () => {
    // The local database and OPFS both survive a sign-out. If that ever stops
    // being true this assertion is the thing that should be revisited, not the
    // sentence quietly softened.
    expect(signOutWarning(6, 3)).toContain('Nothing will be deleted');
  });
});
