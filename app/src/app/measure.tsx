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
 * The scale used is the one FROZEN at the shutter and passed in through the
 * route, never re-read from settings. Between the photograph and this screen a
 * colleague in the office may have changed the site's default pot diameter, and
 * scaling this frame by the new value would attribute a measurement to a setup
 * that did not exist when it was taken.
 */

import { useCallback, useMemo, useState } from 'react';
import {
  Image,
  LayoutChangeEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { insertAnnotation, insertMeasurement, setCaptureScale } from '../db/database';
import { imageToScreen, screenToImage } from '../measure/geometry';
import {
  MIN_OUTLINE_POINTS,
  SCALE_TAP_MESSAGES,
  measureFromTaps,
  scaleFromTaps,
} from '../measure/tapMeasure';
import type { FrozenScale } from '../capture/capturePipeline';
import { newUuid } from '../ids';
import type { Point } from '../types';

type Step = 'scale' | 'leaf' | 'saved';

export default function MeasureScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    captureUuid?: string;
    plantId?: string;
    uri?: string;
    width?: string;
    height?: string;
    frozen?: string;
    banner?: string;
  }>();

  const image = useMemo(
    () => ({ width: Number(params.width ?? 0), height: Number(params.height ?? 0) }),
    [params.width, params.height],
  );
  const frozen = useMemo<FrozenScale | null>(() => parseFrozen(params.frozen), [params.frozen]);
  const banner = useMemo(() => parseBanner(params.banner), [params.banner]);

  // The physical span the grower will be asked to tap across, or null when the
  // settings do not supply one. This single value is what decides whether the
  // scale step exists at all.
  const knownMm = frozen
    ? frozen.scaleMethod === 'pot_rim'
      ? frozen.potDiameterMm
      : frozen.scaleMethod === 'fiducial'
        ? frozen.fiducialSizeMm
        : null
    : null;

  const [view, setView] = useState({ width: 1, height: 1 });
  const [step, setStep] = useState<Step>(knownMm !== null ? 'scale' : 'leaf');
  const [scaleTaps, setScaleTaps] = useState<Point[]>([]);
  const [leafTaps, setLeafTaps] = useState<Point[]>([]);
  const [pxPerMm, setPxPerMm] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const onLayout = useCallback((e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    setView({ width, height });
  }, []);

  // Every tap is converted to ORIGINAL image coordinates the moment it is made,
  // not at save time. Doing it here means the screen geometry that produced the
  // tap is still the geometry in scope; deferring it would leave stored
  // coordinates depending on whether the phone had since been rotated.
  const tap = useCallback(
    (sx: number, sy: number) => {
      if (step === 'saved' || !(image.width > 0)) return;
      const p = screenToImage({ x: sx, y: sy }, view, image);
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
    if (!measured || !params.captureUuid || !params.plantId || saving) return;
    setSaving(true);
    try {
      const now = new Date().toISOString();
      const annotationUuid = newUuid();

      // Scale first. If the app dies between these two writes, a capture with a
      // scale and no measurement is a recoverable state -- the frame can be
      // measured again -- whereas a measurement whose capture says px_per_mm is
      // null would carry millimetres that nothing else in the database supports.
      if (pxPerMm !== null && frozen) {
        await setCaptureScale(params.captureUuid, pxPerMm, frozen.scaleMethod, null);
      }

      await insertAnnotation({
        clientUuid: annotationUuid,
        captureClientUuid: params.captureUuid,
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
        plantId: params.plantId,
        measuredAt: now,
        lengthPx: measured.lengthPx,
        widthPx: measured.widthPx,
        areaPx: measured.areaPx,
        pxPerMm,
        method: 'tap_assisted',
        isGroundTruth: false,
      });

      setStep('saved');
    } finally {
      setSaving(false);
    }
  }, [measured, params.captureUuid, params.plantId, pxPerMm, frozen, leafTaps, saving]);

  const marks = step === 'scale' ? scaleTaps : leafTaps;

  return (
    <View style={s.screen}>
      <Pressable
        style={s.canvas}
        onLayout={onLayout}
        onPress={(e) => tap(e.nativeEvent.locationX, e.nativeEvent.locationY)}
      >
        {params.uri ? (
          <Image source={{ uri: params.uri }} style={StyleSheet.absoluteFill} resizeMode="cover" />
        ) : null}
        {marks.map((p, i) => {
          const sp = imageToScreen(p, view, image);
          return (
            <View
              key={i}
              pointerEvents="none"
              style={[s.mark, { left: sp.x - MARK / 2, top: sp.y - MARK / 2 }]}
            >
              <Text style={s.markText}>{i + 1}</Text>
            </View>
          );
        })}
      </Pressable>

      <ScrollView style={s.panel} contentContainerStyle={s.panelInner}>
        {banner && (
          <Text style={[s.banner, banner.warn && s.bannerWarn]}>{banner.text}</Text>
        )}

        {step === 'scale' && (
          <>
            <Text style={s.title}>Tap straight across the pot rim</Text>
            <Text style={s.body}>
              Two taps on opposite edges, through the middle of the pot — not from the centre to the
              edge. This is what converts pixels to millimetres, and it is the one number that
              affects every measurement on this photo.
            </Text>
            <Text style={s.known}>Known size: {knownMm} mm</Text>
            <Row>
              <Ghost label="Clear" onPress={() => setScaleTaps([])} />
              <Primary
                label={`Use this scale (${scaleTaps.length}/2)`}
                disabled={scaleTaps.length !== 2}
                onPress={confirmScale}
              />
            </Row>
            <Ghost
              label="Skip — measure in pixels only"
              onPress={() => {
                setPxPerMm(null);
                setStep('leaf');
              }}
            />
          </>
        )}

        {step === 'leaf' && (
          <>
            <Text style={s.title}>Tap the heart leaf</Text>
            <Text style={s.body}>
              Two taps — base then tip — give a length. Tracing the outline instead, with at least{' '}
              {MIN_OUTLINE_POINTS} taps, also produces a training label for the model.
            </Text>
            <Text style={s.readout}>{readout(measured, pxPerMm, leafTaps.length)}</Text>
            <Row>
              <Ghost label="Undo" onPress={() => setLeafTaps((p) => p.slice(0, -1))} />
              <Ghost label="Clear" onPress={() => setLeafTaps([])} />
            </Row>
            <Primary
              label={saving ? 'Saving…' : 'Save measurement'}
              disabled={!measured || saving}
              onPress={save}
            />
          </>
        )}

        {step === 'saved' && (
          <>
            <Text style={s.title}>Saved</Text>
            <Text style={s.body}>
              {measured?.lengthMm !== null && measured?.lengthMm !== undefined
                ? `${measured.lengthMm.toFixed(1)} mm. `
                : `${measured?.lengthPx.toFixed(0)} px, unscaled. `}
              It will upload when this phone has signal.
            </Text>
            <Primary label="Next plant" onPress={() => router.replace('/plants')} />
            <Ghost label="Home" onPress={() => router.replace('/')} />
          </>
        )}

        {problem && <Text style={s.problem}>{problem}</Text>}
      </ScrollView>
    </View>
  );
}

/** What the grower sees change as they tap. */
function readout(
  measured: ReturnType<typeof measureFromTaps>,
  pxPerMm: number | null,
  taps: number,
): string {
  if (taps === 0) return 'No taps yet.';
  if (taps === 1) return '1 tap — tap the other end of the leaf.';
  if (!measured) return 'Those taps are too close together to be a measurement.';
  const label = measured.isOutline
    ? `Outline, ${taps} points`
    : 'Length, base to tip';
  if (measured.lengthMm === null) {
    return `${label}: ${measured.lengthPx.toFixed(0)} px (no scale — millimetres unavailable)`;
  }
  return `${label}: ${measured.lengthMm.toFixed(1)} mm`;
}

function parseFrozen(raw: string | undefined): FrozenScale | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as FrozenScale;
  } catch {
    // A malformed param means no scale, not a crash and not a guess. The
    // measurement still gets taken; it is simply recorded in pixels.
    return null;
  }
}

function parseBanner(raw: string | undefined): { text: string; warn: boolean } | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function Row({ children }: { children: React.ReactNode }) {
  return <View style={s.row}>{children}</View>;
}

function Primary(props: { label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      style={[s.primary, props.disabled && s.primaryOff]}
      onPress={props.onPress}
      disabled={props.disabled}
    >
      <Text style={s.primaryText}>{props.label}</Text>
    </Pressable>
  );
}

function Ghost(props: { label: string; onPress: () => void }) {
  return (
    <Pressable style={s.ghost} onPress={props.onPress} hitSlop={6}>
      <Text style={s.ghostText}>{props.label}</Text>
    </Pressable>
  );
}

const MARK = 26;

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000' },
  canvas: { flex: 1, backgroundColor: '#111' },

  mark: {
    position: 'absolute',
    width: MARK,
    height: MARK,
    borderRadius: MARK / 2,
    borderWidth: 2,
    borderColor: '#fff',
    backgroundColor: 'rgba(31,107,58,0.75)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  markText: { color: '#fff', fontSize: 12, fontWeight: '700' },

  panel: { maxHeight: '46%', backgroundColor: '#f6f7f5' },
  panelInner: { padding: 16, paddingBottom: 28 },

  banner: { fontSize: 12.5, color: '#6b786a', marginBottom: 10 },
  bannerWarn: { color: '#9a6a1d' },

  title: { fontSize: 17, fontWeight: '700', color: '#22331f', marginBottom: 6 },
  body: { fontSize: 13.5, lineHeight: 20, color: '#5c6b5c' },
  known: { fontSize: 13, color: '#1f6b3a', fontWeight: '600', marginTop: 8 },
  readout: { fontSize: 15, fontWeight: '600', color: '#22331f', marginTop: 10 },
  problem: { fontSize: 13, lineHeight: 19, color: '#8a3a2c', marginTop: 12 },

  row: { flexDirection: 'row', alignItems: 'center', gap: 16, marginTop: 12 },

  primary: {
    marginTop: 12,
    backgroundColor: '#1f6b3a',
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center',
    flexGrow: 1,
  },
  primaryOff: { backgroundColor: '#a9bdae' },
  primaryText: { color: '#fff', fontSize: 16, fontWeight: '600' },

  ghost: { paddingVertical: 10, paddingHorizontal: 4 },
  ghostText: { color: '#1f6b3a', fontSize: 14, fontWeight: '600' },
});
