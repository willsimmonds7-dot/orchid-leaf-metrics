/**
 * Boot.
 *
 * Three things happen here and nowhere else, in this order, because each one is
 * a precondition for the screens rather than something a screen can arrange for
 * itself.
 *
 * 1. `setImageLoader(browserImageLoader)`. `loadForGate` throws when no loader
 *    is installed — deliberately, see imageSource.ts — so this must run before
 *    any capture. Doing it at module scope rather than in a React effect means
 *    it cannot be skipped by a route that mounts the capture screen directly,
 *    which is exactly what a bookmarked `/capture/:id` does.
 *
 * 2. `startServiceWorker()`. Once per page load, at module scope for the same
 *    reason: registration is a property of the document, not of the component
 *    tree, and a remount that registered a second time would fire the update
 *    callback against a worker already being replaced.
 *
 * 3. Rendering.
 *
 * An idle sign-out check used to run here, and later from inside the auth gate.
 * Both are gone as of 2026-07-29 — nothing expires a session any more, so there
 * is nothing for boot to check. If it is ever reinstated, note where it does NOT
 * belong: fired from this file it raced the gate's own session read, and on the
 * launch where the timeout should have signed someone out the gate could read
 * the still-valid token first and let them in, with the sign-out landing a
 * moment later as a jump to a sign-in screen from underneath whatever they had
 * already started tapping. It has to be awaited inside the gate, ahead of the
 * session read.
 *
 * StrictMode is NOT used. It double-invokes effects in development, and the
 * capture screen's effect opens the camera: the second invocation would request
 * a second `getUserMedia` while the first is still resolving, which on iOS
 * returns a stream whose tracks are already ended. The bug it would surface is
 * one this app does not have, and the bugs it would create are ones it would.
 */

import { createRoot } from 'react-dom/client';
import { setImageLoader } from './capture/imageSource';
import { browserImageLoader } from './platform/imageLoader';
import { startServiceWorker } from './platform/updates';
import { App } from './ui/App';
import './ui/theme.css';

setImageLoader(browserImageLoader);
startServiceWorker();

const host = document.getElementById('root');
if (!host) throw new Error('index.html has no #root element');

createRoot(host).render(<App />);
