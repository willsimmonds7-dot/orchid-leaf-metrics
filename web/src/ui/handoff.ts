/**
 * What the capture screen hands to the measure screen.
 *
 * On the native app this travelled as expo-router params. The browser has three
 * candidate channels and only one of them is honest about the thing that
 * matters, so the choice is worth writing down.
 *
 *   The URL. Rejected. The frozen scale is a JSON object; putting it in the
 *   query string makes it editable by anyone who can see the address bar, and a
 *   grower who "fixes" a pot diameter there would produce a measurement
 *   attributed to a setup that never existed.
 *
 *   React Router's in-memory location state. Necessary but not sufficient: it
 *   is gone after a reload, and on iOS the browser may discard and restore the
 *   tab at any point while the phone is in a pocket between benches.
 *
 *   sessionStorage, keyed by the capture uuid. Used. It survives a reload of
 *   the same tab, which is the case that actually happens, and it is scoped to
 *   the tab so a second tab cannot pick up another round's scale.
 *
 * The important property is what happens when ALL of them are empty — a link
 * opened fresh, or a tab restored after days. In that case the measure screen
 * does NOT reconstruct the scale by re-reading settings. It falls back to
 * pixels and says so. That is the whole point of freezing the scale at the
 * shutter: `captures.scale_method` is stored on the row, but the pot diameter
 * that was in force is not, and inferring it from today's settings is exactly
 * the silent rewriting of history that `freezeScale` exists to prevent. A
 * measurement in pixels can be converted later once someone supplies the
 * number; a measurement in the wrong millimetres cannot be detected at all.
 */

import type { FrozenScale } from '../capture/capturePipeline';

export interface Handoff {
  captureUuid: string;
  plantId: string;
  /** `opfs:/captures/<uuid>.jpg` — resolved to an object URL by the screen. */
  localUri: string;
  imageWidth: number;
  imageHeight: number;
  frozen: FrozenScale;
  banner: { text: string; warn: boolean };
}

const PREFIX = 'orchid.handoff.';

/**
 * Is this object a handoff for this capture?
 *
 * Checked rather than trusted, and checked on BOTH channels. sessionStorage is
 * same-origin but not same-version, and React Router's location state is worse:
 * the browser serialises it into the history entry, so a back-navigation days
 * later can hand a running build an object written by a build that has since
 * been deployed over. A missing field there would arrive as `undefined` and a
 * NaN width would send every stored tap coordinate to Infinity while the screen
 * still looked like it was working.
 *
 * `plantId` is checked as hard as the rest, and non-empty rather than merely
 * present. It is the field this app is least able to be wrong about: a handoff
 * missing it saves a measurement attached to no plant, which is precisely the
 * state capturePipeline's first rule (`no_plant`) exists to make unreachable.
 * Rejecting the handoff costs a grower a pixel-only measurement and a sentence
 * saying so; accepting it costs a row nobody can trace back to a bench.
 */
export function validHandoff(value: unknown, captureUuid: string): Handoff | null {
  const h = value as Handoff | null;
  if (
    typeof h?.captureUuid !== 'string' ||
    h.captureUuid !== captureUuid ||
    typeof h?.plantId !== 'string' ||
    h.plantId.length === 0 ||
    typeof h?.localUri !== 'string' ||
    // `typeof` as well as the comparison. `'1920' > 0` is true — JS coerces the
    // string — so a dimension that arrived as text from a JSON round-trip would
    // pass a bare `> 0` check and then flow into the geometry as a string,
    // where `Math.max` and the divisions still produce numbers and nothing ever
    // reports that the type was wrong. The comparison also rejects NaN, which
    // is false against every operand.
    typeof h?.imageWidth !== 'number' ||
    !(h.imageWidth > 0) ||
    typeof h?.imageHeight !== 'number' ||
    !(h.imageHeight > 0) ||
    typeof h?.frozen?.scaleMethod !== 'string'
  ) {
    return null;
  }
  return h;
}

export function stashHandoff(h: Handoff): void {
  try {
    sessionStorage.setItem(PREFIX + h.captureUuid, JSON.stringify(h));
  } catch {
    // Private mode, or the quota is full. Not fatal and not worth interrupting
    // a round for: the capture row is already committed, and the navigation
    // carries the same object in location state. Only a reload loses it, and
    // the measure screen already handles that case.
  }
}

export function recallHandoff(captureUuid: string): Handoff | null {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(PREFIX + captureUuid);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return validHandoff(JSON.parse(raw), captureUuid);
  } catch {
    return null;
  }
}

/**
 * Drop a handoff once its measurement is saved.
 *
 * Not strictly required — sessionStorage dies with the tab — but a bench of two
 * hundred captures would otherwise accumulate two hundred entries, and the
 * quota is per-origin and shared with anything else the app stores.
 */
export function clearHandoff(captureUuid: string): void {
  try {
    sessionStorage.removeItem(PREFIX + captureUuid);
  } catch {
    /* nothing to clean up if it could not be read either */
  }
}
