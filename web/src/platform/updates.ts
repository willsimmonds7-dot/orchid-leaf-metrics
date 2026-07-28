/**
 * Service worker registration, and the two facts a screen may want from it.
 *
 * ## Why registration lives here and not in a component
 *
 * `registerSW` must run exactly once per page load. Calling it from a React
 * effect makes that a property of the component tree — one remount, one
 * conditional render, one future `<StrictMode>` and it runs twice, registering
 * a second controller and firing the update callback against a worker that is
 * already being replaced. So it is called once from `main.tsx`, and components
 * read the result through `useSyncExternalStore`.
 *
 * ## Why `prompt` and not `autoUpdate`
 *
 * `autoUpdate` reloads the page as soon as a new build finishes downloading.
 * On this app that is a data-loss bug waiting to happen: a grower mid-capture
 * has a camera stream open and a frame that has been taken but not yet written,
 * and a reload underneath them discards it with no message. Nothing about the
 * new build is urgent enough to justify that. So the new worker waits, and the
 * grower is asked — off the capture screens, where there is nothing in flight.
 *
 * The cost of asking is that a phone whose owner never taps "Update" stays on
 * an old build indefinitely. That is survivable here because the sync RPCs are
 * versioned server-side and reject payloads they do not understand, so an old
 * build fails loudly rather than writing something wrong.
 *
 * ## `offlineReady`
 *
 * Reported rather than swallowed, because for this app it is the headline
 * feature rather than a technical detail: it is the moment the phone can be
 * carried down a bench with no signal. A grower who never sees it confirmed
 * will reasonably assume the app needs the network, and will not take it out.
 */

import { registerSW } from 'virtual:pwa-register';

export interface UpdateState {
  /** A new build is downloaded and waiting. Applying it reloads the page. */
  needRefresh: boolean;
  /** Everything needed to run with no network is now in the cache. */
  offlineReady: boolean;
}

let apply: ((reloadPage?: boolean) => Promise<void>) | null = null;
// Replaced wholesale on every change, never mutated, so `useSyncExternalStore`
// can compare by identity. Mutating it in place would leave React unable to
// tell that anything had happened.
let state: UpdateState = { needRefresh: false, offlineReady: false };
const listeners = new Set<() => void>();

function set(next: Partial<UpdateState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

/** Called once, from `main.tsx`. Safe to call when no service worker exists. */
export function startServiceWorker(): void {
  if (apply) return;
  apply = registerSW({
    immediate: true,
    onNeedRefresh: () => set({ needRefresh: true }),
    onOfflineReady: () => set({ offlineReady: true }),
    onRegisterError: (error) => {
      // Logged, not surfaced. A failed registration means no offline cache,
      // which is a degraded app rather than a broken one — the database and
      // every capture are in OPFS, not in the service worker cache, so the
      // grower can still work; they just cannot start the app without signal.
      console.warn('service worker did not register', error);
    },
  });
}

export function subscribeToUpdates(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function updateState(): UpdateState {
  return state;
}

/**
 * Activate the waiting worker and reload.
 *
 * The reload is not optional. Skipping it leaves the page running the old
 * bundle against the new worker's cache, which is the one combination neither
 * build was tested as.
 */
export async function applyUpdate(): Promise<void> {
  await apply?.(true);
}

/** Dismiss the banner. The worker keeps waiting; the next launch offers again. */
export function dismissUpdate(): void {
  set({ needRefresh: false });
}

export function dismissOfflineReady(): void {
  set({ offlineReady: false });
}
