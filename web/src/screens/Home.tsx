/**
 * Home.
 *
 * Deliberately a status page rather than a menu. The two things that silently
 * ruin a round of measurements are an unsynced queue and a scale that cannot be
 * resolved, and neither announces itself — the app keeps working, the photos
 * keep saving, and the damage is only visible weeks later in a growth curve. So
 * both are stated here, before the grower walks to the bench, rather than being
 * something to go looking for.
 *
 * The web port adds one line the native app did not need: whether the browser
 * has granted persistent storage. On iOS, site storage is cleared after roughly
 * seven days without a visit unless the app has been added to the home screen,
 * and a queue of unsynced captures is exactly the thing that would be cleared.
 * That is a data-loss mode with no equivalent on the native app, so it is
 * reported in the same place as the other two rather than in a settings screen
 * nobody opens.
 */

import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { pendingCounts, soleSiteSettings, plantsCacheAge } from '../db/database';
import { persisted, requestPersistence, usageBytes } from '../platform/blobStore';
import { isInstalled } from '../capture/device';
import type { SiteScaleSettings } from '../types';

export function HomeScreen() {
  const navigate = useNavigate();
  const [pending, setPending] = useState<Record<string, number> | null>(null);
  const [site, setSite] = useState<SiteScaleSettings | null>(null);
  const [ageMs, setAgeMs] = useState<number | null>(null);
  const [durable, setDurable] = useState<boolean | null>(null);
  const [usage, setUsage] = useState<{ used: number; quota: number } | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    const [p, s, a, d, u] = await Promise.all([
      pendingCounts(),
      soleSiteSettings(),
      plantsCacheAge(),
      persisted(),
      usageBytes(),
    ]);
    setPending(p);
    setSite(s);
    setAgeMs(a);
    setDurable(d);
    setUsage(u);
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const askPersistence = useCallback(async () => {
    // Called from a click, not on mount. Chrome grants this silently on a site
    // the user has engaged with, and asking before they have done anything is
    // the reliable way to be refused.
    setDurable(await requestPersistence());
  }, []);

  if (loading) {
    return (
      <div className="centre">
        <div className="spinner" />
      </div>
    );
  }

  const queued = pending ? Object.values(pending).reduce((a, b) => a + b, 0) : 0;
  const scaleReady = site ? scaleConfigured(site) : false;

  return (
    <div className="scroll">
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
        action={{ label: 'Scale settings', onClick: () => navigate('/settings') }}
      />

      {durable === false && (
        <Card
          tone="warn"
          title="Storage is not protected"
          body={
            queued > 0
              ? `The browser has not promised to keep this app's data, and ${queued} unsynced item${queued === 1 ? '' : 's'} live only on this phone. On iPhone, storage is cleared after about a week without opening the app unless it has been added to the home screen with Share → Add to Home Screen.`
              : "The browser has not promised to keep this app's data. Nothing is waiting to sync right now, so nothing is at risk this minute — but add the app to the home screen before a round of captures, or a week without opening it can clear the queue."
          }
          action={{ label: 'Ask the browser to keep it', onClick: askPersistence }}
        />
      )}

      {ageMs !== null && <p className="foot">Plant list synced {formatAge(ageMs)} ago.</p>}

      {usage && usage.quota > 0 && (
        <p className="foot">
          {formatBytes(usage.used)} stored on this device of about {formatBytes(usage.quota)}{' '}
          available.
        </p>
      )}

      <button className="btn-primary" style={{ marginTop: 12 }} onClick={() => navigate('/plants')}>
        Select a plant
      </button>

      <p className="note">
        A plant has to be chosen before the shutter. A measurement not tied to a plant cannot enter a
        growth series, so the app will not save a capture without one.
      </p>

      {!isInstalled() && (
        <p className="note">
          Running in the browser. Add to the home screen for a full-screen camera and storage the
          browser will not evict.
        </p>
      )}

      <button className="btn-ghost" style={{ display: 'block', margin: '16px auto 0' }} onClick={load}>
        Refresh
      </button>
    </div>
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
  action?: { label: string; onClick: () => void };
}) {
  return (
    <section className={props.tone === 'warn' ? 'card warn' : 'card'}>
      <h2>{props.title}</h2>
      <p>{props.body}</p>
      {props.action && (
        <button className="card-action" onClick={props.action.onClick}>
          {props.action.label} ›
        </button>
      )}
    </section>
  );
}

function formatAge(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  if (h < 1) return 'less than an hour';
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} kB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(0)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
