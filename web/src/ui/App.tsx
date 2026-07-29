/**
 * Router and shell.
 *
 * `BrowserRouter`, not `HashRouter`. The service worker's navigation fallback
 * serves index.html for any path, so clean URLs work offline and a grower can
 * be sent a link to a specific plant. The host has to do the same for the first
 * load, before any service worker exists — that is `not_found_handling` in
 * `wrangler.jsonc`. Lose it and a hard refresh on `/plants` 404s in production
 * while working perfectly in dev, which is the classic version of this bug.
 *
 * The storage check runs once at the top rather than per screen. Every screen
 * reads SQLite, so a browser without OPFS is not a degraded app, it is no app,
 * and finding that out on the third screen after taking two photographs is
 * worse than being told on the first.
 *
 * Nothing here tracks activity, because nothing expires a session. There was a
 * `pointerdown` listener at the document root feeding a twelve-hour idle
 * timeout; both went on 2026-07-29. See supabaseClient.ts for the argument, and
 * for the one condition that would bring them back.
 *
 * ## The two gates, in this order
 *
 * Storage first, then auth. A browser with no OPFS cannot run this app at all,
 * and asking someone to type a password before telling them that would be a
 * cruelty — worse, it would spend the one network moment they had. Auth second,
 * and it wraps the router rather than each route: there is no screen here that
 * is useful signed out, so a per-route guard would be five copies of the same
 * redirect and one of them would eventually be forgotten.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { storageAvailable } from '../platform/sqlite';
import { getMeta } from '../db/database';
import { setDeviceLabel } from '../capture/device';
import { clearLegacyIdleMarker, isAdmitted, supabase } from '../sync/supabaseClient';
import { SignInScreen } from '../screens/SignIn';
import { HomeScreen } from '../screens/Home';
import { SettingsScreen } from '../screens/Settings';
import { PlantsScreen } from '../screens/Plants';
import { CaptureScreen } from '../screens/Capture';
import { MeasureScreen } from '../screens/Measure';
import { UpdateBanner } from './UpdateBanner';
import { isFullBleed } from './routes';

export function App() {
  return (
    <BrowserRouter>
      <Shell />
    </BrowserRouter>
  );
}

function Shell() {
  const [storage, setStorage] = useState<'checking' | 'ok' | 'missing'>('checking');
  const [auth, setAuth] = useState<'checking' | 'in' | 'out'>('checking');
  // One re-derivation function, shared by the auth-event subscription and the
  // sign-in screen's callback, so both answer the question the same way and
  // neither can assert a state the other would disagree with. It is idempotent:
  // every call reads localStorage at the moment it resolves, so two in flight
  // at once converge rather than racing.
  const settleRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      const ok = await storageAvailable();
      if (!live) return;
      if (ok) {
        // The device label lives in the local meta table and is held in a module
        // variable by device.ts, so it has to be restored on every load. It must
        // happen before a session is opened, because `ensureOpenSession` stamps
        // `deviceModel()` onto the session row once and never revisits it — a
        // label restored a moment too late would leave the first session of each
        // launch attributed to the derived fingerprint instead.
        setDeviceLabel(await getMeta('device_label'));
      }
      if (live) setStorage(ok ? 'ok' : 'missing');
    })();
    return () => {
      live = false;
    };
  }, []);

  // The gate is `isAdmitted()`, NOT `hasValidSession()`, and the difference is
  // the whole of the fix below.
  //
  // Nothing is awaited ahead of the first `settle()` any more. There used to be
  // an idle timeout enforced here, before the session was read, precisely so it
  // could not race the gate — it has been removed, so the gate now runs first
  // and alone. See supabaseClient.ts for why the timeout went.
  useEffect(() => {
    let live = true;
    const settle = async () => {
      const ok = await isAdmitted();
      if (live) setAuth(ok ? 'in' : 'out');
    };
    settleRef.current = settle;

    clearLegacyIdleMarker();
    void settle();

    // Every later transition comes from here rather than from polling. Supabase
    // signs out on its own when a refresh finally fails, and `signIn` refuses
    // and tears down its own session on a handover clash — both need to land on
    // the sign-in screen without anything having navigated.
    //
    // What this must NOT do is trust the event's own session. GoTrue emits
    // SIGNED_IN the moment the password is verified — before `signIn` has
    // fetched the profile, counted the queue or applied the handover rules, and
    // several hundred milliseconds before it can refuse. Setting 'in' from that
    // session unmounted the sign-in screen mid-refusal: the refusal was then
    // rendered into nothing, and the grower saw the app open normally under a
    // token the app had already decided to reject. Re-deriving from
    // `isAdmitted()` reads false in that window, because admission is only
    // written after every check has passed.
    const { data } = supabase.auth.onAuthStateChange(() => {
      void settle();
    });
    return () => {
      live = false;
      settleRef.current = null;
      data.subscription.unsubscribe();
    };
  }, []);

  // There was a visibilitychange listener here that enforced the idle timeout
  // on return to the foreground — necessary then, because a home-screen PWA may
  // go weeks without a cold start and the timeout would otherwise never have
  // been checked. With no timeout there is nothing for it to do, and it is not
  // replaced by a session refresh on foreground: `autoRefreshToken` already
  // handles that, and a refresh attempt on a phone with no signal is a failed
  // network call whose only effect would be noise.

  // Re-derives rather than asserting. `signIn` only returns success once the
  // admission marker has been written AND read back, so this will almost always
  // resolve to 'in' — but "almost always" is the wrong standard for the one
  // call that opens the app. Setting 'in' directly would let a sign-in that
  // could not record its admission open the app anyway, and every sync would
  // then refuse as signed-out while the grower filled the queue.
  const onSignedIn = useCallback(() => {
    void settleRef.current?.();
  }, []);

  if (storage === 'checking') {
    return (
      <div className="centre">
        <div className="spinner" />
      </div>
    );
  }

  if (storage === 'missing') {
    return (
      <div className="centre">
        <h2 style={{ fontSize: 17, margin: '0 0 8px', color: 'var(--ink)' }}>
          This browser cannot store measurements
        </h2>
        <p style={{ fontSize: 14, lineHeight: '20px', color: 'var(--muted)', margin: 0 }}>
          The app keeps every photograph and measurement on the phone until it has signal, which
          needs the browser&apos;s origin private file system. It is missing here — usually because
          the page is in a private window, or served over plain http rather than https. Open it in a
          normal window in Safari or Chrome.
        </p>
        <p className="note">
          Nothing has been lost. This check runs before anything is written, precisely so a round of
          captures cannot be taken into storage that will not keep them.
        </p>
      </div>
    );
  }

  if (auth === 'checking') {
    return (
      <div className="centre">
        <div className="spinner" />
      </div>
    );
  }

  // No router beneath this branch, on purpose. A signed-out grower on
  // `/capture/abc` should not keep that route alive behind a form — the capture
  // screen would remount and re-open the camera the instant they signed in,
  // against a plant they chose before whatever signed them out.
  if (auth === 'out') {
    return (
      <div className="app">
        <header className="appbar">
          <h1>Orchid Leaf Metrics</h1>
        </header>
        <main className="appmain">
          <SignInScreen onSignedIn={onSignedIn} />
        </main>
        {/* Here rather than above the storage gate: a phone that has been in a
            drawer long enough to need a new build is a phone sitting on this
            screen, so the offer has to reach it — but a browser that cannot
            store anything must not be told its captures will be kept. */}
        <UpdateBanner />
      </div>
    );
  }

  return (
    <div className="app">
      <AppBar />
      <main className="appmain">
        <Routes>
          <Route path="/" element={<HomeScreen />} />
          <Route path="/settings" element={<SettingsScreen />} />
          <Route path="/plants" element={<PlantsScreen />} />
          <Route path="/capture/:plantId" element={<CaptureScreen />} />
          <Route path="/measure/:captureUuid" element={<MeasureScreen />} />
          {/* An unknown path is a stale bookmark or a typo, not an error worth a
              screen. Home states the queue and the scale, which is what someone
              who arrived by accident needs to see anyway. */}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
      <UpdateBanner />
    </div>
  );
}

const TITLES: { match: RegExp; title: string }[] = [
  { match: /^\/settings$/, title: 'Scale settings' },
  { match: /^\/plants$/, title: 'Select a plant' },
  { match: /^\/$/, title: 'Orchid Leaf Metrics' },
];

function AppBar() {
  const { pathname } = useLocation();
  const navigate = useNavigate();

  if (isFullBleed(pathname)) return null;

  const title = TITLES.find((t) => t.match.test(pathname))?.title ?? 'Orchid Leaf Metrics';
  const atHome = pathname === '/';

  return (
    <header className="appbar">
      {!atHome && (
        // `navigate('/')` rather than `navigate(-1)`. Back from a screen reached
        // after a capture would re-enter the measure screen for a measurement
        // that is already saved, and the second save would insert a duplicate
        // annotation against the same frame.
        <button className="back" onClick={() => navigate('/')} aria-label="Home">
          ‹ Home
        </button>
      )}
      <h1>{title}</h1>
    </header>
  );
}
