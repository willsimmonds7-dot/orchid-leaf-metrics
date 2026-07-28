/**
 * Home.
 *
 * Deliberately a status page rather than a menu. The two things that silently
 * ruin a round of measurements are an unsynced queue and a scale that cannot be
 * resolved, and neither announces itself — the app keeps working, the photos
 * keep saving, and the damage is only visible weeks later in a growth curve. So
 * both are stated here, before the grower walks to the bench, rather than being
 * something to go looking for.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { pendingCounts, soleSiteSettings, plantsCacheAge } from '../db/database';
import type { SiteScaleSettings } from '../types';

export default function HomeScreen() {
  const router = useRouter();
  const [pending, setPending] = useState<Record<string, number> | null>(null);
  const [site, setSite] = useState<SiteScaleSettings | null>(null);
  const [ageMs, setAgeMs] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    const [p, s, a] = await Promise.all([pendingCounts(), soleSiteSettings(), plantsCacheAge()]);
    setPending(p);
    setSite(s);
    setAgeMs(a);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (loading) {
    return (
      <View style={s.centre}>
        <ActivityIndicator />
      </View>
    );
  }

  const queued = pending ? Object.values(pending).reduce((a, b) => a + b, 0) : 0;
  const scaleReady = site ? scaleConfigured(site) : false;

  return (
    <ScrollView
      style={s.screen}
      contentContainerStyle={s.content}
      refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}
    >
      <Card
        tone={queued > 0 ? 'warn' : 'ok'}
        title={queued > 0 ? `${queued} waiting to sync` : 'Everything synced'}
        body={
          queued > 0
            ? 'Measurements are safe on this device and will upload when there is signal. Nothing is lost by carrying on.'
            : 'No measurements are waiting on this device.'
        }
      />

      <Card
        tone={scaleReady ? 'ok' : 'warn'}
        title={scaleReady ? scaleSummary(site!) : 'Scale not configured'}
        body={
          scaleReady
            ? 'Captures will be recorded in millimetres.'
            : site
              ? 'Captures will be recorded in pixels only. They are still usable as training data, but they cannot produce a growth rate in millimetres.'
              : 'No site loaded on this device. Sync once while online.'
        }
        action={{ label: 'Scale settings', onPress: () => router.push('/settings') }}
      />

      {ageMs !== null && (
        <Text style={s.foot}>Plant list synced {formatAge(ageMs)} ago.</Text>
      )}

      <Pressable style={s.primary} onPress={() => router.push('/plants')}>
        <Text style={s.primaryText}>Select a plant</Text>
      </Pressable>

      <Text style={s.note}>
        A plant has to be chosen before the shutter. A measurement not tied to a plant cannot enter
        a growth series, so the app will not save a capture without one.
      </Text>
    </ScrollView>
  );
}

/** Whether the configured method can actually produce millimetres. */
function scaleConfigured(site: SiteScaleSettings): boolean {
  switch (site.scaleMethod) {
    case 'fiducial':
      return site.fiducialSizeMm !== null;
    // A site default is not required for pot_rim — the diameter may live on each
    // batch — so this is reported optimistically here and resolved per plant on
    // the picker, which is the only place it can be answered for certain.
    case 'pot_rim':
      return true;
    case 'none':
      return false;
    default:
      return true;
  }
}

function scaleSummary(site: SiteScaleSettings): string {
  switch (site.scaleMethod) {
    case 'fiducial':
      return `Fiducial tag, ${site.fiducialSizeMm} mm`;
    case 'pot_rim':
      return site.defaultPotDiameterMm
        ? `Pot rim, ${site.defaultPotDiameterMm} mm default`
        : 'Pot rim, per batch';
    case 'depth_sensor':
      return 'Depth sensor';
    case 'fixed_rig':
      return 'Fixed rig';
    case 'manual':
      return 'Manual scale';
    default:
      return 'Unscaled';
  }
}

function Card(props: {
  tone: 'ok' | 'warn';
  title: string;
  body: string;
  action?: { label: string; onPress: () => void };
}) {
  return (
    <View style={[s.card, props.tone === 'warn' && s.cardWarn]}>
      <Text style={[s.cardTitle, props.tone === 'warn' && s.cardTitleWarn]}>{props.title}</Text>
      <Text style={s.cardBody}>{props.body}</Text>
      {props.action && (
        <Pressable onPress={props.action.onPress} hitSlop={8}>
          <Text style={s.cardAction}>{props.action.label} ›</Text>
        </Pressable>
      )}
    </View>
  );
}

function formatAge(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  if (h < 1) return 'less than an hour';
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f6f7f5' },
  content: { padding: 16, paddingBottom: 48 },
  centre: { flex: 1, alignItems: 'center', justifyContent: 'center' },

  card: {
    backgroundColor: '#fff',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#e2e6e0',
    padding: 14,
    marginBottom: 12,
  },
  cardWarn: { borderColor: '#e7cf9a', backgroundColor: '#fdf9f0' },
  cardTitle: { fontSize: 16, fontWeight: '700', color: '#22331f', marginBottom: 5 },
  cardTitleWarn: { color: '#8a6416' },
  cardBody: { fontSize: 13.5, lineHeight: 20, color: '#5c6b5c' },
  cardAction: { fontSize: 14, fontWeight: '600', color: '#1f6b3a', marginTop: 10 },

  foot: { fontSize: 12.5, color: '#8b968a', marginTop: 4, marginBottom: 8 },

  primary: {
    marginTop: 12,
    backgroundColor: '#1f6b3a',
    borderRadius: 10,
    paddingVertical: 16,
    alignItems: 'center',
  },
  primaryText: { color: '#fff', fontSize: 17, fontWeight: '600' },

  note: { fontSize: 12.5, lineHeight: 18, color: '#8b968a', marginTop: 14, textAlign: 'center' },
});
