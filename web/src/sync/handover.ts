/**
 * Who may sign in, and who may sign out, on a shared phone.
 *
 * This file exists because of one specific silent failure. `sync_annotation`
 * (20260728000003_sync_rpc.sql) stamps `created_by` with `auth.uid()` — whoever
 * is signed in AT SYNC TIME, not whoever took the measurement. The session row
 * is different: `operator_id` is baked into the payload when the session opens
 * and travels unchanged. So on a phone passed between people:
 *
 *   Anna signs in, walks a bench offline, queues fifty captures. She hands the
 *   phone to Bram. Bram signs in, the phone finds signal, and every one of
 *   Anna's annotations arrives attributed to Bram — while the session row those
 *   same captures belong to still says Anna.
 *
 * Nothing errors. RLS is satisfied, because both operators are in the same
 * organisation. The rows land, the counts look right, and the dataset now
 * disagrees with itself about who did the work. `created_by` is precisely the
 * column you would reach for to find a mislabelling operator, so corrupting it
 * damages the one tool that finds the damage.
 *
 * The rule is therefore: a queued outbox is Anna's, and it must be drained
 * under Anna's token before anyone else signs in. That is a refusal a grower
 * can act on — connect and sync, or hand the phone back — and it costs a
 * minute. The alternative costs a season of attribution nobody knows is wrong.
 *
 * Kept pure and free of imports on purpose. `sync/supabaseClient.ts` throws at
 * import when the env vars are absent, which is correct for the app and fatal
 * for a test file; this module is the part that needs testing, so it must be
 * importable on its own.
 */

export interface HandoverFacts {
  /**
   * Rows waiting in the outbox, of every kind. Anything above zero means unsent
   * work, and this — not the capture count — is what decides a refusal. Only
   * `sync_annotation` stamps `created_by`, so in principle a queue of nothing
   * but plant edits is harmless; the gate is deliberately wider than the known
   * hazard, because the hazard is a property of one RPC that a later migration
   * could extend without anyone thinking about this file.
   */
  queuedRows: number;
  /**
   * How many of those rows are captures. Used only to word the message, never
   * to decide. A round of twelve captures puts a capture row AND an annotation
   * row in the outbox, so `queuedRows` is roughly double what a grower would
   * count on the bench, and quoting it as a number of captures would be a
   * quiet lie in a message someone is being asked to act on.
   */
  queuedCaptures: number;
  /** The operator this device last cached — the person the queue belongs to. */
  cachedOperatorId: string | null;
  /** The operator who has just authenticated. */
  incomingOperatorId: string;
  /** The organisation cached on this device, if it has ever been online. */
  cachedOrgId: string | null;
  /** The organisation the incoming operator's profile names. */
  incomingOrgId: string | null;
}

export type Handover =
  /** Same person, or nothing at stake. Proceed and cache the identity. */
  | { kind: 'ok' }
  /** A different operator with unsent work on the device. Refused. */
  | { kind: 'queue_belongs_to_other'; queuedRows: number; message: string }
  /** A different ORGANISATION with unsent work. Refused harder — see below. */
  | { kind: 'wrong_org'; queuedRows: number; message: string }
  /** The account is not attached to an organisation at all. */
  | { kind: 'no_org'; message: string };

export function handoverDecision(f: HandoverFacts): Handover {
  // Checked before anything else. An operator with no organisation can sign in
  // happily and then fail at the first capture, because `ensureOpenSession`
  // refuses without a cached org — and it would fail at the bench, offline,
  // with a message about syncing that this person cannot act on. Better to
  // refuse at the one moment there is a network and a person looking at a form.
  if (!f.incomingOrgId) {
    return {
      kind: 'no_org',
      message:
        'This account is not attached to an organisation yet, so it cannot open a capture session. An administrator has to add it before this phone can record anything.',
    };
  }

  // Nothing queued: any switch is free, including a switch of organisation.
  // The caches are simply replaced.
  if (f.queuedRows <= 0) return { kind: 'ok' };

  // The organisation is checked BEFORE the operator, and the order is the whole
  // correctness of this function. An operator who has moved between
  // organisations still matches `cachedOperatorId`, so an operator-first check
  // waves them through onto a queue their new token cannot send — the exact
  // case a same-person shortcut looks safest for.
  //
  // It is separated from the colleague case because the remedy differs. Under
  // RLS these rows would be rejected rather than misattributed, but rejected
  // row by row, burning an attempt each cycle until they hit MAX_ATTEMPTS and
  // land in dead() — which reads as data loss to whoever comes looking. The
  // honest instruction is that this phone still holds another organisation's
  // work.
  if (f.cachedOrgId && f.incomingOrgId !== f.cachedOrgId) {
    return {
      kind: 'wrong_org',
      queuedRows: f.queuedRows,
      message: fill(
        f,
        'This phone is still holding %s from a different organisation. Those cannot be sent under this account and must not be discarded. Whoever took them has to sign in here, on this phone, while it has signal.',
      ),
    };
  }

  // Same organisation and the same person returning — still the common case
  // even though nothing signs anyone out on a timer any more. Someone who taps
  // Sign out at the end of a shift, or whose browser storage was cleared, comes
  // back the next morning on top of a queue they could not drain in a
  // greenhouse with no signal.
  if (f.cachedOperatorId && f.cachedOperatorId === f.incomingOperatorId) {
    return { kind: 'ok' };
  }

  // Same organisation, different person. The dangerous, silent one.
  return {
    kind: 'queue_belongs_to_other',
    queuedRows: f.queuedRows,
    message: fill(
      f,
      'This phone is still holding %s taken by someone else. Signing in now would file their work under your name' +
        // The clause about photographs is dropped when there are none. A queue
        // of plant edits produces this same refusal, correctly, and telling
        // someone their colleague's photographs are at stake would send them
        // hunting for images that were never taken — which is how a true
        // warning teaches people to disbelieve the next one.
        (f.queuedCaptures >= 1
          ? ' — the photographs would arrive attributed to you while the session they belong to names them.'
          : '.') +
        ' They need to sign in here and sync first; it takes a moment once the phone has signal.',
    ),
  };
}

/**
 * Whether it is safe to sign out.
 *
 * Signing out does not delete anything — the photographs are in OPFS and the
 * rows are in SQLite, and both survive. The problem is that they can then only
 * be sent by someone signing back in, and `handoverDecision` will refuse anyone
 * else. So a sign-out over a full queue does not lose data, it strands it, and
 * the person best placed to prevent that is the one holding the phone.
 *
 * This returns a warning rather than a refusal. A grower whose shift has ended
 * in a greenhouse with no signal has no way to drain the queue and must still
 * be able to hand the phone over; blocking them would only teach the team to
 * clear site data, which WOULD lose the photographs.
 */
export function signOutWarning(queuedRows: number, queuedCaptures: number): string | null {
  if (queuedRows <= 0) return null;
  return fill(
    { queuedRows, queuedCaptures },
    'This phone is still holding %s that have not been sent. Nothing will be deleted, but until you sign back in and sync, no one else can send them — and no one else can use this phone to capture, because the queue would be filed under their name.',
  );
}

/**
 * Substitute a truthful noun phrase for %s.
 *
 * Captures are named when there are any, because that is the thing the grower
 * remembers doing and can count. When the queue holds no captures — an edited
 * plant, a settings change, a session that was closed but never sent — it says
 * "records", because calling those captures would send someone looking for
 * photographs that do not exist.
 */
function fill(f: { queuedRows: number; queuedCaptures: number }, template: string): string {
  const n = f.queuedCaptures;
  const phrase =
    n >= 1
      ? n === 1
        ? '1 capture'
        : `${n} captures`
      : f.queuedRows === 1
        ? '1 unsent record'
        : `${f.queuedRows} unsent records`;
  return template.replace('%s', phrase);
}
