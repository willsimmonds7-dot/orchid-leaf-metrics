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
 * With one exception, added 2026-07-29: if the cache is EMPTY it asks for one.
 * That is not a softening of the rule above — an empty picker is not a degraded
 * offline experience, it is a dead end, and the grower it strands has no way to
 * know the remedy is a button on a different screen. `ensureReferenceData`
 * refuses to run over a populated cache, so the network is still never on the
 * path to a normal round of captures.
 *
 * Each row shows the scale that plant would actually be measured with, resolved
 * through the same batch-over-site precedence the server view uses. That is here
 * rather than buried in a settings screen because "this plant will produce an
 * unscaled measurement" is only useful before the photograph is taken.
 *
 * The web port carries one extra responsibility, and it belongs here rather than
 * on the capture screen: asking for motion access. iOS grants DeviceMotion only
 * from a real user gesture, and by the time the capture screen has mounted there
 * is no gesture left to hang the request on. Selecting a plant is the gesture
 * that starts a round, so the prompt goes there — the same reasoning that put
 * `requestPermission` on a button rather than on app start, one screen earlier.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { findPlant, recentPlants, resolveScaleForPlant, plantsCacheAge } from '../db/database';
import { ensureReferenceData, type ReferenceDataResult } from '../sync/syncEngine';
import { requestMotionPermission } from '../platform/motion';
import type { Plant, ResolvedScale } from '../types';

/** Above this the cached plant list is old enough to be worth mentioning. */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** Typing pause before the cache is re-queried. */
const SEARCH_DEBOUNCE_MS = 150;

export function PlantsScreen() {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [plants, setPlants] = useState<Plant[]>([]);
  const [scales, setScales] = useState<Record<string, ResolvedScale>>({});
  const [loading, setLoading] = useState(true);
  const [ageMs, setAgeMs] = useState<number | null>(null);
  // Bumped when a first-run fetch actually brought something down, to re-run
  // the query effect below. A fetch that pulled nothing must not bump it: the
  // list is already correct and re-querying would flash the spinner for no
  // reason.
  const [reloads, setReloads] = useState(0);
  const [fetching, setFetching] = useState(false);
  const [fetched, setFetched] = useState<ReferenceDataResult | null>(null);

  useEffect(() => {
    plantsCacheAge().then(setAgeMs);
  }, []);

  // First-run fetch. Runs once per mount; `ensureReferenceData` decides whether
  // there is anything to do, so this stays a cheap SQL count on every visit
  // after the first.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setFetching(true);
      const r = await ensureReferenceData();
      if (cancelled) return;
      setFetched(r);
      setFetching(false);
      if (r.kind === 'pulled' && r.plants > 0) {
        setReloads((n) => n + 1);
        plantsCacheAge().then((a) => {
          if (!cancelled) setAgeMs(a);
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounced, which the native FlatList did not need. Every keystroke here
  // costs a SQL query plus one `resolveScaleForPlant` per result, and those all
  // run in the single worker thread that the camera will shortly be sharing.
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    (async () => {
      // An empty query is not an empty result. Showing the current bench is what
      // a grower wants at the start of a round; making them type first would be
      // a keyboard between them and every measurement.
      const found = debounced.trim() ? await findPlant(debounced.trim()) : await recentPlants();
      if (cancelled) return;
      setPlants(found);
      setLoading(false);

      const resolved: Record<string, ResolvedScale> = {};
      for (const p of found) {
        const r = await resolveScaleForPlant(p.id);
        if (cancelled) return;
        if (r) resolved[p.id] = r;
      }
      if (!cancelled) setScales(resolved);
    })();
    return () => {
      cancelled = true;
    };
  }, [debounced, reloads]);

  const stale = ageMs !== null && ageMs > STALE_AFTER_MS;

  const select = useCallback(
    (p: Plant) => {
      // Called synchronously inside the click handler, before any await. iOS
      // rejects `requestPermission` the moment the call leaves the gesture's
      // task, and the rejection is indistinguishable from the grower saying no.
      const motion = requestMotionPermission();

      // Not awaited before navigating. The permission sheet is modal over the
      // page and resolves while the capture screen is mounting; blocking here
      // would leave a blank screen behind the sheet, and a grower who dismisses
      // it would be stranded on the picker. The capture screen reports what it
      // ends up with, and a null tilt is handled honestly by the gate either way.
      void motion.catch(() => {});

      // Routing by id rather than code, because codes are unique only within a
      // batch — two benches can hold the same code, and a capture attributed to
      // the wrong one of them is undetectable afterwards.
      navigate(`/capture/${encodeURIComponent(p.id)}`);
    },
    [navigate],
  );

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <div
        style={{
          flex: '0 0 auto',
          padding: 12,
          background: 'var(--card)',
          borderBottom: '1px solid var(--line)',
        }}
      >
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Label code, or scan later"
          aria-label="Search plants by label code"
          // `search` gives iOS a clear button and a Search key. `characters` is
          // not used for autoCapitalize because codes are matched
          // case-insensitively and forcing caps makes the field feel broken to
          // anyone whose labels are lowercase.
          type="search"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          style={{
            width: '100%',
            background: '#f2f4f1',
            border: 'none',
            borderRadius: 8,
            padding: '11px 12px',
            fontSize: 17,
            outline: 'none',
          }}
        />
      </div>

      {stale && (
        <div style={{ flex: '0 0 auto', background: '#fdf4e3', padding: '10px 16px' }}>
          <p style={{ margin: 0, fontSize: 12.5, lineHeight: '18px', color: '#6d5626' }}>
            Plant list last synced {formatAge(ageMs!)} ago. A plant added since then will not appear
            here.
          </p>
        </div>
      )}

      <div style={{ flex: '1 1 auto', minHeight: 0, overflowY: 'auto' }}>
        {loading || (fetching && plants.length === 0) ? (
          <div className="centre">
            <div className="spinner" />
          </div>
        ) : plants.length === 0 ? (
          <Empty query={debounced} fetched={fetched} />
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: '4px 0' }}>
            {plants.map((p) => (
              <Row key={p.id} plant={p} scale={scales[p.id]} onSelect={() => select(p)} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function Row({
  plant,
  scale,
  onSelect,
}: {
  plant: Plant;
  scale: ResolvedScale | undefined;
  onSelect: () => void;
}) {
  const note = useMemo(() => scaleNote(scale), [scale]);
  return (
    <li>
      <button
        onClick={onSelect}
        style={{
          display: 'flex',
          alignItems: 'center',
          width: '100%',
          textAlign: 'left',
          background: 'var(--card)',
          padding: '13px 16px',
          borderBottom: '1px solid var(--line-soft)',
        }}
      >
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: 'block', fontSize: 17, fontWeight: 600, color: 'var(--ink)' }}>
            {plant.code}
          </span>
          <span
            style={{
              display: 'block',
              fontSize: 12.5,
              marginTop: 3,
              color: note.warn ? 'var(--warn-ink-soft)' : 'var(--hint)',
            }}
          >
            {note.text}
          </span>
        </span>
        <span aria-hidden style={{ fontSize: 24, color: '#c3ccc1', marginLeft: 8 }}>
          ›
        </span>
      </button>
    </li>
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

/**
 * The empty state, which has four quite different causes and must not give the
 * same instruction for all of them.
 *
 * The old copy said "sync once while online" unconditionally. On a phone that
 * had just tried exactly that and been refused by the server, it was a loop; on
 * a phone whose organisation genuinely has no plants yet, it was a lie that sent
 * a grower back to a button that would keep succeeding and keep changing
 * nothing.
 */
function Empty({ query, fetched }: { query: string; fetched: ReferenceDataResult | null }) {
  if (query) {
    return (
      <div className="centre">
        <h2 style={{ fontSize: 17, fontWeight: 600, margin: '0 0 8px' }}>No match</h2>
        <p style={{ fontSize: 14, lineHeight: '20px', color: 'var(--muted)', margin: 0 }}>
          Codes are unique within a batch, so the same code can exist on another bench. Try the
          batch code as well.
        </p>
      </div>
    );
  }

  const { title, body } = emptyReason(fetched);
  return (
    <div className="centre">
      <h2 style={{ fontSize: 17, fontWeight: 600, margin: '0 0 8px' }}>{title}</h2>
      <p style={{ fontSize: 14, lineHeight: '20px', color: 'var(--muted)', margin: 0 }}>{body}</p>
      <Link
        to="/settings"
        style={{ marginTop: 20, fontSize: 15, color: 'var(--green)', fontWeight: 600 }}
      >
        Scale settings
      </Link>
    </div>
  );
}

function emptyReason(r: ReferenceDataResult | null): { title: string; body: string } {
  switch (r?.kind) {
    case 'offline':
      return {
        title: 'No plants on this phone yet',
        body: 'The plant list has to be fetched once, and this phone has no connection right now. Everything else works offline — this is the one thing that does not, and only the first time.',
      };
    case 'signed-out':
      return {
        title: 'No plants on this phone yet',
        body: 'This phone is not signed in, so it cannot fetch the plant list. Sign in from Settings while there is signal.',
      };
    case 'failed':
      return {
        title: 'Could not fetch the plant list',
        body: `The server did not answer: ${r.message}. Nothing is wrong with this phone and nothing has been lost. Try again from Settings where the signal is better.`,
      };
    case 'pulled':
      // Fetched successfully and there were none. Sending this grower to press
      // sync would be sending them to press it forever.
      return {
        title: 'No plants in your organisation',
        body: 'This phone reached the server and it has no active plants to send. Benches and plants are set up by your administrator — ask them to add them, then open this screen again.',
      };
    default:
      return {
        title: 'No plants cached',
        body: 'Sync once while online to load the plant list. After that it works with no signal.',
      };
  }
}

function formatAge(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} days`;
}
