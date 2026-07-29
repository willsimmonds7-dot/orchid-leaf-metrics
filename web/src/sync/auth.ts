/**
 * Sign in and sign out.
 *
 * ## Signing in needs the network; using the app does not
 *
 * This is the whole shape of the thing. `signInWithPassword` is an HTTP call and
 * there is no offline equivalent — a password cannot be verified against a
 * server the phone cannot reach, and verifying it locally would mean storing
 * something that verifies it locally, which is the same as not having a password
 * at all. So sign-in is the one screen that requires signal.
 *
 * Everything after it does not. Supabase persists the session to localStorage
 * and `persistSession` keeps it across launches, so a grower signs in at the
 * office and walks a bench with no signal all day. The token expiring during
 * that day is not a problem either: captures are written locally regardless and
 * `sync()` reports `'signed-out'` rather than discarding anything.
 *
 * Nothing here ends a session on a timer. A device stays signed in until
 * someone taps Sign out — see the idle-timeout section in supabaseClient.ts for
 * why, and for the condition under which that has to be revisited.
 *
 * ## Why sign-in does more than authenticate
 *
 * `ensureOpenSession` refuses without a cached `organisation_id`, and it is
 * called at the bench where there is no network to fetch one. So the org must be
 * resolved and cached HERE, at the one moment the phone is definitely online and
 * a person is definitely watching. An account that authenticates but has no
 * organisation is refused at this screen rather than at the first capture — see
 * `handoverDecision`'s `no_org` branch.
 *
 * ## Why sign-in can be refused after the password was correct
 *
 * See handover.ts. A phone holding another operator's unsent captures must not
 * accept a new operator, because the sync RPC stamps `created_by` from the token
 * that happens to be present when the rows finally go up. When that refusal
 * fires, the just-created Supabase session is torn down again — leaving it in
 * place would mean the app was signed in as someone the app has decided must not
 * proceed, which is a worse state than either.
 *
 * ## Why a Supabase session is not enough to be signed in
 *
 * There is a window, unavoidably. `signInWithPassword` writes a valid session to
 * localStorage as soon as the password checks out, and the handover rules can
 * only be evaluated after that — they need the operator id it returns, and a
 * profile lookup on top. For those few hundred milliseconds the phone holds a
 * session belonging to someone who may be about to be refused.
 *
 * So this module marks admission separately, via `setAdmitted`, and only once
 * every check has passed. The shell gates on `isAdmitted()`, not on
 * `hasValidSession()`. A phone killed inside that window comes back holding a
 * perfectly valid session and no admission, and asks for the password again —
 * which is the whole point, because the alternative is that it comes back
 * holding a session the handover rules never got to reject.
 */

import { clearAdmission, orgIdFor, setAdmitted, supabase } from './supabaseClient';
import { cacheIdentity, cachedIdentity } from '../capture/session';
import { pendingCounts } from '../db/database';
import { handoverDecision, signOutWarning, type Handover } from './handover';

export type SignInResult =
  | { ok: true }
  /** Credentials rejected, or the network never answered. */
  | { ok: false; kind: 'auth'; message: string }
  /** Authenticated, then refused by the handover rules. Session torn down. */
  | { ok: false; kind: 'handover'; refusal: Handover };

export interface QueueSummary {
  /** Every outbox row, of every entity. This is what gates a handover. */
  total: number;
  /** Capture rows only. This is what the grower is told, because it is what they did. */
  captures: number;
}

export async function queueSummary(): Promise<QueueSummary> {
  const counts = await pendingCounts();
  return {
    total: Object.values(counts).reduce((a, b) => a + b, 0),
    captures: counts.capture ?? 0,
  };
}

export async function signIn(email: string, password: string): Promise<SignInResult> {
  const { data, error } = await supabase.auth.signInWithPassword({
    email: email.trim(),
    password,
  });

  if (error || !data.user) {
    return {
      ok: false,
      kind: 'auth',
      // Supabase returns the same "Invalid login credentials" for a wrong
      // password and an unknown address, deliberately, and that is not softened
      // here. A network failure is distinguished though, because the remedy is
      // completely different and a grower staring at "invalid credentials" on a
      // greenhouse wifi drop will retype a correct password until they are
      // locked out.
      message: isOffline(error)
        ? 'Could not reach the server. Signing in is the one thing that needs a connection — once signed in, the app works offline all day. Try again where there is signal.'
        : (error?.message ?? 'Sign-in failed.'),
    };
  }

  const uid = data.user.id;
  const [lookup, { orgId: cachedOrgId, operatorId: cachedOperatorId }, queued] = await Promise.all([
    // `orgIdFor(uid)` rather than `currentOrgId()`: the id is already in hand
    // from the sign-in response, and `currentOrgId` would spend another network
    // round trip re-fetching the user to learn it — on the one screen where the
    // network is both required and least reliable.
    orgIdFor(uid),
    cachedIdentity(),
    queueSummary(),
  ]);

  if (!lookup.ok) {
    // The profile lookup failed, which is a different thing from an account
    // with no organisation, and the two must not be conflated — `no_org` sends
    // the grower to find an administrator, and doing that over a dropped packet
    // is a wrong refusal of the expensive kind. This is the fix: a failed
    // lookup gets its own message, naming the connection, and a retry.
    //
    // There is NO fallback to the cached org, and the omission is deliberate.
    // Letting the same operator through on their cached org looks safe — the
    // cache was written by a successful lookup for this very person — but the
    // one fact it cannot tell us is the one being asked: whether their
    // organisation has changed since. Admitting on a stale org stamps that org
    // onto their next session, and every row from it is then rejected by RLS,
    // row by row, until it dies in the outbox. That is precisely the case
    // `wrong_org` exists to refuse honestly, arriving through a side door.
    //
    // The cost of the strict reading is a retry when the wifi hiccups on the
    // one screen that already requires a connection. The cost of the loose one
    // is a day of captures that cannot be sent and nobody knows it yet.
    await tearDown();
    return {
      ok: false,
      kind: 'auth',
      message:
        'Signed in, but this phone could not read your account details — usually a weak connection. Nothing has been changed. Try again where the signal is better.',
    };
  }

  const decision = handoverDecision({
    queuedRows: queued.total,
    queuedCaptures: queued.captures,
    cachedOperatorId,
    incomingOperatorId: uid,
    cachedOrgId,
    incomingOrgId: lookup.orgId,
  });

  if (decision.kind !== 'ok') {
    await tearDown();
    return { ok: false, kind: 'handover', refusal: decision };
  }

  // `lookup.orgId` is non-null here — `handoverDecision` returns `no_org`
  // otherwise, which is not 'ok'. `cacheIdentity` ignores nulls anyway, so a
  // regression there degrades to "keeps the old value" rather than to a wiped
  // identity at a bench.
  return await admit(lookup.orgId as string, uid);
}

/**
 * The last two steps of a successful sign-in, in this order.
 *
 * `cacheIdentity` first, `setAdmitted` second. Admission is the app's promise
 * that this operator has passed every check AND that the device now holds their
 * identity; marking it before the cache is written would leave a window where a
 * kill admits an operator whose org the bench cannot see, and `ensureOpenSession`
 * would refuse at the first capture with no network to fix it.
 */
async function admit(orgId: string, operatorId: string): Promise<SignInResult> {
  await cacheIdentity(orgId, operatorId);
  if (!setAdmitted(operatorId)) {
    // The marker did not stick, so nothing downstream would consider this
    // session usable: `sync()` would refuse as 'signed-out' every time, and the
    // grower would discover it hours later with a full queue and no way out but
    // a sign-in that fails the same way. Refused here instead, while there is
    // someone to tell.
    await tearDown();
    return {
      ok: false,
      kind: 'auth',
      message:
        'This browser will not let the app remember that you signed in — usually a private window, or storage blocked for this site. Open the app in a normal window and try again.',
    };
  }
  return { ok: true };
}

/**
 * Undo a session that was created but not admitted.
 *
 * Admission is cleared first and unconditionally, because it is local and
 * cannot fail in a way that matters, whereas `signOut` is a network call that
 * can. If the request never lands, the token stays valid on the server — but
 * with no admission marker this app will not use it, and the shell will show
 * the sign-in screen. The refusal holds either way.
 */
async function tearDown(): Promise<void> {
  clearAdmission();
  // `scope: 'local'`. The default is 'global', which revokes every refresh
  // token that operator holds — so one refused sign-in on a shared bench phone
  // would silently sign them out of every other device they own, including the
  // one someone is mid-review on. The problem here is this phone, not them.
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) {
    // Logged rather than thrown. The caller is returning a refusal to a person
    // standing in a greenhouse and there is nothing useful they could do with
    // this; the admission marker above is what actually enforces the refusal.
    console.warn('sign-out after refusal did not complete cleanly', error);
  }
}

/**
 * Sign out, having already shown `signOutWarning` if there was one.
 *
 * The local database is NOT cleared. Every photograph and every queued row
 * stays exactly where it is, because the person signing back in is nearly
 * always the same person and clearing would turn a shift change into data loss.
 * The cached org and operator are also left alone: they are what lets
 * `ensureOpenSession` work offline, and re-signing-in rewrites them anyway.
 */
export async function signOut(): Promise<void> {
  await tearDown();
}

/**
 * The warning to show before sign-out, or null if the queue is empty.
 *
 * Note what this does NOT do: it does not end the open capture session. That
 * looks like the tidy thing to do, and it would be a trap — `endSession`
 * enqueues the session row, so signing out over an empty queue would CREATE a
 * queued row, and the next operator would be refused with a message about
 * unsent work that the sign-out itself invented. The open session is handled
 * where it belongs, at the next capture, by `belongsTo` in capture/session.ts.
 */
export async function pendingSignOutWarning(): Promise<string | null> {
  const q = await queueSummary();
  return signOutWarning(q.total, q.captures);
}

function isOffline(error: unknown): boolean {
  if (!navigator.onLine) return true;
  const m = String((error as { message?: string } | null)?.message ?? '').toLowerCase();
  // Supabase surfaces a fetch failure as a generic TypeError message that
  // differs between engines, so this matches on the shapes rather than one.
  return m.includes('fetch') || m.includes('network') || m.includes('load failed');
}
