/**
 * Plant picker.
 *
 * The protocol requires a plant to be selected BEFORE the shutter, because a
 * measurement not tied to a plant identity cannot enter a growth series and is
 * worth nothing except as a training image. So this screen is on the path to
 * every capture, and its job is to make the right plant easy to pick and the
 * wrong plant hard to pick by accident.
 *
 * It reads only the local cache. A greenhouse regularly has no usable signal and
 * a grower must be able to work a full bench offline; a picker that needed the
 * network would stop the whole protocol at the first aisle.
 *
 * Each row shows the scale that plant would actually be measured with, resolved
 * through the same batch-over-site precedence the server view uses. That is here
 * rather than buried in a settings screen because "this plant will produce an
 * unscaled measurement" is only useful before the photograph is taken.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Link, useRouter } from 'expo-router';
import { findPlant, recentPlants, resolveScaleForPlant, plantsCacheAge } from '../db/database';
import type { Plant, ResolvedScale } from '../types';

/** Below this the cached plant list is old enough to be worth mentioning. */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export default function PlantsScreen() {
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [plants, setPlants] = useState<Plant[]>([]);
  const [scales, setScales] = useState<Record<string, ResolvedScale>>({});
  const [loading, setLoading] = useState(true);
  const [ageMs, setAgeMs] = useState<number | null>(null);

  useEffect(() => {
    plantsCacheAge().then(setAgeMs);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    (async () => {
      // An empty query is not an empty result. Showing the current bench is what
      // a grower wants at the start of a round; making them type first would be
      // a keyboard between them and every measurement.
      const found = query.trim() ? await findPlant(query.trim()) : await recentPlants();
      if (cancelled) return;
      setPlants(found);
      setLoading(false);

      const resolved: Record<string, ResolvedScale> = {};
      for (const p of found) {
        const r = await resolveScaleForPlant(p.id);
        if (r) resolved[p.id] = r;
      }
      if (!cancelled) setScales(resolved);
    })();
    return () => {
      cancelled = true;
    };
  }, [query]);

  const stale = ageMs !== null && ageMs > STALE_AFTER_MS;

  const select = useCallback(
    (p: Plant) => {
      // Routing by id rather than code, because codes are unique only within a
      // batch — two benches can hold the same code, and a capture attributed to
      // the wrong one of them is undetectable afterwards.
      router.push({ pathname: '/capture', params: { plantId: p.id } });
    },
    [router],
  );

  return (
    <View style={s.screen}>
      <View style={s.searchWrap}>
        <TextInput
          style={s.search}
          value={query}
          onChangeText={setQuery}
          placeholder="Label code, or scan later"
          placeholderTextColor="#9aa39a"
          autoCapitalize="characters"
          autoCorrect={false}
          clearButtonMode="while-editing"
        />
      </View>

      {stale && (
        <View style={s.stale}>
          <Text style={s.staleText}>
            Plant list last synced {formatAge(ageMs!)} ago. A plant added since then will not appear
            here.
          </Text>
        </View>
      )}

      {loading ? (
        <View style={s.centre}>
          <ActivityIndicator />
        </View>
      ) : (
        <FlatList
          data={plants}
          keyExtractor={(p) => p.id}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={plants.length ? s.list : s.listEmpty}
          ListEmptyComponent={<Empty query={query} />}
          renderItem={({ item }) => (
            <Row plant={item} scale={scales[item.id]} onPress={() => select(item)} />
          )}
        />
      )}
    </View>
  );
}

function Row({
  plant,
  scale,
  onPress,
}: {
  plant: Plant;
  scale: ResolvedScale | undefined;
  onPress: () => void;
}) {
  const note = useMemo(() => scaleNote(scale), [scale]);
  return (
    <Pressable style={s.row} onPress={onPress} accessibilityRole="button">
      <View style={s.rowMain}>
        <Text style={s.code}>{plant.code}</Text>
        <Text style={[s.scale, note.warn && s.scaleWarn]}>{note.text}</Text>
      </View>
      <Text style={s.chevron}>›</Text>
    </Pressable>
  );
}

/**
 * What the grower needs to know before pressing the shutter, in one line.
 *
 * An unresolvable scale is shown as a warning rather than hidden, and the
 * capture is still allowed: an unscaled frame is a perfectly good training
 * image, and blocking it would lose data over a settings problem. What must not
 * happen is a millimetre figure appearing anyway.
 */
function scaleNote(scale: ResolvedScale | undefined): { text: string; warn: boolean } {
  if (!scale) return { text: 'Scale unknown — sync to load this plant’s batch', warn: true };
  if (scale.resolvable && scale.potDiameterMm !== null) {
    return {
      text: `${scale.potDiameterMm} mm pot (${scale.potDiameterSource})`,
      warn: false,
    };
  }
  if (scale.resolvable) return { text: 'Scaled at capture', warn: false };

  switch (scale.reason) {
    case 'no_pot_diameter':
      return { text: 'No pot diameter set — will measure in pixels', warn: true };
    case 'no_fiducial_size':
      return { text: 'No tag size set — will measure in pixels', warn: true };
    case 'no_site_settings':
      return { text: 'Settings not synced — will measure in pixels', warn: true };
    case 'scale_method_none':
      return { text: 'Unscaled by choice — pixels only', warn: false };
    default:
      return { text: 'Will measure in pixels', warn: true };
  }
}

function Empty({ query }: { query: string }) {
  return (
    <View style={s.centre}>
      <Text style={s.emptyTitle}>{query ? 'No match' : 'No plants cached'}</Text>
      <Text style={s.emptyBody}>
        {query
          ? 'Codes are unique within a batch, so the same code can exist on another bench. Try the batch code as well.'
          : 'Sync once while online to load the plant list. After that it works with no signal.'}
      </Text>
      <Link href="/settings" style={s.link}>
        Scale settings
      </Link>
    </View>
  );
}

function formatAge(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f6f7f5' },
  searchWrap: { padding: 12, backgroundColor: '#fff', borderBottomWidth: 1, borderBottomColor: '#e2e6e0' },
  search: {
    backgroundColor: '#f2f4f1',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 17,
    color: '#22331f',
  },

  stale: { backgroundColor: '#fdf4e3', paddingHorizontal: 16, paddingVertical: 10 },
  staleText: { fontSize: 12.5, lineHeight: 18, color: '#6d5626' },

  list: { paddingVertical: 4 },
  listEmpty: { flexGrow: 1 },

  row: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#fff',
    paddingHorizontal: 16,
    paddingVertical: 13,
    borderBottomWidth: 1,
    borderBottomColor: '#eef0ec',
  },
  rowMain: { flex: 1 },
  code: { fontSize: 17, fontWeight: '600', color: '#22331f' },
  scale: { fontSize: 12.5, color: '#6b786a', marginTop: 3 },
  scaleWarn: { color: '#9a6a1d' },
  chevron: { fontSize: 24, color: '#c3ccc1', marginLeft: 8 },

  centre: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  emptyTitle: { fontSize: 17, fontWeight: '600', color: '#22331f', marginBottom: 8 },
  emptyBody: { fontSize: 14, lineHeight: 20, color: '#5c6b5c', textAlign: 'center' },
  link: { marginTop: 20, fontSize: 15, color: '#1f6b3a', fontWeight: '600' },
});
