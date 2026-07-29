/**
 * Supabase client.
 *
 * ## The security regression, stated plainly
 *
 * The native version put auth tokens in `expo-secure-store`, which is the iOS
 * keychain and Android EncryptedSharedPreferences — encrypted at rest, tied to
 * the device unlock. There is no browser equivalent. `localStorage` is plain
 * text readable by any script running on this origin, and every other web
 * storage API is the same. This is a genuine loss and the reason it is written
 * here rather than omitted: anyone who picks the phone up and opens the app is
 * signed in as whoever used it last, indefinitely.
 *
 * ## Why there is no idle timeout
 *
 * There was one — twelve hours, cleared on load and on return to the foreground.
 * It was removed deliberately on 2026-07-29, and this is the argument, because
 * it looks like a security feature being dropped for convenience.
 *
 * Signing in is the one operation in this app that requires a network. An idle
 * timeout therefore does not merely ask for a password; it asks for a password
 * at a moment nobody chose, which on a phone that spent the night in a
 * greenhouse office and is now at a bench with no signal means the day cannot be
 * worked at all. The timeout fires on the schedule of the clock and the remedy
 * is only available on the schedule of the signal, and those two are unrelated.
 * A grower who cannot capture is not a grower who captures carefully; the
 * measurements simply do not get taken.
 *
 * Against that, the thing the timeout defended: a phone left unattended and
 * still signed in. On this deployment each grower carries their own device, so
 * the person holding the phone is the person the token belongs to and captures
 * are attributed correctly whether or not a timeout ever fires. The defence was
 * against a threat this deployment does not have, at the cost of a failure mode
 * it does.
 *
 * **If phones are ever shared between growers, reinstate it.** The reasoning
 * above inverts completely: a stale session on a shared device stamps
 * `created_by` with the wrong person on every capture, and a wrongly attributed
 * measurement is exactly the silent kind of wrong this project refuses to
 * produce. The condition to watch for is a second operator, not a date.
 *
 * What remains, given the constraint:
 *
 *   - The anon key grants nothing on its own. Every table is behind RLS keyed on
 *     the caller's organisation, proven by the tenant-isolation tests in
 *     `tools/pg_harness`, so a lifted token is scoped to one org's data rather
 *     than to the database.
 *   - Sign-in is per-operator, so the token identifies a person and every
 *     capture carries `created_by`. A misused session is attributable.
 *   - Sign-out is explicit and always available in Settings, and it warns first
 *     if the queue is not empty.
 *
 * That is mitigation, not equivalence. If the operation ever handles data where
 * a lifted token is unacceptable, the answer is the native app, not a better web
 * storage API — there isn't one.
 *
 * ## Refresh
 *
 * autoRefreshToken is deliberately left ON but the engine also tolerates an
 * expired session, because a device can be offline for longer than the refresh
 * window. Sync failures caused by an expired token must surface as "sign in
 * again", not as rows silently rotting in the outbox.
 *
 * ## What can still end a session, now that this app does not
 *
 * Removing the timeout only removes OUR reason. Four others remain, and the
 * grower experiences all of them as the same thing — a password prompt on a
 * phone that may have no signal — so they are listed together.
 *
 *   1. **Supabase session settings.** Both "time-box user sessions" and
 *      "inactivity timeout" are unset on this project, which is the default: a
 *      session lasts indefinitely and a user may hold any number of them. They
 *      are paid-plan controls and this project is on the free tier, so they
 *      cannot be switched on by accident. If the project is ever upgraded,
 *      leaving them unset is a decision, not an omission — turning either on
 *      re-creates exactly the failure this file argues against, only server-side
 *      where the app cannot see it coming.
 *
 *   2. **Refresh tokens.** The access token expires hourly; the refresh token
 *      does not expire at all, but is single-use. A refresh whose response is
 *      lost — greenhouse wifi answering just slowly enough — spends the token
 *      without the phone storing the replacement. Supabase's reuse interval
 *      exists for precisely that and lets the same token be presented again for
 *      a short window, which is why it is left at the default rather than
 *      tightened.
 *
 *   3. **iOS storage eviction.** WebKit clears script-writable storage —
 *      localStorage, IndexedDB, service worker registrations — after seven days
 *      without interaction, which would take the session AND the admission
 *      marker with it. Home-screen web apps are exempt: they are not Safari and
 *      keep their own use counter, reset by opening the app. **So "installed to
 *      the home screen" is not a nicety here, it is what makes an indefinite
 *      session actually indefinite on iPhone.** A grower using this from a
 *      Safari tab gets signed out weekly and there is nothing this app can do
 *      about it. Whether OPFS — where the captures live — is covered by the same
 *      seven days is NOT documented by WebKit either way; the policy is written
 *      as "all script-writable storage" and enumerates IndexedDB, the Cache API
 *      and service worker registrations without mentioning OPFS. Assume it is
 *      covered until proven otherwise, because the failure it would produce is
 *      an unsent day of captures deleted without a message. That assumption
 *      costs nothing: the remedy is the same home-screen install.
 *
 *   4. **The grower tapping Sign out.** Which is the point, and is warned about
 *      first if the queue is not empty.
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL ?? '';
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY ?? '';

if (!url || !anonKey) {
  // Thrown at import, not swallowed. A missing env var otherwise presents as
  // every request failing with an opaque network error, which sends whoever is
  // debugging it to look at the greenhouse wifi.
  throw new Error(
    'VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY must be set at build time. ' +
      'Copy .env.example to .env.local for development, or set them in the ' +
      "host's environment for a deploy.",
  );
}

export const supabase: SupabaseClient = createClient(url, anonKey, {
  auth: {
    storage: globalThis.localStorage,
    autoRefreshToken: true,
    persistSession: true,
    // No URL session detection. This app signs in with a password, not a magic
    // link or OAuth redirect, so there is never a token in the URL — and
    // leaving detection on means any hash fragment a user happens to arrive
    // with gets parsed as a credential.
    detectSessionInUrl: false,
  },
});

export const CAPTURES_BUCKET = 'captures';

/**
 * Storage key layout must match the RLS policy in 20260728000002_rls.sql, which
 * authorises from the FIRST path segment. Changing this shape silently breaks
 * uploads with a permission error, so it lives in one function.
 */
export function storageKey(orgId: string, sessionId: string, captureUuid: string): string {
  return `${orgId}/${sessionId}/${captureUuid}.jpg`;
}

/**
 * The organisation of a known user id.
 *
 * Returns a RESULT rather than `string | null`, and the distinction is the point.
 * "Looked, and this account has no organisation" is a refusal a grower must act
 * on by calling an administrator. "Could not look" is a wifi drop. Collapsing
 * both to null — which the old `currentOrgId` did — meant a legitimate operator
 * on greenhouse wifi was told their account was broken, which is the most
 * expensive possible wrong answer: they stop trying, and they phone someone.
 */
export type OrgLookup =
  | { ok: true; orgId: string | null }
  | { ok: false; reason: string };

export async function orgIdFor(uid: string): Promise<OrgLookup> {
  const { data, error } = await supabase
    .from('profiles')
    .select('organisation_id')
    .eq('id', uid)
    .single();
  // PGRST116 is "no rows" from PostgREST's `.single()`. That is a successful
  // lookup with an answer of "no profile", not a failure — an account created
  // without a profile row is exactly the `no_org` case, and treating it as a
  // network error would tell the grower to find better signal forever.
  if (error && error.code !== 'PGRST116') return { ok: false, reason: error.message };
  return { ok: true, orgId: data?.organisation_id ?? null };
}

/** The org of whoever is signed in. Costs an extra round trip; prefer `orgIdFor`. */
export async function currentOrgId(): Promise<string | null> {
  const { data: userRes } = await supabase.auth.getUser();
  const uid = userRes?.user?.id;
  if (!uid) return null;
  const r = await orgIdFor(uid);
  return r.ok ? r.orgId : null;
}

export async function hasValidSession(): Promise<boolean> {
  const { data } = await supabase.auth.getSession();
  return !!data.session;
}

// ------------------------------------------------------------------ admission

/**
 * Admission — the app's own record of who has passed the handover check.
 *
 * A Supabase session is NOT sufficient evidence that someone may use this app.
 * `signInWithPassword` writes the session to localStorage the moment the
 * password is verified, and the handover rules are evaluated afterwards, over
 * two network round trips. Between those two moments the phone holds a live
 * session belonging to someone the app is about to refuse. If the browser is
 * killed in that window — or the tab is closed, or iOS reclaims it — the next
 * launch would find a perfectly valid session and let them straight in, past
 * the check that was still running when the power went.
 *
 * So admission is recorded separately and only after `cacheIdentity` has
 * succeeded, and it records WHICH operator was admitted. A session whose user
 * does not match the admitted id is treated as signed out. The failure mode is
 * a spurious sign-in prompt, which costs a minute; the mode it prevents is
 * silent misattribution, which costs a season.
 */
const ADMITTED_KEY = 'orchid.admittedOperator';

export function admittedOperatorId(): string | null {
  try {
    return localStorage.getItem(ADMITTED_KEY);
  } catch {
    return null;
  }
}

/**
 * Record an admission, and say whether it stuck.
 *
 * The read-back is not paranoia about localStorage. Failing to write here is
 * silently catastrophic in a specific way: the caller would report a successful
 * sign-in, the grower would work all day, and every `sync()` would refuse with
 * 'signed-out' because `isAdmitted()` reads nothing — an unrecoverable loop,
 * since signing in again fails identically. Better to fail the sign-in at the
 * one moment there is a person watching who can be told why.
 */
export function setAdmitted(operatorId: string): boolean {
  try {
    localStorage.setItem(ADMITTED_KEY, operatorId);
    // Read back rather than trusting the write. Safari in private mode has
    // historically accepted `setItem` and stored nothing, which is the failure
    // this guards against — a throw would have been easy.
    return localStorage.getItem(ADMITTED_KEY) === operatorId;
  } catch {
    return false;
  }
}

export function clearAdmission(): void {
  try {
    localStorage.removeItem(ADMITTED_KEY);
  } catch {
    // Nothing to do. A stale marker is harmless on its own: it only admits
    // someone when a live session for that same operator also exists.
  }
}

/**
 * Whether there is a session AND it belongs to the operator this app admitted.
 *
 * This, not `hasValidSession`, is what the shell gates on.
 */
export async function isAdmitted(): Promise<boolean> {
  const { data } = await supabase.auth.getSession();
  const uid = data.session?.user?.id;
  if (!uid) return false;
  return admittedOperatorId() === uid;
}

// ------------------------------------------------------------- stale marker

/**
 * Remove the last-active timestamp written by the idle timeout that used to
 * live here.
 *
 * Kept, briefly, rather than dropped: every device that has run a previous
 * build carries `orchid.lastActive` in localStorage, and a key nothing reads is
 * a key someone will later find and reason about. Clearing it on load makes the
 * absence of the timeout observable in the storage inspector rather than
 * something to be inferred from the source.
 *
 * Safe to delete once every device in use has launched a build dated after
 * 2026-07-29.
 */
export function clearLegacyIdleMarker(): void {
  try {
    localStorage.removeItem('orchid.lastActive');
  } catch {
    // Storage unavailable. `storageAvailable()` already refuses to start the
    // app in that case, so there is nothing to add here.
  }
}
