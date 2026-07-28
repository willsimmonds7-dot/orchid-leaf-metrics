/**
 * Scale settings resolution.
 *
 * One rule, in one place: a pot diameter comes from the batch if the batch has
 * one, otherwise from the site default, otherwise from nowhere. "Nowhere" is a
 * supported answer and resolves to null.
 *
 * This is deliberately pure and database-free. The same precedence is
 * implemented by the Postgres view `v_plant_scale`
 * (supabase/migrations/20260728000004_scale_settings.sql), and the two have to
 * agree — a device that scales a capture one way and a server-side analysis that
 * scales it another produces two different growth rates for the same plant with
 * no error anywhere. Keeping this side free of I/O is what makes the agreement
 * testable rather than hoped for.
 *
 * THE INVARIANT, stated once so the rest of the file can be read against it:
 * this module never invents a number. Every path that cannot produce a real
 * diameter produces null and says why. A plausible default here would yield a
 * px/mm, a length_mm, and a growth curve that all look completely normal and are
 * wrong by a constant factor that cannot be recovered afterwards, because the
 * factor was never recorded.
 */

import type {
  BatchScale,
  ResolvedScale,
  ScaleMethod,
  SiteScaleSettings,
} from '../types';

/**
 * A diameter has to be a positive, finite number. NaN, Infinity, 0 and negatives
 * are all rejected rather than passed through.
 *
 * This is not defensive padding. The values arrive from a text input on the
 * settings screen and from JSON over the wire, so `0`, `''` coerced to 0, and
 * NaN from a half-typed entry are all reachable. A zero diameter would divide to
 * Infinity px/mm; a NaN would propagate silently through every arithmetic step
 * and surface as an empty chart rather than an error.
 */
function usable(v: number | null | undefined): v is number {
  return typeof v === 'number' && isFinite(v) && v > 0;
}

/**
 * Effective scale configuration for one plant.
 *
 * `batch` may be null: the plant's batch is simply not in the cache yet, which
 * happens routinely during a partial refresh. That is treated exactly like a
 * batch with no diameter set — fall through to the site default — because the
 * two are indistinguishable from the device's point of view and guessing which
 * one it is would be worse than not caring.
 *
 * `site` being null is different and does matter: with no site row there is no
 * default and no configured method, so nothing can be resolved at all. It is
 * reported as its own reason rather than being folded into "no diameter",
 * because the fix is different (sync, versus fill in a setting).
 */
export function resolveScale(
  batch: BatchScale | null,
  site: SiteScaleSettings | null,
): ResolvedScale {
  if (!site) {
    return {
      potDiameterMm: null,
      potDiameterSource: null,
      scaleMethod: 'none',
      fiducialSizeMm: null,
      resolvable: false,
      reason: 'no_site_settings',
    };
  }

  let potDiameterMm: number | null = null;
  let potDiameterSource: 'batch' | 'site' | null = null;

  if (usable(batch?.potDiameterMm)) {
    potDiameterMm = batch!.potDiameterMm as number;
    potDiameterSource = 'batch';
  } else if (usable(site.defaultPotDiameterMm)) {
    potDiameterMm = site.defaultPotDiameterMm as number;
    potDiameterSource = 'site';
  }

  const fiducialSizeMm = usable(site.fiducialSizeMm) ? site.fiducialSizeMm : null;
  const scaleMethod: ScaleMethod = site.scaleMethod ?? 'none';

  // Only the method actually configured decides resolvability. A site set to
  // 'fiducial' is not rescued by having a pot diameter on file, and must not be:
  // silently switching method would change the error model of every measurement
  // from that point on while the recorded `scale_method` still claimed fiducial,
  // which is precisely the mixing the schema stores `scale_method` to prevent.
  let resolvable: boolean;
  let reason: ResolvedScale['reason'] = null;

  switch (scaleMethod) {
    case 'pot_rim':
      resolvable = potDiameterMm !== null;
      if (!resolvable) reason = 'no_pot_diameter';
      break;
    case 'fiducial':
      resolvable = fiducialSizeMm !== null;
      if (!resolvable) reason = 'no_fiducial_size';
      break;
    case 'none':
      // Not a failure. It is a site that has chosen to collect unscaled frames,
      // which is a legitimate state — the images are still training data, the
      // measurements are still comparable in pixels within a single capture.
      resolvable = false;
      reason = 'scale_method_none';
      break;
    default:
      // depth_sensor, fixed_rig and manual carry their scale in the capture
      // itself rather than in settings, so there is nothing here to be missing.
      resolvable = true;
  }

  return {
    potDiameterMm,
    potDiameterSource,
    scaleMethod,
    fiducialSizeMm,
    resolvable,
    reason,
  };
}

/**
 * Parse a millimetre value typed into a settings field.
 *
 * Returns `undefined` for text that is not a usable number, which the UI shows
 * as an error, and `null` only for a genuinely empty field, which means "unset".
 * The three-way return is the whole point: `Number('')` is 0 and `parseFloat('')`
 * is NaN, so the obvious implementations turn a cleared field into either a
 * zero diameter or a NaN, and both would be written to the server as though the
 * grower had meant them.
 *
 * A comma is accepted as the decimal separator. The intended users are Dutch
 * growers, whose keyboards produce `12,5`; `parseFloat` reads that as 12 and
 * discards the rest silently, which is a 4% scale error introduced by a
 * keyboard layout.
 */
export function parseMm(text: string): number | null | undefined {
  const t = text.trim().replace(',', '.');
  if (t === '') return null;
  const n = Number(t);
  return usable(n) ? n : undefined;
}

/**
 * px/mm from a detected pot rim.
 *
 * `rimDiameterPx` is the measured rim in pixels and `potDiameterMm` the physical
 * rim from settings. Returns null rather than a number whenever either input is
 * unusable, so an unconfigured site produces an unscaled measurement instead of
 * a confidently wrong one.
 *
 * Note this takes DIAMETER on both sides. The prototype worked in radius
 * (`px_per_mm = 2 * r_med / POT_DIAMETER_MM`, orchid_pipeline.py:85) and mixing
 * the two conventions is a clean factor-of-two error that would look like a
 * plant growing at twice the rate — plausible enough to be believed.
 */
export function pxPerMmFromPotRim(
  rimDiameterPx: number | null,
  potDiameterMm: number | null,
): number | null {
  if (!usable(rimDiameterPx) || !usable(potDiameterMm)) return null;
  return rimDiameterPx / potDiameterMm;
}

/**
 * px/mm from a fiducial tag, whose detected and physical sizes are both side
 * lengths. Same contract: null in, null out, never a substitute.
 */
export function pxPerMmFromFiducial(
  tagSizePx: number | null,
  fiducialSizeMm: number | null,
): number | null {
  if (!usable(tagSizePx) || !usable(fiducialSizeMm)) return null;
  return tagSizePx / fiducialSizeMm;
}
