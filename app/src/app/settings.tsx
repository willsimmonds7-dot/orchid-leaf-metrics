/**
 * Scale settings.
 *
 * Three fields, and the reason there are only three is that every setting here
 * silently rescales future measurements. Quality-gate thresholds are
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
 */

import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { soleSiteSettings } from '../db/database';
import { updateSiteScaleSettings } from '../sync/syncEngine';
import { parseMm } from '../measure/scale';
import type { ScaleMethod, SiteScaleSettings } from '../types';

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
    hint: 'Pro iPhones only. The depth field locks onto the upper canopy while the heart leaf sits 2–4 cm below it: a 6.7–13.3% error at a 30 cm working distance, biased the same way every time.',
  },
  {
    value: 'none',
    label: 'None',
    hint: 'Measurements stay in pixels. Still valid training data; no growth rates in millimetres.',
  },
];

export default function SettingsScreen() {
  const [site, setSite] = useState<SiteScaleSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [method, setMethod] = useState<ScaleMethod>('none');
  const [diameter, setDiameter] = useState('');
  const [fiducial, setFiducial] = useState('');

  useEffect(() => {
    (async () => {
      const s = await soleSiteSettings();
      if (s) {
        setSite(s);
        setMethod(s.scaleMethod);
        setDiameter(s.defaultPotDiameterMm?.toString() ?? '');
        setFiducial(s.fiducialSizeMm?.toString() ?? '');
      }
      setLoading(false);
    })();
  }, []);

  const save = useCallback(async () => {
    if (!site) return;

    const d = parseMm(diameter);
    const f = parseMm(fiducial);

    // `undefined` is unparseable text, which is refused. `null` is an empty
    // field, which is a legitimate value meaning "unset" and is saved.
    if (d === undefined) {
      Alert.alert('Pot diameter', 'Enter a number in millimetres, or leave it empty to unset it.');
      return;
    }
    if (f === undefined) {
      Alert.alert('Tag size', 'Enter a number in millimetres, or leave it empty to unset it.');
      return;
    }
    // Mirrors the server constraint `sites_fiducial_needs_size`. Checked here
    // too so the grower gets a sentence rather than a Postgres error string.
    if (method === 'fiducial' && f === null) {
      Alert.alert(
        'Tag size required',
        'A site set to fiducial needs the printed tag size, or every capture will come back unscaled.',
      );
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
      Alert.alert('Saved', 'These settings apply to captures taken from now on.');
    } catch (e: any) {
      // Settings are written online only — see updateSiteScaleSettings for why
      // queueing them would be worse than refusing.
      Alert.alert(
        'Not saved',
        `${e?.message ?? e}\n\nSettings need a connection, so they cannot be changed part-way through a bench. Nothing was changed.`,
      );
    } finally {
      setSaving(false);
    }
  }, [site, diameter, fiducial, method]);

  if (loading) {
    return (
      <View style={s.centre}>
        <ActivityIndicator />
      </View>
    );
  }

  if (!site) {
    return (
      <View style={s.centre}>
        <Text style={s.emptyTitle}>No site loaded</Text>
        <Text style={s.emptyBody}>
          Sync once while online to load your site. If your organisation has more than one site,
          scale settings are per site and the site has to be chosen before it can be edited —
          picking one automatically would scale captures by another greenhouse&apos;s pot size.
        </Text>
      </View>
    );
  }

  const dirty =
    method !== site.scaleMethod ||
    diameter !== (site.defaultPotDiameterMm?.toString() ?? '') ||
    fiducial !== (site.fiducialSizeMm?.toString() ?? '');

  return (
    <ScrollView style={s.screen} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      <Text style={s.site}>{site.name ?? 'Site'}</Text>

      <View style={s.notice}>
        <Text style={s.noticeText}>
          These values scale future captures only. Measurements already taken keep the scale they
          were recorded with, so correcting a number here does not change any existing growth
          series.
        </Text>
      </View>

      <Text style={s.section}>Scale method</Text>
      {METHODS.map((m) => {
        const on = method === m.value;
        return (
          <Pressable
            key={m.value}
            onPress={() => setMethod(m.value)}
            style={[s.option, on && s.optionOn]}
            accessibilityRole="radio"
            accessibilityState={{ selected: on }}
          >
            <View style={s.optionHead}>
              <View style={[s.radio, on && s.radioOn]} />
              <Text style={[s.optionLabel, on && s.optionLabelOn]}>{m.label}</Text>
            </View>
            <Text style={s.optionHint}>{m.hint}</Text>
          </Pressable>
        );
      })}

      <Text style={s.section}>Default pot diameter</Text>
      <Field
        value={diameter}
        onChangeText={setDiameter}
        placeholder="unset"
        help={
          'Outer rim diameter, millimetres. Used only when a batch has no diameter of its own — a batch potted at a different size overrides this. Leave empty if pots vary and every batch carries its own.'
        }
      />

      <Text style={s.section}>Fiducial tag size</Text>
      <Field
        value={fiducial}
        onChangeText={setFiducial}
        placeholder="unset"
        help={
          'Printed side length, millimetres. Measure the printed tag with a caliper rather than trusting the PDF: a few percent of printer scaling goes straight into every measurement as a constant bias.'
        }
      />

      <Pressable
        onPress={save}
        disabled={!dirty || saving}
        style={[s.save, (!dirty || saving) && s.saveOff]}
      >
        <Text style={s.saveText}>{saving ? 'Saving…' : 'Save'}</Text>
      </Pressable>
    </ScrollView>
  );
}

function Field(props: {
  value: string;
  onChangeText: (t: string) => void;
  placeholder: string;
  help: string;
}) {
  return (
    <View>
      <View style={s.inputRow}>
        <TextInput
          style={s.input}
          value={props.value}
          onChangeText={props.onChangeText}
          placeholder={props.placeholder}
          placeholderTextColor="#9aa39a"
          // `decimal-pad` rather than `numeric`: it offers the separator the
          // locale actually uses, and parseMm accepts either.
          keyboardType="decimal-pad"
          inputMode="decimal"
        />
        <Text style={s.unit}>mm</Text>
      </View>
      <Text style={s.help}>{props.help}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f6f7f5' },
  content: { padding: 16, paddingBottom: 48 },
  centre: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  emptyTitle: { fontSize: 17, fontWeight: '600', marginBottom: 8, color: '#22331f' },
  emptyBody: { fontSize: 14, lineHeight: 20, color: '#5c6b5c', textAlign: 'center' },

  site: { fontSize: 22, fontWeight: '700', color: '#22331f', marginBottom: 12 },

  notice: {
    backgroundColor: '#eef4ee',
    borderLeftWidth: 3,
    borderLeftColor: '#1f6b3a',
    padding: 12,
    borderRadius: 6,
    marginBottom: 20,
  },
  noticeText: { fontSize: 13, lineHeight: 19, color: '#33452f' },

  section: {
    fontSize: 13,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    color: '#5c6b5c',
    marginTop: 20,
    marginBottom: 8,
  },

  option: {
    backgroundColor: '#fff',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#e2e6e0',
    padding: 12,
    marginBottom: 8,
  },
  optionOn: { borderColor: '#1f6b3a', backgroundColor: '#f4faf5' },
  optionHead: { flexDirection: 'row', alignItems: 'center', marginBottom: 4 },
  radio: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 2,
    borderColor: '#b6bfb4',
    marginRight: 10,
  },
  radioOn: { borderColor: '#1f6b3a', borderWidth: 6 },
  optionLabel: { fontSize: 16, fontWeight: '600', color: '#22331f' },
  optionLabelOn: { color: '#1f6b3a' },
  optionHint: { fontSize: 12.5, lineHeight: 18, color: '#6b786a', marginLeft: 28 },

  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#fff',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#e2e6e0',
    paddingHorizontal: 12,
  },
  input: { flex: 1, fontSize: 17, paddingVertical: 12, color: '#22331f' },
  unit: { fontSize: 15, color: '#8b968a', marginLeft: 8 },
  help: { fontSize: 12.5, lineHeight: 18, color: '#6b786a', marginTop: 6 },

  save: {
    marginTop: 28,
    backgroundColor: '#1f6b3a',
    borderRadius: 8,
    paddingVertical: 14,
    alignItems: 'center',
  },
  saveOff: { backgroundColor: '#b6c4b8' },
  saveText: { color: '#fff', fontSize: 16, fontWeight: '600' },
});
