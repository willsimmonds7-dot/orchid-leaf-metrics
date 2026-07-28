/**
 * Capture sessions — the unit a bench walk is recorded in.
 *
 * A session groups the captures taken in one pass along a bench, and it is the
 * only place the conditions common to those captures are recorded: which
 * operator, which device, which protocol version. That grouping is not
 * bookkeeping. When a batch of measurements later turns out to be biased — one
 * operator holding the phone lower, one device with a different field of view, a
 * protocol change halfway through a season — the session is the handle that lets
 * the bias be found and the affected rows be identified. Captures with no session
 * are captures whose systematic errors can never be attributed.
 *
 * Sessions therefore have to open OFFLINE. A greenhouse has no signal, and a
 * session that could not be created without the network would either block the
 * whole round or push every capture into no session at all. The organisation and
 * operator ids are cached on the device the last time it was online, and opened
 * sessions use the cache.
 */

import {
  createSession,
  endSession,
  getMeta,
  getOpenSession,
  setMeta,
} from '../db/database';
import { newUuid } from '../ids';
import type { CaptureSession, Uuid } from '../types';

/**
 * Bumped whenever the instructions given to the grower change in a way that
 * could move a measurement — camera height, what must be under the reticle, when
 * to shade the plant. Not for UI changes. Comparing growth rates across a
 * protocol change without knowing one happened is how a step in the data gets
 * mistaken for a step in the plants.
 */
export const PROTOCOL_VERSION = '1.0';

const META_ORG = 'organisation_id';
const META_OPERATOR = 'operator_id';

/**
 * How long an open session may stay open.
 *
 * A session is meant to be one walk along one bench. Left to itself it would
 * stay open across days, because nothing forces a grower to press "finish" — and
 * a session spanning a week is a grouping that no longer groups anything, which
 * silently destroys the attribution the session exists to provide. Eight hours
 * is longer than any real round and shorter than the gap to the next one.
 */
export const SESSION_MAX_AGE_MS = 8 * 60 * 60 * 1000;

export type SessionProblem = 'no_identity';

export type EnsureSessionResult =
  | { ok: true; session: CaptureSession; opened: boolean }
  | { ok: false; problem: SessionProblem };

export interface DeviceInfo {
  appVersion: string;
  deviceModel: string;
  benchId?: Uuid | null;
}

/**
 * Cache the identity a session needs, so later sessions can open with no signal.
 *
 * Called on the online path. Deliberately writes nothing when the argument is
 * null: a failed lookup must not erase a good cached value, or one sync attempt
 * against an expired token would leave the device unable to open a session at
 * the bench tomorrow.
 */
export async function cacheIdentity(orgId: string | null, operatorId: string | null): Promise<void> {
  if (orgId) await setMeta(META_ORG, orgId);
  if (operatorId) await setMeta(META_OPERATOR, operatorId);
}

export async function cachedIdentity(): Promise<{ orgId: string | null; operatorId: string | null }> {
  const [orgId, operatorId] = await Promise.all([getMeta(META_ORG), getMeta(META_OPERATOR)]);
  return { orgId, operatorId };
}

/**
 * The open session, opening one if there is none or if the current one is stale.
 *
 * A stale session is ended rather than abandoned. `endSession` stamps `ended_at`
 * and re-enqueues the row, so the server learns the round finished; simply
 * starting a new one would leave the old session open forever on the server and
 * make "sessions currently in progress" a meaningless number.
 *
 * Returns a problem rather than throwing when there is no cached organisation,
 * because that is a recoverable state with a specific instruction attached —
 * sign in once while online — and not an exception.
 */
export async function ensureOpenSession(
  device: DeviceInfo,
  now: number = Date.now(),
): Promise<EnsureSessionResult> {
  const existing = await getOpenSession();
  if (existing && !isStale(existing, now)) {
    return { ok: true, session: existing, opened: false };
  }
  if (existing) {
    await endSession(existing.id);
  }

  const { orgId, operatorId } = await cachedIdentity();
  if (!orgId) return { ok: false, problem: 'no_identity' };

  const session: CaptureSession = {
    id: newUuid(),
    organisationId: orgId,
    benchId: device.benchId ?? null,
    operatorId: operatorId,
    startedAt: new Date(now).toISOString(),
    endedAt: null,
    protocolVersion: PROTOCOL_VERSION,
    appVersion: device.appVersion,
    deviceModel: device.deviceModel,
  };
  await createSession(session);
  return { ok: true, session, opened: true };
}

/**
 * Whether a session has been open too long.
 *
 * An unparseable or future `startedAt` counts as stale. A device whose clock has
 * jumped is exactly the case where a session should be closed and reopened
 * rather than trusted, and treating a bad timestamp as fresh would keep the
 * broken session in use indefinitely.
 */
export function isStale(session: CaptureSession, now: number): boolean {
  const started = Date.parse(session.startedAt);
  if (!isFinite(started)) return true;
  const age = now - started;
  return age < 0 || age > SESSION_MAX_AGE_MS;
}
