/**
 * Tap-to-measure.
 *
 * The photo is already saved by the time this screen opens — that is deliberate,
 * and it is what makes everything here optional. A grower interrupted halfway
 * through, or who decides the frame is not worth measuring, loses nothing: the
 * capture, its quality metrics and its plant identity are already committed and
 * will sync. This screen only ever ADDS.
 *
 * Two steps, and the first one is skipped whenever it cannot help:
 *
 *   1. SCALE. Tap across the pot rim (or the fiducial tag). Only shown when the
 *      frozen settings actually name a physical size to tap across; there is no
 *      point asking a grower to calibrate against a number nobody has entered.
 *   2. LEAF. Tap the base and the tip of the heart leaf for a length, or trace
 *      its outline for a training label as well.
 *
 * The scale used is the one FROZEN at the shutter and handed over by the capture
 * screen, never re-read from settings. Between the photograph and this screen a
 * colleague in the office may have changed the site's default pot diameter, and
 * scaling this frame by the new value would attribute a measurement to a setup
 * that did not exist when it was taken. See ui/handoff.ts for what happens when
 * the handoff is gone: pixels, and a sentence saying so — never a reconstruction.
 *
 * ## The one thing that must not drift
 *
 * `screenToImage` assumes a COVER fit: it scales by `Math.max` of the two
 * ratios and centres the overflow. The image below is therefore rendered with
 * `object-fit: cover` and `object-position: center`, and the element it is
 * measured against is the same element the taps are measured against. If those
 * ever disagree — a border, a padding, a `contain` — every stored polygon is
 * silently offset, the measurement still looks plausible, and nothing in the
 * data reveals it.
 *
 * The rect is read from the CONTAINER div — the same element that receives the
 * taps — and the image is absolutely positioned `inset: 0` inside it with no
 * border and no padding, so the two boxes are identical by construction rather
 * than by coincidence. `box-sizing: border-box` (ui/theme.css) is what keeps
 * that true. It is measured with a ResizeObserver and not window dimensions
 * because the box changes without a re-render: a rotation, the iOS URL bar
 * collapsing, the panel below growing as taps accumulate.
 *
 * If a border or padding is ever added to that div, the image must move to a
 * ref of its own and be measured directly. Nothing will fail loudly if it does
 * not.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { getCapture, insertAnnotation, insertMeasurement, setCaptureScale } from '../db/database';
import { imageToScreen, screenToImage } from '../measure/geometry';
import {
  MIN_OUTLINE_POINTS,
  SCALE_TAP_MESSAGES,
  measureFromTaps,
  scaleFromTaps,
} from '../measure/tapMeasure';
import { objectUrl } from '../platform/blobStore';
import { clearHandoff, recallHandoff, validHandoff, type Handoff } from '../ui/handoff';
import { newUuid } from '../ids';
import type { Point } from '../types';

type Step = 'scale' | 'leaf' | 'saved';

const MARK = 26;

export function MeasureScreen() {
  const navigate = useNavigate();
  const { captureUuid } = useParams<{ captureUuid: string }>();
  const location = useLocation();

  const [handoff, setHandoff] = useState<Handoff | null | 'loading'>('loading');
  const [recovered, setRecovered] = useState(false);

  useEffect(() => {
    if (!captureUuid) {
      setHandoff(null);
      return;
    }
    let live = true;
    (async () => {
      // Navigation state first — it is the freshest and needs no I/O. Then
      // sessionStorage, which survives a reload of this tab. Both go through
      // the same validator: location state is serialised into the history
      // entry by the browser, so it is no more trustworthy than storage.
      const h = validHandoff(location.state, captureUuid) ?? recallHandoff(captureUuid);
      if (h) {
        if (live) setHandoff(h);
        return;
      }

      // Neither survived. The capture row still has the file and its dimensions,
      // so the frame can still be measured — in pixels. The frozen pot diameter
      // is NOT on the row and is not looked up: see handoff.ts.
      const c = await getCapture(captureUuid);
      if (!live) return;
      if (!c) {
        setHandoff(null);
        return;
      }
      setRecovered(true);
      setHandoff({
        captureUuid,
        plantId: c.plantId,
        localUri: c.localUri,
        imageWidth: c.imageWidth,
        imageHeight: c.imageHeight,
        frozen: {
          scaleMethod: 'none',
          potDiameterMm: null,
          fiducialSizeMm: null,
          potDiameterSource: null,
          resolvable: false,
        },
        banner: {
          text: 'Reopened after a reload. The scale from the moment of capture is no longer in memory, so this frame measures in pixels — the millimetres can be filled in later from the stored length.',
          warn: true,
        },
      });
    })();
    return () => {
      live = false;
    };
  }, [captureUuid, location.state]);

  if (handoff === 'loading') {
    return (
      <div className="centre">
        <div className="spinner" />
      </div>
    );
  }

  if (!handoff) {
    return (
      <div className="centre">
        <h2 style={{ fontSize: 17, fontWeight: 600, margin: '0 0 8px' }}>Capture not found</h2>
        <p style={{ fontSize: 14, lineHeight: '20px', color: 'var(--muted)', margin: 0 }}>
          Nothing on this device matches that capture. If it was taken on another phone, the
          photograph is measured there — a capture is only ever measured on the device that holds
          the image.
        </p>
        <button className="btn-secondary" style={{ marginTop: 20 }} onClick={() => navigate('/plants')}>
          Choose a plant
        </button>
      </div>
    );
  }

  // Keyed so a second capture cannot inherit the first one's taps: without the
  // key React reuses the component across a `replace` navigation between two
  // /measure routes and the tap arrays would carry over.
  return <Measure key={handoff.captureUuid} handoff={handoff} recovered={recovered} />;
}

function Measure({ handoff, recovered }: { handoff: Handoff; recovered: boolean }) {
  const navigate = useNavigate();
  const { frozen, banner } = handoff;

  const image = useMemo(
    () => ({ width: handoff.imageWidth, height: handoff.imageHeight }),
    [handoff.imageWidth, handoff.imageHeight],
  );

  // The physical span the grower will be asked to tap across, or null when the
  // settings do not supply one. This single value is what decides whether the
  // scale step exists at all.
  const knownMm =
    frozen.scaleMethod === 'pot_rim'
      ? frozen.potDiameterMm
      : frozen.scaleMethod === 'fiducial'
        ? frozen.fiducialSizeMm
        : null;

  const canvas = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ width: 1, height: 1 });
  const [src, setSrc] = useState<string | null>(null);
  const [srcError, setSrcError] = useState<string | null>(null);

  const [step, setStep] = useState<Step>(knownMm !== null ? 'scale' : 'leaf');
  const [scaleTaps, setScaleTaps] = useState<Point[]>([]);
  const [leafTaps, setLeafTaps] = useState<Point[]>([]);
  const [pxPerMm, setPxPerMm] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // OPFS is not addressable by URL, so the image has to be read out and wrapped
  // in a blob: URL. Revoked on unmount — a bench of two hundred captures would
  // otherwise pin two hundred multi-megabyte blobs in memory for the life of the
  // tab, which on a phone ends as a reload in the middle of a round.
  useEffect(() => {
    let url: string | null = null;
    let live = true;
    objectUrl(handoff.localUri).then(
      (u) => {
        url = u;
        if (live) setSrc(u);
        else URL.revokeObjectURL(u);
      },
      (e) => live && setSrcError(String(e?.message ?? e)),
    );
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [handoff.localUri]);

  // The tap-to-image conversion depends on the displayed box, and the box
  // changes without a re-render: a rotation, the iOS URL bar collapsing, the
  // on-screen keyboard. A ResizeObserver is the only thing that sees all three.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const read = () => {
      const r = el.getBoundingClientRect();
      setView({ width: r.width, height: r.height });
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Every tap is converted to ORIGINAL image coordinates the moment it is made,
  // not at save time. Doing it here means the screen geometry that produced the
  // tap is still the geometry in scope; deferring it would leave stored
  // coordinates depending on whether the phone had since been rotated.
  const tap = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (step === 'saved' || !(image.width > 0)) return;
      // Measured against the element's own rect, not clientX alone: the canvas
      // does not start at the top of the viewport, and on a scrolled page
      // pageX/clientX differ by an amount that is zero in every quick test and
      // wrong the moment the panel grows.
      const r = e.currentTarget.getBoundingClientRect();
      const p = screenToImage({ x: e.clientX - r.left, y: e.clientY - r.top }, view, image);
      setProblem(null);
      if (step === 'scale') {
        setScaleTaps((prev) => (prev.length >= 2 ? [p] : [...prev, p]));
      } else {
        setLeafTaps((prev) => [...prev, p]);
      }
    },
    [step, view, image],
  );

  const confirmScale = useCallback(() => {
    if (scaleTaps.length !== 2) return;
    const r = scaleFromTaps(scaleTaps[0], scaleTaps[1], knownMm, image);
    if (!r.ok) {
      setProblem(SCALE_TAP_MESSAGES[r.problem]);
      return;
    }
    setPxPerMm(r.pxPerMm);
    setStep('leaf');
  }, [scaleTaps, knownMm, image]);

  const measured = useMemo(() => measureFromTaps(leafTaps, pxPerMm), [leafTaps, pxPerMm]);

  const save = useCallback(async () => {
    if (!measured || saving) return;
    setSaving(true);
    try {
      const now = new Date().toISOString();
      const annotationUuid = newUuid();

      // Scale first. If the app dies between these two writes, a capture with a
      // scale and no measurement is a recoverable state — the frame can be
      // measured again — whereas a measurement whose capture says px_per_mm is
      // null would carry millimetres that nothing else in the database supports.
      if (pxPerMm !== null) {
        await setCaptureScale(handoff.captureUuid, pxPerMm, frozen.scaleMethod, null);
      }

      await insertAnnotation({
        clientUuid: annotationUuid,
        captureClientUuid: handoff.captureUuid,
        leafClass: 'heart',
        tap: leafTaps[0] ?? null,
        polygon: leafTaps,
        source: 'grower_tap',
        wasCorrected: false,
        // Never 'approved' from the device. Only an agronomist's review admits
        // geometry into the training set, and a grower marking their own taps
        // approved would put unreviewed labels into a dataset that claims to
        // contain only reviewed ones.
        reviewStatus: 'unreviewed',
        createdAt: now,
      });

      await insertMeasurement({
        clientUuid: newUuid(),
        annotationClientUuid: annotationUuid,
        plantId: handoff.plantId,
        measuredAt: now,
        lengthPx: measured.lengthPx,
        widthPx: measured.widthPx,
        areaPx: measured.areaPx,
        pxPerMm,
        method: 'tap_assisted',
        isGroundTruth: false,
      });

      clearHandoff(handoff.captureUuid);
      setStep('saved');
    } catch (e: any) {
      // Surfaced rather than swallowed. A failed write here is the difference
      // between a measured frame and an unmeasured one, and the grower is the
      // only person who can retake or retry it.
      setProblem(`Not saved: ${e?.message ?? e}. The photograph is safe; the taps are not.`);
    } finally {
      setSaving(false);
    }
  }, [measured, saving, pxPerMm, frozen.scaleMethod, handoff, leafTaps]);

  const marks = step === 'scale' ? scaleTaps : leafTaps;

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
      <div
        ref={canvas}
        onPointerUp={tap}
        style={{
          position: 'relative',
          flex: '1 1 auto',
          minHeight: 0,
          background: '#111',
          overflow: 'hidden',
          touchAction: 'none',
          cursor: step === 'saved' ? 'default' : 'crosshair',
        }}
      >
        {src && (
          <img
            src={src}
            alt=""
            draggable={false}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              // Must match screenToImage's Math.max fit. Do not change either
              // one without changing the other.
              objectFit: 'cover',
              objectPosition: 'center',
              pointerEvents: 'none',
              userSelect: 'none',
            }}
          />
        )}
        {srcError && (
          <p style={{ color: '#f09384', padding: 16, fontSize: 13 }}>
            The photograph could not be read from this device&apos;s storage ({srcError}). The
            capture row still exists and will sync; the image cannot be measured here.
          </p>
        )}
        {marks.map((p, i) => {
          const sp = imageToScreen(p, view, image);
          return (
            <div
              key={i}
              aria-hidden
              style={{
                position: 'absolute',
                left: sp.x - MARK / 2,
                top: sp.y - MARK / 2,
                width: MARK,
                height: MARK,
                borderRadius: MARK / 2,
                border: '2px solid #fff',
                background: 'rgba(31,107,58,0.75)',
                color: '#fff',
                fontSize: 12,
                fontWeight: 700,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                pointerEvents: 'none',
              }}
            >
              {i + 1}
            </div>
          );
        })}
      </div>

      <div
        style={{
          flex: '0 0 auto',
          maxHeight: '46%',
          overflowY: 'auto',
          background: 'var(--bg)',
          padding: 16,
          paddingBottom: `calc(28px + var(--safe-bottom))`,
        }}
      >
        {banner && (
          <p
            style={{
              fontSize: 12.5,
              margin: '0 0 10px',
              color: banner.warn || recovered ? 'var(--warn-ink-soft)' : 'var(--hint)',
            }}
          >
            {banner.text}
          </p>
        )}

        {step === 'scale' && (
          <>
            <h2 style={{ fontSize: 17, fontWeight: 700, margin: '0 0 6px' }}>
              {frozen.scaleMethod === 'fiducial'
                ? 'Tap across the tag'
                : 'Tap straight across the pot rim'}
            </h2>
            <p style={{ fontSize: 13.5, lineHeight: '20px', color: 'var(--muted)', margin: 0 }}>
              Two taps on opposite edges, through the middle — not from the centre to the edge. This
              is what converts pixels to millimetres, and it is the one number that affects every
              measurement on this photo.
            </p>
            <p style={{ fontSize: 13, color: 'var(--green)', fontWeight: 600, margin: '8px 0 0' }}>
              Known size: {knownMm} mm
            </p>
            <div className="row">
              <button className="btn-ghost" onClick={() => setScaleTaps([])}>
                Clear
              </button>
              <button
                className="btn-primary"
                style={{ marginTop: 0, flexGrow: 1 }}
                disabled={scaleTaps.length !== 2}
                onClick={confirmScale}
              >
                Use this scale ({scaleTaps.length}/2)
              </button>
            </div>
            <button
              className="btn-ghost"
              onClick={() => {
                setPxPerMm(null);
                setStep('leaf');
              }}
            >
              Skip — measure in pixels only
            </button>
          </>
        )}

        {step === 'leaf' && (
          <>
            <h2 style={{ fontSize: 17, fontWeight: 700, margin: '0 0 6px' }}>Tap the heart leaf</h2>
            <p style={{ fontSize: 13.5, lineHeight: '20px', color: 'var(--muted)', margin: 0 }}>
              Two taps — base then tip — give a length. Tracing the outline instead, with at least{' '}
              {MIN_OUTLINE_POINTS} taps, also produces a training label for the model.
            </p>
            <p
              aria-live="polite"
              style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink)', margin: '10px 0 0' }}
            >
              {readout(measured, leafTaps.length)}
            </p>
            <div className="row">
              <button className="btn-ghost" onClick={() => setLeafTaps((p) => p.slice(0, -1))}>
                Undo
              </button>
              <button className="btn-ghost" onClick={() => setLeafTaps([])}>
                Clear
              </button>
            </div>
            <button
              className="btn-primary"
              style={{ marginTop: 12 }}
              disabled={!measured || saving}
              onClick={save}
            >
              {saving ? 'Saving…' : 'Save measurement'}
            </button>
          </>
        )}

        {step === 'saved' && (
          <>
            <h2 style={{ fontSize: 17, fontWeight: 700, margin: '0 0 6px' }}>Saved</h2>
            <p style={{ fontSize: 13.5, lineHeight: '20px', color: 'var(--muted)', margin: 0 }}>
              {measured?.lengthMm !== null && measured?.lengthMm !== undefined
                ? `${measured.lengthMm.toFixed(1)} mm. `
                : `${measured?.lengthPx.toFixed(0)} px, unscaled. `}
              It will upload when this phone has signal.
            </p>
            <button
              className="btn-primary"
              style={{ marginTop: 12 }}
              onClick={() => navigate('/plants', { replace: true })}
            >
              Next plant
            </button>
            <button className="btn-ghost" onClick={() => navigate('/', { replace: true })}>
              Home
            </button>
          </>
        )}

        {problem && <p className="problem">{problem}</p>}
      </div>
    </div>
  );
}

/** What the grower sees change as they tap. */
function readout(measured: ReturnType<typeof measureFromTaps>, taps: number): string {
  if (taps === 0) return 'No taps yet.';
  if (taps === 1) return '1 tap — tap the other end of the leaf.';
  if (!measured) return 'Those taps are too close together to be a measurement.';
  const label = measured.isOutline ? `Outline, ${taps} points` : 'Length, base to tip';
  if (measured.lengthMm === null) {
    return `${label}: ${measured.lengthPx.toFixed(0)} px (no scale — millimetres unavailable)`;
  }
  return `${label}: ${measured.lengthMm.toFixed(1)} mm`;
}
