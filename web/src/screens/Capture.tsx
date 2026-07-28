/**
 * Capture screen.
 *
 * The one screen a grower uses hundreds of times a day, so everything here is
 * shaped by that: no confirmations, no menus, one large target, and every piece
 * of state that could invalidate the photo shown BEFORE the shutter rather than
 * after. The plant code and the scale it will be measured with sit at the top,
 * because discovering at the end of a bench that fifty captures were against the
 * wrong plant is the failure this app most needs to make impossible.
 *
 * The quality gate runs AFTER the shutter, not live on the preview. On the
 * native app that was a platform constraint; in the browser it is a choice, and
 * the reason is throughput. Scoring the preview would mean decoding a frame,
 * reducing it and running a Laplacian on the main thread several times a second,
 * on the same thread that is painting the preview, while the SQLite worker is
 * still finishing the last capture's write. The live tilt readout exists to
 * soften the delay, since tilt is the one rejectable condition that CAN be known
 * before the shutter, and it is the one a grower is least able to feel.
 *
 * A rejected frame is not saved. On the native app "not saved" happened by
 * itself — the still lived in the OS cache directory. Here the still must be
 * written to OPFS before it can be decoded, so `discard()` deletes it explicitly
 * on every refusal path. Miss that and OPFS accumulates every blurred frame a
 * grower ever took, invisibly, until the origin hits its quota mid-round and the
 * next GOOD capture is the one that fails.
 *
 * ## What the web gives up here
 *
 * `getUserMedia` returns a preview-grade stream. The calibration frames behind
 * `THRESHOLDS` were 4284x5712; a browser will typically hand over 1920x1080 or
 * 3840x2160. The gate still runs — every frame is reduced to WORK_WIDTH before
 * scoring, so the scores remain comparable to each other — but the thresholds
 * were derived from sharper source material than this, and the honest reading is
 * that the blur threshold is now conservative rather than calibrated.
 * CAPTURE_PROTOCOL.md records this, and re-running tools/calibrate_quality.ts
 * against frames from a real phone browser is outstanding work, not a detail.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { getPlant, insertCapture, resolveScaleForPlant } from '../db/database';
import { assess, ISSUE_MESSAGES, THRESHOLDS } from '../quality/qualityGate';
import { buildCapture, REFUSAL_MESSAGES, scaleBanner } from '../capture/capturePipeline';
import { loadForGate } from '../capture/imageSource';
import { ensureOpenSession } from '../capture/session';
import { deviceInfo } from '../capture/device';
import { pitchRollFromGravity, tiltFromGravity } from '../capture/tilt';
import { CameraError, closeCamera, grabStill, openCamera, type OpenCamera } from '../platform/camera';
import { GravityWatcher, requestMotionPermission } from '../platform/motion';
import { deleteBlob, localUriFor, writeBlob } from '../platform/blobStore';
import { stashHandoff } from '../ui/handoff';
import { newUuid } from '../ids';
import type { Plant, QualityIssue, ResolvedScale, Uuid } from '../types';

/** Tilt readout refresh. Enough to feel live, cheap enough to leave on. */
const MOTION_INTERVAL_MS = 200;

type Phase =
  | { kind: 'loading' }
  | { kind: 'blocked'; message: string; retry?: 'camera' }
  | { kind: 'ready' }
  | { kind: 'working'; step: string }
  | { kind: 'rejected'; message: string; issues: QualityIssue[] };

export function CaptureScreen() {
  const navigate = useNavigate();
  const { plantId } = useParams<{ plantId: string }>();

  const video = useRef<HTMLVideoElement | null>(null);
  const cam = useRef<OpenCamera | null>(null);
  const watcher = useRef<GravityWatcher | null>(null);
  /** False once this screen is torn down, so an in-flight open can stand down. */
  const mounted = useRef(true);
  /** True while `shoot` is running. Guards the shutter against a double tap. */
  const inFlight = useRef(false);
  /** True while `startCamera` is running. Guards against a second open. */
  const opening = useRef(false);

  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [plant, setPlant] = useState<Plant | null>(null);
  const [scale, setScale] = useState<ResolvedScale | null>(null);
  const [sessionId, setSessionId] = useState<Uuid | null>(null);
  const [tiltDeg, setTiltDeg] = useState<number | null>(null);
  const [motionAsked, setMotionAsked] = useState(false);

  // Held in a ref as well as state: the shutter handler needs the value at the
  // instant of the press, and reading it from state would give whatever was
  // current when the handler was last rendered — up to a fifth of a second
  // stale, which at a brisk pan is several degrees.
  const motion = useRef<{ tilt: number | null; pitch: number | null; roll: number | null }>({
    tilt: null,
    pitch: null,
    roll: null,
  });

  // ------------------------------------------------------------------- setup

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!plantId) {
        setPhase({ kind: 'blocked', message: REFUSAL_MESSAGES.no_plant });
        return;
      }
      const [p, s, sess] = await Promise.all([
        getPlant(plantId),
        resolveScaleForPlant(plantId),
        ensureOpenSession(deviceInfo()),
      ]);
      if (cancelled) return;

      if (!p) {
        setPhase({
          kind: 'blocked',
          message: 'That plant is not in this device’s cache. Sync once while online.',
        });
        return;
      }
      if (!sess.ok) {
        setPhase({ kind: 'blocked', message: REFUSAL_MESSAGES.no_session });
        return;
      }
      setPlant(p);
      setScale(s);
      setSessionId(sess.session.id);
      setPhase({ kind: 'ready' });
    })();
    return () => {
      cancelled = true;
    };
  }, [plantId]);

  // Camera. Opened only once the plant and session are known, so a grower on a
  // stale link never sees the permission prompt for a screen that is about to
  // refuse them anyway.
  const startCamera = useCallback(async () => {
    // Both guards matter. `opening` stops the retry button from opening a second
    // stream while the first is still resolving; `cam.current` stops it opening
    // one when a stream is already live. Either would leak a MediaStream that
    // nothing holds a reference to, and a leaked track keeps the camera busy —
    // so the symptom appears on the NEXT plant, not this one.
    if (opening.current || cam.current) return;
    opening.current = true;
    try {
      const c = await openCamera();
      // The await above can outlive the screen: a grower who taps back while the
      // permission sheet is up unmounts this component, its cleanup runs against
      // a null ref, and then this line would install a live stream nobody can
      // ever stop.
      if (!mounted.current) {
        closeCamera(c);
        return;
      }
      cam.current = c;
      if (video.current) {
        video.current.srcObject = c.stream;
        // `play()` rejects if the element is detached before it resolves, which
        // is what a fast back-navigation does. Not a failure worth a screen.
        await video.current.play().catch(() => {});
      }
      setPhase({ kind: 'ready' });
    } catch (e) {
      if (!mounted.current) return;
      const err = e as CameraError;
      setPhase({
        kind: 'blocked',
        retry: err?.kind === 'denied' ? 'camera' : undefined,
        message:
          err?.kind === 'denied'
            ? 'The camera is needed to take measurements. Nothing is uploaded until the phone has signal, and photos stay on this device until then. If the browser is no longer asking, camera access has to be re-enabled for this site in the address bar or in Settings.'
            : err?.kind === 'none'
              ? 'No camera was found on this device.'
              : `The camera could not be opened: ${err?.message ?? 'unknown error'}`,
      });
    } finally {
      // Must run on every path, including the two early returns above. Left set,
      // this flag makes the guard permanent: the retry button would do nothing
      // for the rest of the mount, and the failure would look like a dead
      // button rather than a stuck flag.
      opening.current = false;
    }
  }, []);

  useEffect(() => {
    if (phase.kind !== 'ready' || cam.current) return;
    void startCamera();
  }, [phase.kind, startCamera]);

  // Coming back from the background.
  //
  // iOS stops the video track when Safari is backgrounded — a phone call, a
  // notification tapped, the screen locking while a grower walks to the next
  // bench. The track is not merely paused: `readyState` goes to 'ended' and it
  // never restarts. Without this the preview returns as a black rectangle, the
  // shutter still looks armed, and `grabStill` either throws or captures the
  // last frame from before the interruption — a photograph of the previous
  // plant, filed against this one. That is the failure mode this whole app is
  // built to make impossible, so it is worth an event listener.
  //
  // The element is also re-played unconditionally: Safari pauses it on hide
  // even when the track survives, and a paused element has no fresh frame for
  // the canvas even though the preview looks live.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const c = cam.current;
      if (!c) return;
      // Nothing to grab from and nothing that can recover on its own.
      if (c.track.readyState === 'ended') {
        closeCamera(c);
        cam.current = null;
        // Phase is moved as well as the ref. `awaitingCamera` is derived from a
        // ref, so clearing the ref alone does not re-render and the shutter
        // would stay lit over a camera that no longer exists — a tap would fall
        // through `shoot`'s null check and do nothing at all, which reads as a
        // broken button. Not a `blocked` phase: permission was already granted,
        // so this is a spinner for a beat, not a wall of explanation for a
        // problem that fixed itself.
        setPhase({ kind: 'working', step: 'Reopening the camera' });
        void startCamera();
        return;
      }
      void video.current?.play().catch(() => {});
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [startCamera]);

  // Every track is stopped on unmount. A live track holds the camera indicator
  // on and, on iOS, prevents the next getUserMedia from ever resolving — so
  // leaking one here would break the NEXT plant, not this one, which is the
  // hardest version of this bug to find.
  useEffect(() => {
    return () => {
      // Set first. An `openCamera()` still in flight checks this after it
      // resolves and closes its own stream, which is the only way to stop a
      // stream that did not exist yet when this cleanup ran.
      mounted.current = false;
      closeCamera(cam.current);
      cam.current = null;
      watcher.current?.stop();
      watcher.current = null;
    };
  }, []);

  // Motion. Permission was requested from the tap on the plant picker; this only
  // starts listening. A device with no motion sensors, or a grower who refused,
  // is not an error: tiltDeg stays null, the gate skips the tilt checks rather
  // than assuming zero, and the capture is recorded honestly as unknown tilt.
  useEffect(() => {
    const w = new GravityWatcher();
    w.start();
    watcher.current = w;

    const id = setInterval(() => {
      const g = w.gravity();
      const tilt = tiltFromGravity(g);
      const pr = pitchRollFromGravity(g);
      motion.current = { tilt, pitch: pr ? pr.pitchDeg : null, roll: pr ? pr.rollDeg : null };
      setTiltDeg(tilt);
    }, MOTION_INTERVAL_MS);

    return () => {
      clearInterval(id);
      w.stop();
    };
  }, []);

  const askMotion = useCallback(async () => {
    setMotionAsked(true);
    await requestMotionPermission();
    // The watcher is already listening; a granted permission simply starts the
    // events flowing into it. Nothing to restart.
  }, []);

  // ----------------------------------------------------------------- shutter

  const shoot = useCallback(async () => {
    const c = cam.current;
    const v = video.current;
    if (!c || !v || !plant || !sessionId) return;
    // A ref, not the `disabled` prop. React flushes discrete events
    // synchronously so the button is usually disabled before a second tap
    // lands, but "usually" is doing real work in that sentence: a second entry
    // would generate a second uuid and write a second file from the same frame.
    if (inFlight.current) return;
    inFlight.current = true;

    const at = motion.current;

    // Read once, here. `newUuid()` names the file and the row, and generating it
    // twice would write the image under one name and the row under another.
    const clientUuid = newUuid();

    // Derived BEFORE the write rather than from writeBlob's return value.
    // `writeBlob` creates the file handle and then writes into it, so a throw
    // partway — quota exceeded, which is exactly the failure this cleanup
    // exists for — leaves a partial file behind that a null uri could not name.
    const localUri = localUriFor(clientUuid);
    // Flips once the row exists. After that the file belongs to the database and
    // must NOT be cleaned up on the way out: a row pointing at a deleted image
    // is the one state worse than an orphaned image.
    let committed = false;

    setPhase({ kind: 'working', step: 'Saving photo' });

    try {
      const still = await grabStill(c, v);
      await writeBlob(clientUuid, still.blob);

      setPhase({ kind: 'working', step: 'Checking the photo' });
      const pixels = await loadForGate(localUri);
      const quality = assess(pixels, at.tilt);

      const outcome = buildCapture({
        clientUuid,
        sessionId,
        plantId: plant.id,
        capturedAt: new Date().toISOString(),
        localUri,
        // Passed through rather than checked here. A zero-dimension frame is
        // `buildCapture`'s `no_image` refusal, and routing it through the
        // pipeline means the grower reads the same sentence for it as for every
        // other refusal instead of a stray exception string.
        imageWidth: still.width,
        imageHeight: still.height,
        quality,
        scale,
        pitchDeg: at.pitch,
        rollDeg: at.roll,
      });

      if (!outcome.ok) {
        // The one place this project deletes data on purpose. See the header.
        await deleteBlob(localUri);
        setPhase({
          kind: 'rejected',
          message: REFUSAL_MESSAGES[outcome.reason],
          issues: outcome.issues,
        });
        return;
      }

      // Written before navigating, not after. The photo already exists in OPFS;
      // if the row is not committed first then a reload between here and the
      // measure screen leaves an orphaned file that nothing will ever upload.
      await insertCapture(outcome.capture);
      committed = true;

      const banner = scaleBanner(outcome.frozen);
      const handoff = {
        captureUuid: outcome.capture.clientUuid,
        plantId: plant.id,
        localUri: outcome.capture.localUri,
        imageWidth: outcome.capture.imageWidth,
        imageHeight: outcome.capture.imageHeight,
        // The frozen scale travels with the capture rather than being looked up
        // again on the next screen. A second lookup would read whatever the
        // settings say by then, which is the exact hole this design closes.
        frozen: outcome.frozen,
        banner,
      };
      stashHandoff(handoff);

      // `replace`, so Back from the measure screen does not return to a live
      // camera pointed at a plant that has already been captured.
      navigate(`/measure/${encodeURIComponent(outcome.capture.clientUuid)}`, {
        replace: true,
        state: handoff,
      });
    } catch (e: any) {
      // Any throw before the row exists leaves a file with nothing to upload it.
      // Unconditional, because a failed write can leave a partial file just as
      // easily as a successful one, and `deleteBlob` treats "already gone" as
      // the desired end state. Skipped once `committed`, at which point the file
      // is the row's and the throw came from the navigation, not the data.
      if (!committed) await deleteBlob(localUri).catch(() => {});
      setPhase({
        kind: 'rejected',
        message: `Could not save that photo: ${e?.message ?? 'unknown error'}`,
        issues: [],
      });
    } finally {
      inFlight.current = false;
    }
  }, [plant, sessionId, scale, navigate]);

  // ------------------------------------------------------------------ render

  if (phase.kind === 'loading') {
    return (
      <div className="centre">
        <div className="spinner" />
      </div>
    );
  }

  if (phase.kind === 'blocked') {
    return (
      <div className="centre">
        <p style={{ fontSize: 15, lineHeight: '22px', color: 'var(--muted)', margin: 0 }}>
          {phase.message}
        </p>
        {phase.retry === 'camera' && (
          <button className="btn-secondary" style={{ marginTop: 20 }} onClick={startCamera}>
            Try the camera again
          </button>
        )}
        <button
          className="btn-secondary"
          style={{ marginTop: 12 }}
          onClick={() => navigate('/plants', { replace: true })}
        >
          Choose a plant
        </button>
      </div>
    );
  }

  const tilt = tiltDeg;
  const tiltBad = tilt !== null && tilt > THRESHOLDS.tiltRejectDeg;
  const tiltWarn = tilt !== null && tilt > THRESHOLDS.tiltWarnDeg && !tiltBad;
  const busy = phase.kind === 'working';
  // Named for what it means to the grower, and deliberately not the `opening`
  // ref: this is "there is no live stream to shoot from", which stays true after
  // a failed open, whereas the ref is only true while a call is in flight.
  const awaitingCamera = !cam.current;

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        background: '#000',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <video
        ref={video}
        playsInline
        muted
        autoPlay
        // `object-fit: cover` matches `screenToImage`'s fit assumption on the
        // measure screen. The two must agree: the preview is where the grower
        // decides what is in frame, and the measure screen is where taps are
        // converted back to image pixels using exactly this geometry.
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
      />

      <div
        aria-live="polite"
        style={{
          position: 'relative',
          textAlign: 'center',
          padding: `calc(8px + var(--safe-top)) 16px 0`,
          pointerEvents: 'none',
          textShadow: '0 0 4px rgba(0,0,0,0.7)',
        }}
      >
        <div style={{ color: '#fff', fontSize: 20, fontWeight: 700 }}>{plant?.code ?? ''}</div>
        <div style={{ color: '#e8efe6', fontSize: 13, marginTop: 2 }}>{scaleLine(scale)}</div>
      </div>

      <div
        style={{
          position: 'relative',
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          pointerEvents: 'none',
        }}
      >
        <div
          style={{
            width: 150,
            height: 150,
            borderRadius: '50%',
            border: `2px solid ${tiltBad ? 'var(--bad)' : tiltWarn ? 'var(--warn-bright)' : 'rgba(255,255,255,0.85)'}`,
          }}
        />
        <div
          style={{
            marginTop: 10,
            color: 'rgba(255,255,255,0.85)',
            fontSize: 12.5,
            textShadow: '0 0 4px rgba(0,0,0,0.7)',
          }}
        >
          Crown under the circle
        </div>
      </div>

      <div
        style={{
          position: 'relative',
          padding: `10px 16px calc(28px + var(--safe-bottom))`,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          background: 'rgba(0,0,0,0.35)',
        }}
      >
        <div
          style={{
            fontSize: 13,
            marginBottom: 10,
            color: tiltBad ? 'var(--bad-soft)' : tiltWarn ? 'var(--warn-bright-soft)' : '#dfe7dd',
          }}
        >
          {tilt === null
            ? 'Tilt unavailable — measuring without it'
            : tiltBad
              ? `${tilt.toFixed(0)}° off flat — too tilted to measure`
              : tiltWarn
                ? `${tilt.toFixed(0)}° off flat — flatten the phone`
                : `${tilt.toFixed(0)}° off flat`}
        </div>

        {tilt === null && !motionAsked && (
          <button
            className="btn-ghost"
            style={{ color: '#cfe0d2', marginBottom: 8 }}
            onClick={askMotion}
          >
            Allow tilt sensor
          </button>
        )}

        {phase.kind === 'rejected' && (
          <div
            role="alert"
            style={{
              alignSelf: 'stretch',
              background: 'rgba(255,255,255,0.94)',
              borderRadius: 10,
              padding: 12,
              marginBottom: 12,
            }}
          >
            <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--bad-ink)', marginBottom: 6 }}>
              {phase.message}
            </div>
            {phase.issues.map((i) => (
              <div key={i} style={{ fontSize: 13.5, lineHeight: '20px', color: 'var(--muted)' }}>
                • {ISSUE_MESSAGES[i]}
              </div>
            ))}
            <div style={{ fontSize: 12.5, color: 'var(--faint)', marginTop: 8 }}>
              Nothing was saved. Take it again.
            </div>
          </div>
        )}

        <button
          onClick={shoot}
          disabled={busy || awaitingCamera}
          aria-label="Take measurement photo"
          style={{
            width: 76,
            height: 76,
            borderRadius: 38,
            background: busy || awaitingCamera ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.9)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {busy || awaitingCamera ? (
            <div className="spinner" style={{ borderTopColor: '#22331f' }} />
          ) : (
            <span
              aria-hidden
              style={{ width: 62, height: 62, borderRadius: 31, background: '#fff', display: 'block' }}
            />
          )}
        </button>

        <div style={{ color: '#dfe7dd', fontSize: 12.5, marginTop: 10 }}>
          {busy ? phase.step : awaitingCamera ? 'Opening the camera' : 'Tap to capture'}
        </div>
      </div>
    </div>
  );
}

/** One line stating what this capture will actually be measured with. */
function scaleLine(scale: ResolvedScale | null): string {
  if (!scale) return 'Scale unknown — will measure in pixels';
  if (!scale.resolvable) {
    return scale.reason === 'scale_method_none'
      ? 'Unscaled by choice — pixels only'
      : 'No scale configured — will measure in pixels';
  }
  if (scale.scaleMethod === 'pot_rim' && scale.potDiameterMm !== null) {
    return `${scale.potDiameterMm} mm pot (${scale.potDiameterSource})`;
  }
  if (scale.scaleMethod === 'fiducial' && scale.fiducialSizeMm !== null) {
    return `${scale.fiducialSizeMm} mm tag`;
  }
  return 'Scaled at capture';
}
