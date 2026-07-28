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
 * here rather than omitted: a shared greenhouse phone is not a personal device,
 * and anyone who picks it up and opens the app is signed in as whoever used it
 * last.
 *
 * What is done about it, given the constraint:
 *
 *   - `AUTOSIGNOUT_MS` ends the session after a period of inactivity, so a phone
 *     left on a bench does not stay signed in indefinitely. This is enforced in
 *     `touchSession`/`enforceIdleTimeout` rather than by Supabase, which has no
 *     idle concept of its own.
 *   - The anon key grants nothing on its own. Every table is behind RLS keyed on
 *     the caller's organisation, proven by the tenant-isolation tests in
 *     `tools/pg_harness`, so a lifted token is scoped to one org's data rather
 *     than to the database.
 *   - Sign-in is per-operator, so the token identifies a person and every
 *     capture carries `created_by`. A misused session is attributable.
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

// -------------------------------------------------------------- idle timeout

/** Twelve hours: longer than a shift, shorter than a phone left in a drawer. */
export const AUTOSIGNOUT_MS = 12 * 60 * 60 * 1000;

const LAST_ACTIVE_KEY = 'orchid.lastActive';

export function touchSession(): void {
  try {
    localStorage.setItem(LAST_ACTIVE_KEY, String(Date.now()));
  } catch {
    // Private browsing, or storage revoked mid-session. The timeout stops
    // working, which is only dangerous if it is silent — `storageAvailable()`
    // refuses to start the app when storage is unusable, so reaching here means
    // it was lost after startup and the next launch will be blocked.
  }
}

/**
 * Sign out if the app has not been touched for AUTOSIGNOUT_MS. Returns true if
 * it signed out, so the shell can route to the sign-in screen.
 *
 * Called on load and on every return to the foreground rather than on a timer:
 * a timer does not run while the tab is discarded, which is exactly the
 * situation this is defending against.
 */
export async function enforceIdleTimeout(): Promise<boolean> {
  let last: number;
  try {
    last = Number(localStorage.getItem(LAST_ACTIVE_KEY) ?? 0);
  } catch {
    return false;
  }
  // A missing marker is treated as fresh, not as stale. Signing a grower out
  // because the first-ever launch has no timestamp would be a bug that only
  // ever hits new devices, on their first morning.
  if (!last || Date.now() - last < AUTOSIGNOUT_MS) {
    touchSession();
    return false;
  }
  // Admission is cleared BEFORE the network call. `signOut` reaches the server
  // to revoke the token and can fail on a phone with no signal; if the marker
  // were cleared afterwards, an idle timeout in a greenhouse would leave the
  // phone admitted. Clearing first means the worst case is a token that is
  // still valid on the server but unusable here, which is the safe direction.
  clearAdmission();
  // `scope: 'local'` — see `signOut` in auth.ts. A timeout on one phone must
  // not sign the same operator out of the office laptop they left mid-review.
  await supabase.auth.signOut({ scope: 'local' });
  touchSession();
  return true;
}
