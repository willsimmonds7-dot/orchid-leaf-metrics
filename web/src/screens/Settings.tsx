/**
 * Scale settings.
 *
 * Three scale fields, and the reason there are only three is that every setting
 * here silently rescales future measurements. Quality-gate thresholds are
 * deliberately NOT editable: they are calibrated against real frames
 * (tools/calibration_output.txt) and a grower who raises the blur threshold to
 * stop being nagged has disabled the check that keeps the training set usable,
 * with no way to tell afterwards which captures were admitted under which rule.
 *
 * Two things this screen has to get right, both of which are about not lying:
 *
 *  1. A cleared field means "unset", not zero. `parseMm` returns null for empty
 *     and undefined for unparseable, and the two are treated differently — one
 *     is saved, the other is refused.
 *
 *  2. Editing these values does not change any measurement already taken. Scale
 *     is frozen into `captures.px_per_mm` at capture time. The screen says so,
 *     because the natural assumption is the opposite and acting on it would mean
 *     a grower "fixing" a season of data by typing a new number.
 *
 * The web port replaces `Alert.alert` with an inline message rather than
 * `window.alert`. Not cosmetics: `alert` blocks the event loop, and on iOS a
 * blocking dialog raised while the page is backgrounded is silently dropped, so
 * a save could fail and say nothing at all.
 *
 * It also adds a device label, which the native app had no need for. On the web
 * the handset model is not obtainable — see device.ts — and this field is the
 * mitigation. Without somewhere to type it, `setDeviceLabel` would be a comment
 * describing a fix that does not exist.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { deadRows, getMeta, retryDeadRows, setMeta, soleSiteSettings } from '../db/database';
import {
  ensureReferenceData,
  sync,
  updateSiteScaleSettings,
  type ReferenceDataResult,
} from '../sync/syncEngine';
import { supabase } from '../sync/supabaseClient';
import { cachedIdentity } from '../capture/session';
import { parseMm } from '../measure/scale';
import { deviceModel, isInstalled, setDeviceLabel } from '../capture/device';
import { requestMotionPermission, type MotionPermission } from '../platform/motion';
import { pendingSignOutWarning, queueSummary, signOut } from '../sync/auth';
import type { ScaleMethod, SiteScaleSettings } from '../types';

/**
 * What each motion state means, and whether the grower can do anything.
 *
 * motion.ts promises that this screen distinguishes them, and the distinction
 * is the whole point: under 'denied' a null tilt means a person said no and
 * there is a fix; under 'not-required' or 'unsupported' it means the hardware
 * said nothing and there is not. Collapsing the two into "motion unavailable"
 * would send someone hunting through browser settings for a permission their
 * device does not have.
 *
 * None of these is an error. A capture with unknown tilt is recorded honestly
 * as unknown and the gate skips the tilt checks rather than assuming level —
 * so the cost of refusing is a weaker gate, not a lost measurement, and the
 * copy says that rather than pressing.
 */
const MOTION_TEXT: Record<MotionPermission, string> = {
  granted:
    'Granted. Tilt is measured at the shutter, captures beyond 20° off level are refused, and the angle is stored with every frame so a systematic lean can be separated from real growth later.',
  denied:
    'Refused. Captures still work and are still valid — tilt is recorded as unknown and the gate skips the tilt checks rather than assuming the phone was level — but a tilted frame will no longer be caught. iOS will not ask twice: this has to be re-enabled for this site in Settings → Safari, then the page reloaded.',
  'not-required':
    'No permission needed on this browser; motion is read directly. If the tilt readout on the capture screen stays blank, this device has no motion sensors, which is not something a setting can fix.',
  unsupported:
    'This browser exposes no motion API at all. Captures are recorded with tilt unknown and the tilt checks are skipped — every other quality check still runs.',
};

/** Only the methods a site can be configured to use from this screen. */
const METHODS: { value: ScaleMethod; label: string; hint: string }[] = [
  {
    value: 'fiducial',
    label: 'Fiducial tag',
    hint: 'ArUco tag clipped to the pot rim. Recommended: known size, in the same focal plane as the crown, and it degrades visibly rather than silently.',
  },
  {
    value: 'pot_rim',
    label: 'Pot rim',
    hint: 'Scale from the detected rim. Needs a pot diameter, and is only as accurate as that number.',
  },
  {
    value: 'depth_sensor',
    label: 'Depth sensor',
    hint: 'Not available in the browser at all — no web API exposes the depth camera. Listed because a site may be configured this way from another client; captures taken here will be unscaled. Note that depth is also the weakest reference on paper: it locks onto the upper canopy while the heart leaf sits 2–4 cm below it, which at a 30 cm working distance is a 6.7% to 13.3% scale error that grows with the plant rather than averaging out.',
  },
  {
    value: 'none',
    label: 'None',
    hint: 'Measurements stay in pixels. Still valid training data; no growth rates in millimetres.',
  },
];

type Notice = { tone: 'ok' | 'bad'; text: string } | null;

export function SettingsScreen() {
  const [site, setSite] = useState<SiteScaleSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);

  const [method, setMethod] = useState<ScaleMethod>('none');
  const [diameter, setDiameter] = useState('');
  const [fiducial, setFiducial] = useState('');

  // Every scale field goes through these rather than its setter directly.
  // "Saved." left standing over an edited field is a lie in the most expensive
  // direction: a grower who changes the pot diameter, reads the green line
  // still sitting underneath it and walks off to a bench has just taken a
  // round of captures against the old number, believing otherwise. The notice
  // describes the last write, so it must die the moment the form stops
  // matching it.
  const editMethod = useCallback((m: ScaleMethod) => {
    setNotice(null);
    setMethod(m);
  }, []);
  const editDiameter = useCallback((t: string) => {
    setNotice(null);
    setDiameter(t);
  }, []);
  const editFiducial = useCallback((t: string) => {
    setNotice(null);
    setFiducial(t);
  }, []);

  const [label, setLabel] = useState('');
  const [savedLabel, setSavedLabel] = useState('');

  const [motion, setMotion] = useState<MotionPermission | null>(null);
  // Why the site is missing, when it is. "No site loaded" on its own was the
  // single least actionable screen in the app: it named a state without naming
  // a cause, and the cause was usually that nothing had ever fetched one.
  const [fetched, setFetched] = useState<ReferenceDataResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [s, l] = await Promise.all([soleSiteSettings(), getMeta('device_label')]);
      if (cancelled) return;
      if (s) {
        setSite(s);
        setMethod(s.scaleMethod);
        setDiameter(s.defaultPotDiameterMm?.toString() ?? '');
        setFiducial(s.fiducialSizeMm?.toString() ?? '');
      }
      setLabel(l ?? '');
      setSavedLabel(l ?? '');
      setLoading(false);

      // Only when there is nothing. A populated screen must not issue a network
      // call: this is the screen a grower opens to check the pot diameter, and
      // refetching underneath them could change the number they came to read.
      if (s) return;
      const r = await ensureReferenceData();
      if (cancelled) return;
      setFetched(r);
      if (r.kind === 'pulled' && r.plants > 0) {
        const after = await soleSiteSettings();
        if (cancelled || !after) return;
        setSite(after);
        setMethod(after.scaleMethod);
        setDiameter(after.defaultPotDiameterMm?.toString() ?? '');
        setFiducial(after.fiducialSizeMm?.toString() ?? '');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const save = useCallback(async () => {
    if (!site) return;
    setNotice(null);

    const d = parseMm(diameter);
    const f = parseMm(fiducial);

    // `undefined` is unparseable text, which is refused. `null` is an empty
    // field, which is a legitimate value meaning "unset" and is saved.
    if (d === undefined) {
      setNotice({
        tone: 'bad',
        text: 'Pot diameter: enter a number in millimetres, or leave it empty to unset it.',
      });
      return;
    }
    if (f === undefined) {
      setNotice({
        tone: 'bad',
        text: 'Tag size: enter a number in millimetres, or leave it empty to unset it.',
      });
      return;
    }
    // Mirrors the server constraint `sites_fiducial_needs_size`. Checked here
    // too so the grower gets a sentence rather than a Postgres error string.
    if (method === 'fiducial' && f === null) {
      setNotice({
        tone: 'bad',
        text: 'A site set to fiducial needs the printed tag size, or every capture will come back unscaled.',
      });
      return;
    }

    setSaving(true);
    try {
      const updated = await updateSiteScaleSettings(site.id, {
        defaultPotDiameterMm: d,
        scaleMethod: method,
        fiducialSizeMm: f,
      });
      setSite(updated);
      setNotice({ tone: 'ok', text: 'Saved. These settings apply to captures taken from now on.' });
    } catch (e: any) {
      // Settings are written online only — see updateSiteScaleSettings for why
      // queueing them would be worse than refusing.
      setNotice({
        tone: 'bad',
        text: `Not saved: ${e?.message ?? e}. Settings need a connection, so they cannot be changed part-way through a bench. Nothing was changed.`,
      });
    } finally {
      setSaving(false);
    }
  }, [site, diameter, fiducial, method]);

  const saveLabel = useCallback(async () => {
    const trimmed = label.trim();
    // Local only, and not queued for sync. The label names a phone, not a row
    // in anyone's database; it is read at the moment a session is opened and
    // travels to the server inside that session, which is the only place it
    // means anything.
    await setMeta('device_label', trimmed);
    setDeviceLabel(trimmed || null);
    setSavedLabel(trimmed);
  }, [label]);

  if (loading) {
    return (
      <div className="centre">
        <div className="spinner" />
      </div>
    );
  }

  const dirty =
    site !== null &&
    (method !== site.scaleMethod ||
      diameter !== (site.defaultPotDiameterMm?.toString() ?? '') ||
      fiducial !== (site.fiducialSizeMm?.toString() ?? ''));

  return (
    <div className="scroll">
      {site ? (
        <>
          <h2 style={{ fontSize: 22, fontWeight: 700, margin: '0 0 12px' }}>{site.name ?? 'Site'}</h2>

          <div
            style={{
              background: 'var(--green-tint)',
              borderLeft: '3px solid var(--green)',
              padding: 12,
              borderRadius: 6,
              marginBottom: 20,
            }}
          >
            <p style={{ margin: 0, fontSize: 13, lineHeight: '19px', color: '#33452f' }}>
              These values scale future captures only. Measurements already taken keep the scale they
              were recorded with, so correcting a number here does not change any existing growth
              series.
            </p>
          </div>

          <h3 className="section">Scale method</h3>
          <div role="radiogroup" aria-label="Scale method">
            {METHODS.map((m) => {
              const on = method === m.value;
              return (
                <button
                  key={m.value}
                  role="radio"
                  aria-checked={on}
                  onClick={() => editMethod(m.value)}
                  style={{
                    display: 'block',
                    width: '100%',
                    textAlign: 'left',
                    background: on ? 'var(--green-pale)' : 'var(--card)',
                    border: `1px solid ${on ? 'var(--green)' : 'var(--line)'}`,
                    borderRadius: 8,
                    padding: 12,
                    marginBottom: 8,
                  }}
                >
                  <span style={{ display: 'flex', alignItems: 'center', marginBottom: 4 }}>
                    <span
                      aria-hidden
                      style={{
                        width: 18,
                        height: 18,
                        borderRadius: 9,
                        border: on ? '6px solid var(--green)' : '2px solid #b6bfb4',
                        marginRight: 10,
                        flex: '0 0 auto',
                      }}
                    />
                    <span
                      style={{ fontSize: 16, fontWeight: 600, color: on ? 'var(--green)' : 'var(--ink)' }}
                    >
                      {m.label}
                    </span>
                  </span>
                  <span
                    style={{
                      display: 'block',
                      fontSize: 12.5,
                      lineHeight: '18px',
                      color: 'var(--hint)',
                      marginLeft: 28,
                    }}
                  >
                    {m.hint}
                  </span>
                </button>
              );
            })}
          </div>

          <h3 className="section">Default pot diameter</h3>
          <MmField
            value={diameter}
            onChange={editDiameter}
            label="Default pot diameter in millimetres"
            help="Outer rim diameter, millimetres. Used only when a batch has no diameter of its own — a batch potted at a different size overrides this. Leave empty if pots vary and every batch carries its own."
          />

          <h3 className="section">Fiducial tag size</h3>
          <MmField
            value={fiducial}
            onChange={editFiducial}
            label="Fiducial tag size in millimetres"
            help="Printed side length, millimetres. Measure the printed tag with a caliper rather than trusting the PDF: a few percent of printer scaling goes straight into every measurement as a constant bias."
          />

          <button
            className="btn-primary"
            style={{ marginTop: 28 }}
            onClick={save}
            disabled={!dirty || saving}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>

          {notice && (
            <p
              className={notice.tone === 'bad' ? 'problem' : 'help'}
              style={notice.tone === 'ok' ? { color: 'var(--green)', fontWeight: 600 } : undefined}
              role="status"
            >
              {notice.text}
            </p>
          )}
        </>
      ) : (
        <NoSite fetched={fetched} />
      )}

      <h3 className="section">This device</h3>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          background: 'var(--card)',
          border: '1px solid var(--line)',
          borderRadius: 8,
          padding: '0 12px',
        }}
      >
        <input
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="e.g. bench phone 2"
          aria-label="Device label"
          autoCapitalize="none"
          autoCorrect="off"
          style={{ flex: 1, fontSize: 17, padding: '12px 0', border: 'none', outline: 'none', background: 'none' }}
        />
      </div>
      <p className="help">
        A browser will not say which handset this is, so without a label every session from every
        Android phone in the greenhouse is recorded the same way. Field of view differs between
        handsets, and a measurement series that shifts when someone picks up a different phone is a
        real effect — this is what makes it visible in the data instead of looking like the plants
        changed. Without a label the app records: {deviceModel()}
      </p>
      <button
        className="btn-ghost"
        onClick={saveLabel}
        disabled={label.trim() === savedLabel}
        style={{ marginTop: 4 }}
      >
        {label.trim() === savedLabel ? 'Label saved' : 'Save label'}
      </button>

      <h3 className="section">Tilt sensor</h3>
      <p className="help" style={{ marginTop: 0 }}>
        Tilt is the one rejectable condition that can be known before the shutter rather than after,
        and it is the one a grower is least able to feel. Checking here is safe: on iOS the prompt
        only appears if it has never been answered, and answering it from this screen means the
        first capture of a round is not the thing that discovers the answer.
      </p>
      <button
        className="btn-ghost"
        // Called straight from the click, with no await before it. iOS requires
        // requestPermission to run inside a user gesture, and a state update or
        // an await first is enough to lose it — the call then throws and is
        // reported as 'denied' for a grower who was never asked.
        onClick={() => {
          void requestMotionPermission().then(setMotion);
        }}
      >
        Check motion access
      </button>
      {motion && (
        <p className="help" role="status">
          {MOTION_TEXT[motion]}
        </p>
      )}

      <h3 className="section">Account</h3>
      <WhoIsSignedIn />
      <SendNow />
      <SignOut />

      {!isInstalled() && (
        <p className="help" style={{ marginTop: 20 }}>
          This app is running as a browser tab. On iPhone, site storage is cleared after about seven
          days without a visit unless the app has been added to the home screen — and unsynced
          captures live in that storage. Share → Add to Home Screen before working a bench offline.
        </p>
      )}
    </div>
  );
}

/**
 * Shown in place of the scale form when this device has no site cached.
 *
 * The previous version of this said "Sync once while online to load your site"
 * in every case. That instruction was, for most of the app's life, impossible to
 * follow: nothing in the app pulled reference data at all, so the button it
 * pointed at could be pressed forever without ever loading a site. The pull is
 * wired up now, and this panel reports what the attempt actually did rather than
 * repeating one instruction at four different situations.
 *
 * The multi-site paragraph is kept, but only for the case it describes. Telling
 * a grower whose phone is simply offline that scale settings are per site and a
 * site must be chosen is answering a question they did not ask with a fact that
 * cannot help them.
 */
function NoSite({ fetched }: { fetched: ReferenceDataResult | null }) {
  const { title, body } = ((): { title: string; body: string } => {
    switch (fetched?.kind) {
      case 'offline':
        return {
          title: 'No site on this phone yet',
          body: 'Scale settings have to be fetched once and this phone has no connection right now. Nothing else needs one — captures and measurements work offline all day.',
        };
      case 'signed-out':
        return {
          title: 'No site on this phone yet',
          body: 'This phone is not signed in, so it cannot fetch your site. Sign in below while there is signal.',
        };
      case 'failed':
        return {
          title: 'Could not fetch your site',
          body: `The server did not answer: ${fetched.message}. Nothing has been changed. Try Send now where the signal is better.`,
        };
      case 'pulled':
        return {
          title: 'No site to load',
          body: 'This phone reached the server and found no active plants, so there is no site to configure. Sites, benches and plants are created by your administrator — ask them to set one up, then open this screen again.',
        };
      default:
        return {
          title: 'No site loaded',
          body: 'Tap Send now below to load your site. If your organisation has more than one site, scale settings are per site and the site has to be chosen before it can be edited — picking one automatically would scale captures by another greenhouse’s pot size.',
        };
    }
  })();

  return (
    <div style={{ textAlign: 'center', padding: '32px 0' }}>
      <h2 style={{ fontSize: 17, fontWeight: 600, margin: '0 0 8px' }}>{title}</h2>
      <p style={{ fontSize: 14, lineHeight: '20px', color: 'var(--muted)', margin: 0 }}>{body}</p>
    </div>
  );
}

/**
 * Whose work this phone is currently recording.
 *
 * Every capture is stamped with the signed-in operator and nothing on any other
 * screen says who that is. On a personal phone that is a curiosity; on a phone
 * that lives on a bench and gets picked up by whoever is walking past, it is the
 * difference between noticing a mistake and making a season of them. Shown as
 * the email address because that is what was typed to get in — a name would be
 * friendlier and would not let anyone verify it is really their account.
 */
function WhoIsSignedIn() {
  const [email, setEmail] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    // `getSession` reads localStorage and does not touch the network, so this
    // is honest offline. `getUser()` would go to the server and leave this line
    // blank for the entire greenhouse day, which is when it matters most.
    void supabase.auth.getSession().then(({ data }) => {
      if (live) setEmail(data.session?.user?.email ?? null);
    });
    return () => {
      live = false;
    };
  }, []);

  return (
    <p className="help" style={{ marginBottom: 12 }}>
      {email ? (
        <>
          Captures on this phone are being recorded as <strong>{email}</strong>. Hand the phone on
          only after signing out, or the next person&apos;s work is filed under this account.
        </>
      ) : (
        'Checking which account this phone is signed in as…'
      )}
    </p>
  );
}

/**
 * Send everything that is waiting, and show what will not go.
 *
 * The app syncs nothing on its own — there is no background scheduler and no
 * sync-on-reconnect — so without this button a queue could only ever grow. That
 * is not merely untidy: `handoverDecision` refuses a new operator while a queue
 * exists, so a phone with no way to drain would eventually refuse everybody and
 * lock itself to whoever used it last. This is the remedy the refusal message
 * tells people to use, so it has to actually work.
 *
 * ## The stuck queue, which is why the second button exists
 *
 * `ready()` skips rows that have reached MAX_ATTEMPTS, but `pendingCounts`
 * still counts them. A row that failed twelve times for a reason since fixed —
 * a plant deleted server-side, a policy corrected — therefore sits in the count
 * forever while every send moves nothing. The grower is told there is work
 * waiting, the handover rules refuse the next operator on the strength of that
 * same count, and the only instruction the app gives is a button that provably
 * cannot help. That is the "refusal with no remedy" case, and it welds the
 * phone to one person.
 *
 * So dead rows are shown, with the error the server actually gave, and can be
 * put back in the queue. They are never discarded here: dropping a row because
 * it failed is the one thing that turns a stuck sync into lost data.
 *
 * Failures are reported as prominently as successes, and images are counted
 * separately from rows. A send that uploads nine images, fails the tenth and
 * reports "sent 1 of 1" is how a missing photograph becomes invisible.
 */
function SendNow() {
  const [pending, setPending] = useState<number | null>(null);
  const [stuck, setStuck] = useState<{ n: number; lastError: string | null }>({
    n: 0,
    lastError: null,
  });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  // A ref, for the same reason as SignIn.tsx: `busy` is captured in this
  // callback's closure and a second tap in the same tick reads the stale value.
  // Here that let a second run start, get 'already-running' back, and then clear
  // `busy` in its own `finally` while the first send was still in flight — which
  // re-enabled the button mid-send and made the state worse with every tap.
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    const [q, d] = await Promise.all([queueSummary(), deadRows()]);
    setPending(q.total);
    setStuck({ n: d.length, lastError: d[0]?.lastError ?? null });
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setResult(null);
    try {
      const { orgId } = await cachedIdentity();
      if (!orgId) {
        setResult('This phone does not know its organisation yet. Sign out and back in while online.');
        return;
      }
      const r = await sync(orgId);
      if (!r.ran) {
        setResult(
          r.reason === 'signed-out'
            ? 'The session has expired. Sign out and back in, then try again.'
            : 'A send is already running.',
        );
        return;
      }
      // Images and rows are counted separately because they fail separately: a
      // capture whose image has not uploaded is skipped rather than failed, so
      // folding the two together produces a sentence that is arithmetically
      // true and practically a lie.
      const parts: string[] = [`Sent ${r.rowsSynced} of ${r.rowsSynced + r.rowsFailed} records.`];
      if (r.imagesUploaded > 0 || r.imagesFailed > 0) {
        parts.push(`Uploaded ${r.imagesUploaded} photograph${r.imagesUploaded === 1 ? '' : 's'}.`);
      }
      if (r.imagesFailed > 0) {
        parts.push(
          `${r.imagesFailed} photograph${r.imagesFailed === 1 ? '' : 's'} did not upload and ${r.imagesFailed === 1 ? 'is' : 'are'} still on this phone.`,
        );
      }
      parts.push(
        r.remaining > 0
          ? `${r.remaining} still waiting.`
          : 'Nothing is left waiting on this phone.',
      );
      // Said explicitly, because "still waiting" plus a send that moved nothing
      // otherwise reads as "tap again" forever.
      if (r.remaining > 0 && r.rowsSynced === 0 && r.rowsFailed === 0) {
        parts.push('Sending again will not move them on its own — see below.');
      }
      // The pull is reported last and separately, because it is the other
      // direction and it fails on its own. Saying nothing when it succeeds
      // would hide the only feedback that this button is what loads the plant
      // list; saying nothing when it fails would leave a grower with a stale
      // picker and a message that read like a clean success.
      if (r.pullError) {
        parts.push(
          `The plant list could not be refreshed (${r.pullError}) — everything above still sent, and the list already on this phone is unchanged.`,
        );
      } else {
        parts.push(`Plant list refreshed: ${r.plantsPulled} plant${r.plantsPulled === 1 ? '' : 's'}.`);
      }
      setResult(parts.join(' '));
    } catch (err: any) {
      // Reported, never swallowed. A send that throws and says nothing is
      // indistinguishable from a send that worked.
      setResult(`Could not send: ${err?.message ?? 'unknown error'}. Nothing has been lost.`);
    } finally {
      inFlight.current = false;
      setBusy(false);
      await refresh();
    }
  }, [refresh]);

  const retry = useCallback(async () => {
    await retryDeadRows();
    await refresh();
    setResult('Put back in the queue. Tap Send to try them again.');
  }, [refresh]);

  return (
    <div style={{ marginBottom: 16 }}>
      <button className="btn-secondary" onClick={() => void run()} disabled={busy || pending === 0}>
        {busy ? 'Sending…' : pending === 0 ? 'Nothing to send' : `Send ${pending ?? ''} waiting`}
      </button>
      {result && (
        <p className="help" role="status" style={{ marginTop: 8 }}>
          {result}
        </p>
      )}
      {stuck.n > 0 && (
        <div className="card warn" style={{ marginTop: 12 }}>
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: '19px', color: 'var(--ink)' }}>
            {stuck.n} item{stuck.n === 1 ? '' : 's'} {stuck.n === 1 ? 'has' : 'have'} failed enough
            times to stop being retried, so sending will not move {stuck.n === 1 ? 'it' : 'them'}.
            Nothing has been deleted. If whatever caused this has been fixed, put{' '}
            {stuck.n === 1 ? 'it' : 'them'} back in the queue.
          </p>
          {stuck.lastError && (
            <p className="foot" style={{ marginTop: 8, wordBreak: 'break-word' }}>
              Last error: {stuck.lastError}
            </p>
          )}
          <button className="btn-secondary" style={{ marginTop: 10 }} onClick={() => void retry()}>
            Put {stuck.n === 1 ? 'it' : 'them'} back in the queue
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Sign out, in two taps when there is unsent work and one when there is not.
 *
 * The confirmation is not politeness. Signing out over a queue does not delete
 * anything, but it strands it: `handoverDecision` will refuse the next person,
 * and the only way those captures reach the server is the same account signing
 * back in. Someone about to hand over a phone at the end of a shift is exactly
 * the person who can prevent that, and exactly the person who will not think of
 * it unless asked.
 *
 * It is a warning and not a block. A grower finishing in a greenhouse with no
 * signal cannot drain the queue however much they would like to, and a hard
 * refusal would only teach the team to clear site data instead — which does
 * delete the photographs.
 */
function SignOut() {
  const [warning, setWarning] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);

  const begin = useCallback(async () => {
    setBusy(true);
    try {
      const w = await pendingSignOutWarning();
      if (!w) {
        // Nothing queued: no ceremony. A confirmation over an empty queue is a
        // dialog that is always dismissed, which is how the one that matters
        // gets dismissed too.
        await signOut();
        return;
      }
      setWarning(w);
      setAsked(true);
    } finally {
      setBusy(false);
    }
  }, []);

  if (!asked) {
    return (
      <button className="btn-ghost" onClick={begin} disabled={busy}>
        Sign out
      </button>
    );
  }

  return (
    <div className="card warn">
      <p style={{ margin: 0, fontSize: 13.5, lineHeight: '19px', color: 'var(--ink)' }}>{warning}</p>
      <div className="row" style={{ marginTop: 12 }}>
        <button className="btn-secondary" onClick={() => setAsked(false)}>
          Stay signed in
        </button>
        <button
          className="btn-ghost"
          style={{ color: 'var(--bad-ink)' }}
          onClick={() => {
            void signOut();
          }}
        >
          Sign out anyway
        </button>
      </div>
    </div>
  );
}

function MmField(props: {
  value: string;
  onChange: (t: string) => void;
  label: string;
  help: string;
}) {
  return (
    <div>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          background: 'var(--card)',
          border: '1px solid var(--line)',
          borderRadius: 8,
          padding: '0 12px',
        }}
      >
        <input
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
          placeholder="unset"
          aria-label={props.label}
          // `inputMode="decimal"` rather than `type="number"`: a number input
          // silently clears itself on text the browser dislikes, which would
          // turn a typo into an unset field, and it refuses the comma that a
          // Dutch keyboard offers by default. parseMm accepts either separator.
          inputMode="decimal"
          autoComplete="off"
          style={{ flex: 1, fontSize: 17, padding: '12px 0', border: 'none', outline: 'none', background: 'none' }}
        />
        <span style={{ fontSize: 15, color: 'var(--faint)', marginLeft: 8 }}>mm</span>
      </div>
      <p className="help">{props.help}</p>
    </div>
  );
}
