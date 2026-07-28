#!/usr/bin/env python3
"""
Mutation test for the data-layer suite.

A green test suite proves nothing on its own. A test only has value if it FAILS
when the code is wrong, and the ordinary way a suite rots is that it keeps
passing while quietly asserting less and less. This script measures that
directly: it damages the source in fifty-four specific ways and requires the
suite to notice every one.

Each mutation reintroduces a bug this project has actually had or narrowly
avoided -- the `insert or replace` cascade that wiped annotations, the
non-atomic commitUpload that stranded captures, the blocked set that was not
seeded from notReady(). None are synthetic operator flips; every one is a diff
somebody could plausibly write.

A mutation reported as MISSED means the corresponding test is decoration and
must be strengthened before it is trusted.

    python3 tools/mutate_data_layer.py [first] [last]

Runs against a throwaway copy of app/src, so the working tree is never modified.
Needs node_modules with vitest; point MUT_NODE_MODULES at one if `app/` has none
(the tests themselves need only vitest and node:sqlite, both dependency-free).
"""
import shutil, subprocess, sys, os, tempfile, functools

# Unbuffered. A full run is several minutes of silence otherwise, which is
# indistinguishable from a hang -- and the natural response to an apparent hang
# is to kill the run, which is how a suite ends up unverified.
print = functools.partial(print, flush=True)  # noqa: A001

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = os.path.join(ROOT, "app")
SRC = os.path.join(APP, "src")
WORK = os.environ.get("MUT_WORK", os.path.join(tempfile.gettempdir(), "mutate_data_layer"))
TESTS = ["src/__tests__/database.test.ts",
         "src/__tests__/outbox.test.ts",
         "src/__tests__/syncEngine.test.ts",
         "src/__tests__/scale.test.ts",
         "src/__tests__/capturePipeline.test.ts",
         "src/__tests__/session.test.ts",
         "src/__tests__/tapMeasure.test.ts",
         "src/__tests__/tilt.test.ts",
         "src/__tests__/png.test.ts",
         "src/__tests__/ids.test.ts"]


"""
Deliberately standalone rather than copied from app/tsconfig.json, which
`extends: "expo/tsconfig.base"`. Resolving that would make the throwaway project
depend on a full Expo install for settings vitest does not use -- esbuild reads
only `target` and a couple of flags when transpiling. The app's real tsconfig is
still what `tsc --noEmit` checks; this one exists purely to keep the mutation run
independent of the RN toolchain.
"""
WORK_TSCONFIG = """{
  "compilerOptions": {
    "target": "es2020", "module": "esnext", "moduleResolution": "bundler",
    "lib": ["es2020", "dom"], "strict": true,
    "noEmit": true, "skipLibCheck": true, "esModuleInterop": true,
    "types": ["node", "vitest/globals"]
  },
  "include": ["src/**/*"]
}
"""


def setup():
    """Build the throwaway project once. Config is written, src is re-copied per run."""
    os.makedirs(WORK, exist_ok=True)
    shutil.copy(os.path.join(APP, "package.json"), os.path.join(WORK, "package.json"))
    shutil.copy(os.path.join(APP, "vitest.config.ts"), os.path.join(WORK, "vitest.config.ts"))
    with open(os.path.join(WORK, "tsconfig.json"), "w") as fh:
        fh.write(WORK_TSCONFIG)
    link = os.path.join(WORK, "node_modules")
    target = os.environ.get("MUT_NODE_MODULES", os.path.join(APP, "node_modules"))
    if not os.path.exists(link):
        os.symlink(target, link)
    if not os.path.exists(os.path.join(WORK, "node_modules/.bin/vitest")):
        sys.exit(f"no vitest under {target}; set MUT_NODE_MODULES")

DB = "db/database.ts"
OB = "db/outbox.ts"
SE = "sync/syncEngine.ts"
SC = "measure/scale.ts"
LS = "db/localSchema.ts"
CP = "capture/capturePipeline.ts"
CS = "capture/session.ts"
TL = "capture/tilt.ts"
PN = "capture/png.ts"
TM = "measure/tapMeasure.ts"
ID = "ids.ts"

# (name, why it matters, file, [(old, new), ...])
MUTATIONS = [
 ("captures re-saved with `insert or replace`",
  "REPLACE is DELETE+INSERT and fires `on delete cascade`, wiping the "
  "annotation and measurement whenever a grower re-taps a plant.",
  DB, [
   ("      `insert into captures\n", "      `insert or replace into captures\n"),
   ("""       values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)
       on conflict (client_uuid) do update set
         plant_id = excluded.plant_id,
         px_per_mm = excluded.px_per_mm,
         scale_method = excluded.scale_method,
         scale_confidence = excluded.scale_confidence,
         synced = 0`,""",
    "       values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,"),
  ]),

 ("commitUpload not atomic",
  "Leaves a window where the capture is 'stored' but its payload still has a "
  "null storage_path: never uploaded again, never sent, never dead.",
  DB, [
   ("""  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `update captures set storage_path = ?, upload_state = 'stored' where client_uuid = ?`,
      storagePath,
      clientUuid,
    );
    await patchCapturePayload(db, clientUuid, {
      storage_path: storagePath,
      upload_state: 'stored',
    });
  });""",
    """  await db.runAsync(
    `update captures set storage_path = ?, upload_state = 'stored' where client_uuid = ?`,
    storagePath,
    clientUuid,
  );
  await patchCapturePayload(db, clientUuid, {
    storage_path: storagePath,
    upload_state: 'stored',
  });"""),
  ]),

 ("blocked set not seeded from notReady()",
  "A parent mid-backoff or already dead never appears in ready(), so its "
  "children look unblocked and burn attempts on the parent's problem.",
  SE, [("const blocked = new Set<string>(await notReady(db));",
        "const blocked = new Set<string>();")]),

 ("skip() removed from the failure path",
  "The block then propagates only one generation: a failed capture stops its "
  "annotation but the measurement is still sent and still burns an attempt.",
  SE, [("""      await fail(db, item, String(e?.message ?? e));
      skip(item);
      failed++;""",
        """      await fail(db, item, String(e?.message ?? e));
      failed++;""")]),

 ("skip() removed from the image-not-uploaded path",
  "On the common path (large image, weak signal) every annotation and "
  "measurement in the session burns an attempt on every cycle.",
  SE, [("""        skip(item);
        continue;
      }

      const { error } = await supabase.rpc(rpc, { p: payload });""",
        """        continue;
      }

      const { error } = await supabase.rpc(rpc, { p: payload });""")]),

 ("succeed()/markSynced() moved inside the try",
  "A local bookkeeping throw is then treated as a sync failure: fail() called "
  "on a row the server already accepted, and its children blocked.",
  SE, [("""      const { error } = await supabase.rpc(rpc, { p: payload });
      if (error) throw new Error(error.message);
    } catch (e: any) {""",
        """      const { error } = await supabase.rpc(rpc, { p: payload });
      if (error) throw new Error(error.message);
      await succeed(db, item.id);
      await markSynced(item.entity, item.clientUuid);
      ok++;
      continue;
    } catch (e: any) {""")]),

 ("missing local file marked 'failed' instead of abandoned",
  "'failed' is in capturesPendingUpload(), so the capture is re-examined and "
  "its outbox row skipped forever: stuck, but indistinguishable from healthy.",
  SE, [("await commitAbandon(c.clientUuid, 'local file missing');",
        "await setCaptureUploadState(c.clientUuid, 'failed');")]),

 ("ready() no longer orders parents before children",
  "A capture reaching the server before its session fails the foreign key, "
  "counts as an error and backs off: a pure ordering bug becomes a stall.",
  OB, [("""  items.sort((a, b) => {
    const ra = ENTITY_ORDER[a.entity] ?? 99;
    const rb = ENTITY_ORDER[b.entity] ?? 99;
    if (ra !== rb) return ra - rb;
    return a.createdAt - b.createdAt;
  });
""", "")]),

 ("enqueue() no longer resets attempts/backoff on re-edit",
  "A corrected polygon inherits the failing version's attempt count and can be "
  "declared dead without ever having been sent in its corrected form.",
  OB, [("""       payload = excluded.payload,
       attempts = 0,
       last_error = null,
       next_attempt_at = 0`,""",
        "       payload = excluded.payload`,")]),

 ("notReady() stops reporting dead rows",
  "Children of a dead parent look unblocked, get sent against a parent the "
  "server has never seen, and march to MAX_ATTEMPTS themselves.",
  OB, [("'select client_uuid from outbox where next_attempt_at > ? or attempts >= ?',",
        "'select client_uuid from outbox where next_attempt_at > ? and ? > 0',")]),

 ("capturesPendingUpload() includes 'abandoned'",
  "Turns one permanently missing JPEG into an infinite upload retry loop.",
  DB, [("      where upload_state in ('pending','failed','uploading')",
        "      where upload_state in ('pending','failed','uploading','abandoned')")]),

 ("markSynced() interpolates an unknown entity into SQL",
  "The entity name reaches a table name unchecked.",
  DB, [("""  const table = ENTITY_TABLE[entity];
  if (!table) throw new Error(`unknown entity ${entity}`);""",
        "  const table = ENTITY_TABLE[entity] ?? entity;")]),

 ("patchCapturePayload() no longer clears next_attempt_at",
  "An abandoned capture stays parked behind the backoff of the upload that "
  "failed, with all its descendants behind it.",
  DB, [("`update outbox set payload = ?, next_attempt_at = 0, last_error = coalesce(?, last_error)",
        "`update outbox set payload = ?, last_error = coalesce(?, last_error)")]),

 ("fail() no longer truncates the error",
  "One huge server response bloats the queue table on every retry.",
  OB, [("    error.slice(0, 500),", "    error,")]),

 # ------------------------------------------------------------ scale settings
 #
 # These differ in kind from the fourteen sync and storage mutations above. Those
 # reintroduce bugs that LOSE a grower's work, which is loud: a measurement goes
 # missing and somebody notices. These reintroduce bugs that KEEP the work and
 # scale it wrongly,
 # which is silent -- every capture still produces a px/mm, a length_mm and a
 # perfectly ordinary-looking growth curve, wrong by a constant nobody recorded.
 # A suite that could not tell the difference would be worse than no suite,
 # because it would license trusting the numbers.

 ("resolveScale() substitutes a default diameter instead of returning null",
  "The exact failure the whole no-fallback rule exists to prevent: an "
  "unconfigured site silently produces measurements scaled by a plausible "
  "number, and nothing downstream can tell them from real ones.",
  SC, [("  let potDiameterMm: number | null = null;",
        "  let potDiameterMm: number | null = 120;")]),

 ("resolveScale() prefers the site default over the batch",
  "Reverses the precedence. A batch potted at a different size is measured "
  "against the site's number, and only that batch's growth rates are wrong.",
  SC, [("""  if (usable(batch?.potDiameterMm)) {
    potDiameterMm = batch!.potDiameterMm as number;
    potDiameterSource = 'batch';
  } else if (usable(site.defaultPotDiameterMm)) {
    potDiameterMm = site.defaultPotDiameterMm as number;
    potDiameterSource = 'site';
  }""",
        """  if (usable(site.defaultPotDiameterMm)) {
    potDiameterMm = site.defaultPotDiameterMm as number;
    potDiameterSource = 'site';
  } else if (usable(batch?.potDiameterMm)) {
    potDiameterMm = batch!.potDiameterMm as number;
    potDiameterSource = 'batch';
  }""")]),

 ("usable() accepts zero and NaN",
  "A zero diameter divides to Infinity px/mm; a NaN propagates through every "
  "later step and surfaces as an empty chart rather than an error. Both are "
  "reachable from a half-typed settings field.",
  SC, [("  return typeof v === 'number' && isFinite(v) && v > 0;",
        "  return typeof v === 'number' && v !== null;")]),

 ("a pot diameter is allowed to satisfy a fiducial site",
  "Silently switches scale method while `scale_method` still records "
  "'fiducial', mixing two different error models in one growth series -- the "
  "thing the column exists to prevent.",
  SC, [("""    case 'fiducial':
      resolvable = fiducialSizeMm !== null;
      if (!resolvable) reason = 'no_fiducial_size';
      break;""",
        """    case 'fiducial':
      resolvable = fiducialSizeMm !== null || potDiameterMm !== null;
      if (!resolvable) reason = 'no_fiducial_size';
      break;""")]),

 ("pxPerMmFromPotRim() uses radius rather than diameter",
  "The prototype worked in radius (orchid_pipeline.py:85). Mixing conventions "
  "is a clean factor of two -- a plant apparently growing at twice its real "
  "rate, plausible enough to go unquestioned for a season.",
  SC, [("  return rimDiameterPx / potDiameterMm;",
        "  return rimDiameterPx / (potDiameterMm / 2);")]),

 ("soleSiteSettings() picks the first of several sites",
  "Two sites potted at different diameters: captures are scaled by whichever "
  "row sorts first, with no error and no symptom.",
  DB, [("  const rows = await db.getAllAsync<Record<string, any>>('select * from sites_cache limit 2');\n"
        "  if (rows.length !== 1) return null;",
        "  const rows = await db.getAllAsync<Record<string, any>>('select * from sites_cache limit 2');\n"
        "  if (rows.length === 0) return null;")]),

 ("resolveScaleForPlant() falls back to any cached site",
  "After a partial refresh a plant's batch is not cached yet. Borrowing "
  "another site's default scales that plant by a diameter belonging to a "
  "different greenhouse.",
  DB, [("  const site = batch ? await getSiteSettings(batch.siteId) : null;",
        "  const site = batch ? await getSiteSettings(batch.siteId) : await soleSiteSettings();")]),

 ("cacheSiteSettings() cannot clear a diameter",
  "An operator who deletes a wrong pot diameter on the server keeps measuring "
  "against it, because the device never lets go of the old value.",
  DB, [("""        `insert or replace into sites_cache
           (id, name, default_pot_diameter_mm, scale_method, fiducial_size_mm, cached_at)
         values (?,?,?,?,?,?)`,""",
        """        `insert into sites_cache
           (id, name, default_pot_diameter_mm, scale_method, fiducial_size_mm, cached_at)
         values (?,?,?,?,?,?)
         on conflict (id) do update set
           name = excluded.name,
           default_pot_diameter_mm =
             coalesce(excluded.default_pot_diameter_mm, sites_cache.default_pot_diameter_mm),
           scale_method = excluded.scale_method,
           fiducial_size_mm = excluded.fiducial_size_mm,
           cached_at = excluded.cached_at`,""")]),

 ("connection pragmas move back inside the v1 migration",
  "The bug found while adding schema v2. `pragma foreign_keys` is "
  "per-connection and SQLite defaults it OFF, so inside a migration it applies "
  "on the first launch and never again -- every launch after that runs with "
  "cascades disabled. The test double sets the pragma itself, so only an "
  "explicit check can see this.",
  LS, [("export const CONNECTION_PRAGMAS = `\n  pragma journal_mode = WAL;\n  pragma foreign_keys = ON;\n`;",
        "export const CONNECTION_PRAGMAS = ``;"),
       ("  // v1\n  `\n  create table if not exists sessions (",
        "  // v1\n  `\n  pragma journal_mode = WAL;\n  pragma foreign_keys = ON;\n\n"
        "  create table if not exists sessions (")]),

 ("parseMm() drops the usable() guard and returns Number() directly",
  "`Number('')` is 0, so a grower who clears a pot diameter to unset it writes "
  "a zero instead -- and a zero diameter divides to Infinity px/mm. The obvious "
  "implementation of this function has exactly this bug.\n"
  "  (An earlier attempt at this mutation moved the empty check below the "
  "usable() call, which reads like a different implementation but is provably "
  "identical on every input: usable(0) is false, so the '' case still returns "
  "null. It was reported MISSED, correctly -- an equivalent mutant is a flaw in "
  "the mutation, not a gap in the tests, and replacing it rather than weakening "
  "the suite is the only honest response.)",
  SC, [("  if (t === '') return null;\n  const n = Number(t);\n  return usable(n) ? n : undefined;",
        "  const n = Number(t);\n  return isNaN(n) ? undefined : n;")]),

 ("parseMm() does not accept a comma separator",
  "Dutch keyboards produce `12,5`. parseFloat reads that as 12 and discards the "
  "rest silently -- a 4% scale error introduced by a keyboard layout, applied "
  "to every measurement.",
  SC, [("  const t = text.trim().replace(',', '.');",
        "  const t = text.trim();")]),

 ("recentPlants() inner-joins captures",
  "Drops every plant that has never been photographed -- exactly the plants "
  "that most need a first measurement -- and the result looks like a tidy list.",
  DB, [("       left join captures c on c.plant_id = p.id",
        "       join captures c on c.plant_id = p.id")]),

 ("the v2 migration is folded into v1",
  "A device already holding unsynced captures runs only MIGRATIONS[1]. If the "
  "new tables are created only in v1, that device crashes on its first capture "
  "with a grower's work still queued on it.",
  LS, [("  create table if not exists batches_cache (",
        "  create table if not exists batches_cache_UNUSED (")]),

 # ---------------------------------------------------------------------------
 # Capture and measure path. Same split as above: the first few lose a grower's
 # work and are loud; the rest keep it and scale it wrongly, and are silent.
 # ---------------------------------------------------------------------------

 ("an unresolvable scale blocks the capture",
  "The most plausible well-meaning change in the file -- 'don't save a photo we "
  "can't measure'. It discards a sound photograph of a known plant at a known "
  "time over an empty settings field, when the millimetres were recoverable "
  "from length_px all along.",
  CP, [("  const frozen = freezeScale(input.scale);",
        "  const frozen = freezeScale(input.scale);\n"
        "  if (!frozen.resolvable) return { ok: false, reason: 'no_image', issues: [] };")]),

 ("buildCapture invents a px/mm from the frozen diameter",
  "The physical diameter is known at the shutter, so a fallback is tempting. "
  "But the diameter IN PIXELS is not, and any constant here scales every "
  "measurement on the device by a number nobody recorded.",
  CP, [("      pxPerMm: null,", "      pxPerMm: frozen.potDiameterMm ? 6.2 : null,")]),

 ("freezeScale aliases the live settings object",
  "Returning the resolved object instead of a copy makes the freeze cosmetic: a "
  "grower who corrects the pot diameter after walking the bench silently "
  "rewrites the scale of every capture already taken.",
  CP, [("""  return {
    scaleMethod: scale.scaleMethod,""",
        """  return scale as unknown as FrozenScale;
  return {
    scaleMethod: scale.scaleMethod,""")]),

 ("freezeScale carries a pot diameter onto a fiducial capture",
  "A fiducial site with a pot diameter still on file gets scaled by the pot -- "
  "a plausible number arrived at by a method nobody configured, and nothing in "
  "the data says which route was taken.",
  CP, [("    potDiameterMm: scale.scaleMethod === 'pot_rim' ? scale.potDiameterMm : null,",
        "    potDiameterMm: scale.potDiameterMm,")]),

 ("a gate-rejected frame is saved anyway",
  "Sounds generous -- keep everything, sort it later. A blurred frame is not a "
  "lesser measurement, it is a wrong one, and a segmentation label traced on a "
  "defocused leaf teaches a model the wrong boundary.",
  CP, [("""  if (!input.quality.passed) {
    return { ok: false, reason: 'quality_failed', issues: input.quality.errors };
  }""", "")]),

 ("a capture with no plant is saved to be assigned later",
  "Nobody has ever assigned one later. The frame cannot enter a growth series "
  "and occupies storage that looks like data.",
  CP, [("  if (!input.plantId) return { ok: false, reason: 'no_plant', issues: [] };",
        "  if (false) return { ok: false, reason: 'no_plant', issues: [] };")]),

 ("cacheIdentity clears the cache when a lookup returns null",
  "One sync against an expired token wipes the org id, and the device cannot "
  "open a session at the bench tomorrow -- with no error to explain why, and "
  "the whole round's captures unattributable.",
  CS, [("""  if (orgId) await setMeta(META_ORG, orgId);
  if (operatorId) await setMeta(META_OPERATOR, operatorId);""",
        """  await setMeta(META_ORG, orgId ?? '');
  await setMeta(META_OPERATOR, operatorId ?? '');""")]),

 ("a stale session is abandoned rather than ended",
  "The old row stays open on the server forever, so 'sessions in progress' only "
  "ever grows and the end of a round is never recorded.",
  CS, [("""  if (existing) {
    await endSession(existing.id);
  }""", "")]),

 ("a session with a broken timestamp counts as fresh",
  "A device whose clock has jumped keeps reusing the same session indefinitely, "
  "which is exactly the device whose data most needs to be separable.",
  CS, [("""  const started = Date.parse(session.startedAt);
  if (!isFinite(started)) return true;
  const age = now - started;
  return age < 0 || age > SESSION_MAX_AGE_MS;""",
        """  const started = Date.parse(session.startedAt);
  return now - started > SESSION_MAX_AGE_MS;""")]),

 ("a session opens without an organisation",
  "Attributes the round to nothing. RLS depends on the organisation, so these "
  "rows are also the ones that will fail to sync -- silently, at the end of the "
  "day, after the work is done.",
  CS, [("  if (!orgId) return { ok: false, problem: 'no_identity' };",
        "  if (false) return { ok: false, problem: 'no_identity' };")]),

 ("tilt adds pitch and roll instead of composing them",
  "30 degrees of pitch and 30 of roll is 41.4 degrees of tilt, not 60. Passes "
  "every axis-aligned check and fails only on the diagonal, which is how a "
  "phone is actually held over a bench.",
  TL, [("  const cos = Math.min(1, Math.abs(z) / mag);\n  return (Math.acos(cos) * 180) / Math.PI;",
        "  const p = Math.atan2(y, Math.hypot(x, z));\n"
        "  const r = Math.atan2(-x, Math.hypot(y, z));\n"
        "  return (Math.abs(p) + Math.abs(r)) * 180 / Math.PI;")]),

 ("tilt trusts m/s^2 only",
  "iOS reports gravity in units of g. Reading it as m/s^2 fails the magnitude "
  "check on every sample, tiltDeg is null throughout, and the tilt gate is "
  "silently off for one entire platform.",
  TL, [("  const inG = Math.abs(mag - 1) <= MAGNITUDE_TOLERANCE;",
        "  const inG = false;")]),

 ("tilt does not clamp before acos",
  "acos(1.0000000000000002) is NaN, so the flattest possible capture -- the one "
  "the gate should be happiest with -- reads as unknown tilt and skips the "
  "check entirely.",
  TL, [("  const cos = Math.min(1, Math.abs(z) / mag);",
        "  const cos = Math.abs(z) / mag;")]),

 ("the Average filter rounds instead of flooring",
  "Decodes almost correctly, which is worse than decoding wrongly: one level of "
  "error per pixel, accumulating along the scanline, producing an image that "
  "still looks like an image and a blur score that is quietly wrong.",
  PN, [("          raw[x] = (raw[x] + ((a + b) >> 1)) & 0xff;",
        "          raw[x] = (raw[x] + Math.round((a + b) / 2)) & 0xff;")]),

 ("an unknown scanline filter is passed through",
  "A row left unfiltered is a band of garbage in an otherwise sound image. "
  "Nothing downstream flags it, and a variance-of-Laplacian score over garbage "
  "reads as very sharp.",
  PN, [("""        default:
          throw new PngError(`unknown filter type ${filter} on row ${y}`);""",
        "        default:\n          break;")]),

 ("chunk lengths are read with signed shifts",
  "A length with the top bit set becomes negative, the chunk pointer walks "
  "backwards, and the parse ends somewhere it should never have reached -- on a "
  "file that is not corrupt, merely large.",
  PN, [("  return b[i] * 0x1000000 + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];",
        "  return (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3];")]),

 ("truncated image data is decoded anyway",
  "Reads past the end of the buffer, so the bottom of the frame fills with "
  "zeros. A black band scores as extremely sharp, and the gate passes the "
  "capture with enthusiasm.",
  PN, [("""  if (raw.length < expected) {
    throw new PngError(`truncated image data: ${raw.length} bytes, expected ${expected}`);
  }""", "")]),

 ("a missing tRNS entry is read as fully transparent",
  "tRNS is truncated whenever the trailing palette entries are opaque, so this "
  "turns ordinary opaque images transparent from some index onwards.",
  PN, [("      out[d + 3] = transparency && raw[s] < transparency.length ? transparency[raw[s]] : 255;",
        "      out[d + 3] = transparency ? transparency[raw[s]] ?? 0 : 255;")]),

 ("two taps get an estimated width and area",
  "A width from a typical length-to-width ratio varies smoothly, correlates "
  "with length, and looks entirely reasonable in a chart. It is the hardest "
  "kind of bad data to notice downstream, and it is fabricated.",
  TM, [("    return { lengthPx, widthPx: 0, areaPx: 0, lengthMm: toMmOrNull(lengthPx, pxPerMm), isOutline: false };",
        "    const widthPx = lengthPx * 0.42;\n"
        "    return { lengthPx, widthPx, areaPx: lengthPx * widthPx * 0.7,\n"
        "             lengthMm: toMmOrNull(lengthPx, pxPerMm), isOutline: false };")]),

 ("two taps are exported as a segmentation label",
  "A length measurement is not an outline. Marking it one puts a two-point "
  "polygon into the training set and tells the grower a label was saved that "
  "the exporter will drop.",
  TM, [("isOutline: false };\n  }", "isOutline: true };\n  }")]),

 ("a zero px/mm divides instead of returning null",
  "Infinity and negative lengths are both stored without complaint by a numeric "
  "column, and both look like data until something tries to plot them.",
  TM, [("  if (pxPerMm === null || !isFinite(pxPerMm) || pxPerMm <= 0) return null;",
        "  if (pxPerMm === null) return null;")]),

 ("the scale sanity band is dropped",
  "Tapping the same rim edge twice, or across two different pots, then produces "
  "a silent multiplicative error on every measurement taken afterwards.",
  TM, [("""  if (
    !isFinite(impliedFrameMm) ||
    impliedFrameMm < MIN_IMPLIED_FRAME_MM ||
    impliedFrameMm > MAX_IMPLIED_FRAME_MM
  ) {
    return { ok: false, problem: 'implausible_scale' };
  }""", "")]),

 ("a zero known size is divided by",
  "span / 0 is Infinity. Every millimetre on the device becomes zero, and zero "
  "is a number a growth chart will happily draw.",
  TM, [("  if (knownMm === null || !isFinite(knownMm) || knownMm <= 0) {",
        "  if (knownMm === null) {")]),

 ("MIN_OUTLINE_POINTS drifts from the exporter",
  "The UI promises a training label that export_coco.py silently drops. The "
  "grower is told their trace was saved; the dataset never sees it.",
  TM, [("export const MIN_OUTLINE_POINTS = 6;", "export const MIN_OUTLINE_POINTS = 4;")]),

 ("the uuid variant nibbles are not set",
  "Postgres accepts any 128-bit value in a uuid column, so nothing rejects it. "
  "It becomes an identifier no tool recognises as a uuid, discovered years "
  "later during a migration.",
  ID, [("  bytes[6] = (bytes[6] & 0x0f) | 0x40;\n  bytes[8] = (bytes[8] & 0x3f) | 0x80;", "")]),

 ("the fallback uuid drops its counter",
  "Two ids drawn in the same millisecond collide. Because sync upserts on the "
  "client uuid, a collision does not raise an error -- one grower's capture "
  "overwrites another's row.",
  ID, [("""    const t = Date.now();
    const n = counter++;""", """    const t = Date.now();
    const n = 0;""")]),

 ("a throwing randomUUID is not guarded",
  "Some hardened WebViews expose randomUUID and refuse to run it outside a "
  "secure context. An id is drawn at the shutter, so this does not degrade a "
  "key -- it loses the capture.",
  ID, [("""    try {
      return c.randomUUID();
    } catch {
      /* fall through to the byte paths below */
    }""", "    return c.randomUUID();")]),
]


def reset():
    shutil.rmtree(os.path.join(WORK, "src"), ignore_errors=True)
    shutil.copytree(SRC, os.path.join(WORK, "src"))


def run():
    p = subprocess.run(
        [os.path.join(WORK, "node_modules/.bin/vitest"), "run", "--reporter=basic", *TESTS],
        cwd=WORK, capture_output=True, text=True, timeout=180)
    return p.returncode, p.stdout + p.stderr


def failing_names(out):
    names = []
    for line in out.splitlines():
        s = line.strip()
        if s.startswith("×") or s.startswith("FAIL") or " × " in s:
            names.append(s[:110])
    return names[:3]


def main():
    lo = int(sys.argv[1]) if len(sys.argv) > 1 else 1
    hi = int(sys.argv[2]) if len(sys.argv) > 2 else len(MUTATIONS)

    setup()
    reset()
    rc, out = run()
    if rc != 0:
        print("BASELINE IS NOT GREEN — fix that first")
        print(out[-3000:])
        return 2
    print("baseline green\n")

    missed = []
    for i, (name, why, path, edits) in enumerate(MUTATIONS[lo - 1:hi], start=lo):
        reset()
        f = os.path.join(WORK, "src", path)
        text = original = open(f).read()
        for old, new in edits:
            if text.count(old) != 1:
                print(f"{i:2}. ERROR   {name}\n    anchor matched {text.count(old)}x, expected 1")
                missed.append((i, name, "anchor"))
                break
            text = text.replace(old, new)
        else:
            open(f, "w").write(text)
            assert text != original
            rc, out = run()
            if rc != 0:
                print(f"{i:2}. CAUGHT  {name}")
                for n in failing_names(out):
                    print(f"        {n}")
            else:
                print(f"{i:2}. MISSED  {name}")
                print(f"        {why}")
                missed.append((i, name, "missed"))

    reset()
    print()
    if missed:
        print(f"{len(missed)} mutation(s) survived:")
        for i, n, k in missed:
            print(f"  {i}. {n} ({k})")
        return 1
    print(f"all {hi - lo + 1} mutations caught")
    return 0


sys.exit(main())
