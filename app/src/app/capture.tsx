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
 * The quality gate runs AFTER the shutter, not live on the preview. That is a
 * platform constraint rather than a preference — expo-camera exposes no frame
 * stream, so live scoring would need a native frame processor. The consequence is
 * honest and worth stating: the grower takes the photo and is told a moment later
 * whether it was usable. The live tilt readout exists to soften exactly that,
 * since tilt is the one rejectable condition that CAN be known before the
 * shutter, and it is the one a grower is least able to feel.
 *
 * A rejected frame is not saved. See capturePipeline.ts for why that is the only
 * thing in this project deliberately thrown away.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { DeviceMotion } from 'expo-sensors';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { getPlant, insertCapture, resolveScaleForPlant } from '../db/database';
import { assess, ISSUE_MESSAGES, THRESHOLDS } from '../quality/qualityGate';
import { buildCapture, REFUSAL_MESSAGES, scaleBanner } from '../capture/capturePipeline';
import { loadForGate } from '../capture/imageSource';
import { ensureOpenSession } from '../capture/session';
import { deviceInfo } from '../capture/device';
import { pitchRollFromGravity, tiltFromGravity } from '../capture/tilt';
import { newUuid } from '../ids';
import type { Plant, QualityIssue, ResolvedScale, Uuid } from '../types';

/** Motion samples per second. Enough to feel live, cheap enough to leave on. */
const MOTION_INTERVAL_MS = 200;

type Phase =
  | { kind: 'loading' }
  | { kind: 'blocked'; message: string }
  | { kind: 'ready' }
  | { kind: 'working'; step: string }
  | { kind: 'rejected'; message: string; issues: QualityIssue[] };

export default function CaptureScreen() {
  const router = useRouter();
  const { plantId } = useLocalSearchParams<{ plantId?: string }>();

  const camera = useRef<CameraView | null>(null);
  const [permission, requestPermission] = useCameraPermissions();

  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [plant, setPlant] = useState<Plant | null>(null);
  const [scale, setScale] = useState<ResolvedScale | null>(null);
  const [sessionId, setSessionId] = useState<Uuid | null>(null);
  const [tiltDeg, setTiltDeg] = useState<number | null>(null);

  // Held in a ref as well as state: the shutter handler needs the value at the
  // instant of the press, and reading it from state would give whatever was
  // current when the handler was last rendered -- up to a fifth of a second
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

  useEffect(() => {
    let sub: { remove: () => void } | null = null;
    (async () => {
      // A device with no motion sensors is not an error. tiltDeg stays null, the
      // gate skips the tilt checks rather than assuming zero, and the capture is
      // recorded honestly as having an unknown tilt.
      if (!(await DeviceMotion.isAvailableAsync())) return;
      DeviceMotion.setUpdateInterval(MOTION_INTERVAL_MS);
      sub = DeviceMotion.addListener((d) => {
        const g = d.accelerationIncludingGravity;
        const tilt = tiltFromGravity(g);
        const pr = pitchRollFromGravity(g);
        motion.current = {
          tilt,
          pitch: pr ? pr.pitchDeg : null,
          roll: pr ? pr.rollDeg : null,
        };
        setTiltDeg(tilt);
      });
    })();
    return () => sub?.remove();
  }, []);

  // ----------------------------------------------------------------- shutter

  const shoot = useCallback(async () => {
    if (!camera.current || !plant || !sessionId) return;
    const at = motion.current;
    setPhase({ kind: 'working', step: 'Saving photo' });

    try {
      const photo = await camera.current.takePictureAsync({
        quality: 0.9,
        // The image is measured, not just looked at. Letting the platform apply
        // its own sharpening and noise reduction would change the very thing the
        // blur score reads, and differently on every handset.
        skipProcessing: true,
        exif: false,
      });
      if (!photo?.uri) throw new Error('camera returned no image');

      setPhase({ kind: 'working', step: 'Checking the photo' });
      const pixels = await loadForGate(photo.uri);
      const quality = assess(pixels, at.tilt);

      const outcome = buildCapture({
        clientUuid: newUuid(),
        sessionId,
        plantId: plant.id,
        capturedAt: new Date().toISOString(),
        localUri: photo.uri,
        imageWidth: photo.width,
        imageHeight: photo.height,
        quality,
        scale,
        pitchDeg: at.pitch,
        rollDeg: at.roll,
      });

      if (!outcome.ok) {
        setPhase({
          kind: 'rejected',
          message: REFUSAL_MESSAGES[outcome.reason],
          issues: outcome.issues,
        });
        return;
      }

      // Written before navigating, not after. The photo already exists on disk;
      // if the row is not committed first then a crash between here and the
      // measure screen leaves an orphaned file that nothing will ever upload.
      await insertCapture(outcome.capture);

      router.replace({
        pathname: '/measure',
        params: {
          captureUuid: outcome.capture.clientUuid,
          plantId: plant.id,
          uri: outcome.capture.localUri,
          width: String(outcome.capture.imageWidth),
          height: String(outcome.capture.imageHeight),
          // The frozen scale travels with the capture rather than being looked
          // up again on the next screen. A second lookup would read whatever the
          // settings say by then, which is the exact hole this design closes.
          frozen: JSON.stringify(outcome.frozen),
          banner: JSON.stringify(scaleBanner(outcome.frozen)),
        },
      });
    } catch (e: any) {
      setPhase({
        kind: 'rejected',
        message: `Could not save that photo: ${e?.message ?? 'unknown error'}`,
        issues: [],
      });
    }
  }, [plant, sessionId, scale, router]);

  // ----------------------------------------------------------------- render

  if (phase.kind === 'loading') {
    return (
      <View style={s.centre}>
        <ActivityIndicator />
      </View>
    );
  }

  if (phase.kind === 'blocked') {
    return (
      <View style={s.centre}>
        <Text style={s.blockedText}>{phase.message}</Text>
        <Pressable style={s.secondary} onPress={() => router.replace('/plants')}>
          <Text style={s.secondaryText}>Choose a plant</Text>
        </Pressable>
      </View>
    );
  }

  if (!permission) {
    return (
      <View style={s.centre}>
        <ActivityIndicator />
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View style={s.centre}>
        <Text style={s.blockedText}>
          The camera is needed to take measurements. Nothing is uploaded until the phone has
          signal, and photos stay on this device until then.
        </Text>
        <Pressable style={s.secondary} onPress={requestPermission}>
          <Text style={s.secondaryText}>Allow camera</Text>
        </Pressable>
      </View>
    );
  }

  const tilt = tiltDeg;
  const tiltBad = tilt !== null && tilt > THRESHOLDS.tiltRejectDeg;
  const tiltWarn = tilt !== null && tilt > THRESHOLDS.tiltWarnDeg && !tiltBad;
  const busy = phase.kind === 'working';

  return (
    <View style={s.screen}>
      <CameraView ref={camera} style={s.preview} facing="back" />

      <View style={s.top} pointerEvents="none">
        <Text style={s.code}>{plant?.code ?? ''}</Text>
        <Text style={s.scaleLine}>{scaleLine(scale)}</Text>
      </View>

      <View style={s.reticleWrap} pointerEvents="none">
        <View style={[s.reticle, tiltBad && s.reticleBad, tiltWarn && s.reticleWarn]} />
        <Text style={s.reticleHint}>Crown under the circle</Text>
      </View>

      <View style={s.bottom}>
        <Text style={[s.tilt, tiltBad && s.tiltBad, tiltWarn && s.tiltWarn]}>
          {tilt === null
            ? 'Tilt unavailable on this device'
            : tiltBad
              ? `${tilt.toFixed(0)}° off flat — too tilted to measure`
              : tiltWarn
                ? `${tilt.toFixed(0)}° off flat — flatten the phone`
                : `${tilt.toFixed(0)}° off flat`}
        </Text>

        {phase.kind === 'rejected' && (
          <View style={s.reject}>
            <Text style={s.rejectTitle}>{phase.message}</Text>
            {phase.issues.map((i) => (
              <Text key={i} style={s.rejectLine}>
                • {ISSUE_MESSAGES[i]}
              </Text>
            ))}
            <Text style={s.rejectFoot}>Nothing was saved. Take it again.</Text>
          </View>
        )}

        <Pressable
          style={[s.shutter, busy && s.shutterBusy]}
          onPress={shoot}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel="Take measurement photo"
        >
          {busy ? <ActivityIndicator color="#22331f" /> : <View style={s.shutterInner} />}
        </Pressable>

        <Text style={s.step}>{busy ? phase.step : 'Tap to capture'}</Text>
      </View>
    </View>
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

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000' },
  preview: { ...StyleSheet.absoluteFillObject },

  centre: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
    backgroundColor: '#f6f7f5',
  },
  blockedText: { fontSize: 15, lineHeight: 22, color: '#5c6b5c', textAlign: 'center' },
  secondary: {
    marginTop: 20,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#1f6b3a',
    paddingVertical: 12,
    paddingHorizontal: 20,
  },
  secondaryText: { color: '#1f6b3a', fontSize: 15, fontWeight: '600' },

  top: {
    position: 'absolute',
    top: Platform.OS === 'ios' ? 8 : 12,
    left: 0,
    right: 0,
    alignItems: 'center',
    paddingHorizontal: 16,
  },
  code: {
    color: '#fff',
    fontSize: 20,
    fontWeight: '700',
    textShadowColor: 'rgba(0,0,0,0.7)',
    textShadowRadius: 4,
  },
  scaleLine: {
    color: '#e8efe6',
    fontSize: 13,
    marginTop: 2,
    textShadowColor: 'rgba(0,0,0,0.7)',
    textShadowRadius: 4,
  },

  reticleWrap: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  reticle: {
    width: 150,
    height: 150,
    borderRadius: 75,
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.85)',
  },
  reticleWarn: { borderColor: '#e7b64a' },
  reticleBad: { borderColor: '#e06a5a' },
  reticleHint: {
    marginTop: 10,
    color: 'rgba(255,255,255,0.85)',
    fontSize: 12.5,
    textShadowColor: 'rgba(0,0,0,0.7)',
    textShadowRadius: 4,
  },

  bottom: {
    paddingHorizontal: 16,
    paddingBottom: 28,
    paddingTop: 10,
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  tilt: { color: '#dfe7dd', fontSize: 13, marginBottom: 10 },
  tiltWarn: { color: '#f0c669' },
  tiltBad: { color: '#f09384' },

  reject: {
    alignSelf: 'stretch',
    backgroundColor: 'rgba(255,255,255,0.94)',
    borderRadius: 10,
    padding: 12,
    marginBottom: 12,
  },
  rejectTitle: { fontSize: 14, fontWeight: '700', color: '#8a3a2c', marginBottom: 6 },
  rejectLine: { fontSize: 13.5, lineHeight: 20, color: '#5c6b5c' },
  rejectFoot: { fontSize: 12.5, color: '#8b968a', marginTop: 8 },

  shutter: {
    width: 76,
    height: 76,
    borderRadius: 38,
    backgroundColor: 'rgba(255,255,255,0.9)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  shutterBusy: { backgroundColor: 'rgba(255,255,255,0.55)' },
  shutterInner: { width: 62, height: 62, borderRadius: 31, backgroundColor: '#fff' },

  step: { color: '#dfe7dd', fontSize: 12.5, marginTop: 10 },
});
