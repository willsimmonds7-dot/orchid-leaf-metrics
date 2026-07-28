/**
 * The two service-worker messages, as a banner at the foot of the screen.
 *
 * Suppressed on the full-bleed screens. Capture holds an open camera stream and
 * measure holds tap coordinates that have not been saved yet; a banner there
 * would cover the frame at best, and at worst a stray tap on "Update" would
 * reload the page and discard both. The waiting worker does not expire, so the
 * offer simply arrives when the grower comes back to a screen where nothing is
 * in flight.
 *
 * Rendered inside the auth gate's two live branches — signed in, and sitting on
 * the sign-in screen, which is exactly where a phone that has been in a drawer
 * for a fortnight will be. NOT rendered over the storage-missing screen: on a
 * browser with service workers but no OPFS, "captures are kept on the phone and
 * sent when it next has one" would paint directly over "this browser cannot
 * store measurements", and the reassuring message is the false one.
 */

import { useSyncExternalStore } from 'react';
import { useLocation } from 'react-router-dom';
import {
  applyUpdate,
  dismissOfflineReady,
  dismissUpdate,
  subscribeToUpdates,
  updateState,
} from '../platform/updates';
import { isFullBleed } from './routes';

/**
 * Server snapshot, hoisted rather than built per call.
 *
 * `useSyncExternalStore` compares snapshots by identity, so a fresh object each
 * time is an infinite render loop wherever this path is taken — which is the
 * failure the third argument was added to avoid, not cause. There is no SSR
 * here; this exists so the hook does not throw if the component is ever
 * rendered outside a browser, and "neither message" is the honest answer then.
 */
const NEITHER = { needRefresh: false, offlineReady: false };

export function UpdateBanner() {
  const { needRefresh, offlineReady } = useSyncExternalStore(
    subscribeToUpdates,
    updateState,
    () => NEITHER,
  );
  const { pathname } = useLocation();

  if (isFullBleed(pathname)) return null;

  if (needRefresh) {
    return (
      <div className="banner" role="status">
        <p>
          A newer version of the app is ready. Updating reloads the page; nothing on this phone is
          lost, including anything waiting to be sent.
        </p>
        <div className="banner-actions">
          <button className="btn-ghost" onClick={dismissUpdate}>
            Not now
          </button>
          <button className="btn-primary" onClick={() => void applyUpdate()}>
            Update
          </button>
        </div>
      </div>
    );
  }

  if (offlineReady) {
    return (
      <div className="banner" role="status">
        <p>
          Ready to use without a connection. Sign in where there is signal, then walk the bench —
          captures are kept on the phone and sent when it next has one.
        </p>
        <div className="banner-actions">
          <button className="btn-ghost" onClick={dismissOfflineReady}>
            Got it
          </button>
        </div>
      </div>
    );
  }

  return null;
}
