/**
 * The service-worker state machine.
 *
 * Small, but two of its properties are load-bearing and both fail silently:
 *
 *   1. `registerSW` runs once per page load. Twice means two controllers and an
 *      update callback fired against a worker already being replaced.
 *   2. The snapshot is REPLACED, never mutated. `useSyncExternalStore` compares
 *      by identity, so a mutation in place would leave the banner permanently
 *      invisible while every flag underneath it said otherwise — the exact bug
 *      that no amount of clicking around finds, because nothing renders.
 *
 * The module holds its state at module scope, so each test gets a fresh
 * registry rather than sharing one.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

type Updates = typeof import('../platform/updates');
type Stub = typeof import('./pwaRegisterStub');

let updates: Updates;
let stub: Stub['stub'];

beforeEach(async () => {
  vi.resetModules();
  // Imported together, from the same fresh registry, so the stub the test holds
  // is the one `updates` registered through. `virtual:pwa-register` is aliased
  // to this file in vitest.config.ts.
  const mod = (await import('./pwaRegisterStub')) as Stub;
  stub = mod.stub;
  stub.reset();
  updates = (await import('../platform/updates')) as Updates;
});

describe('registration', () => {
  it('happens once, however many times it is asked for', () => {
    updates.startServiceWorker();
    updates.startServiceWorker();
    updates.startServiceWorker();
    expect(stub.calls).toBe(1);
  });

  it('is immediate, so the cache fills before the grower walks away from signal', () => {
    updates.startServiceWorker();
    expect(stub.options?.immediate).toBe(true);
  });

  it('reports neither state until the worker says so', () => {
    updates.startServiceWorker();
    expect(updates.updateState()).toEqual({ needRefresh: false, offlineReady: false });
  });

  it('survives a registration failure without claiming to be offline-ready', () => {
    updates.startServiceWorker();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub.options?.onRegisterError?.(new Error('no service worker here'));
    // A failed registration is a degraded app, not a broken one: the database
    // and every capture are in OPFS, not in the worker's cache. Saying "ready
    // to use without a connection" here would be a lie the grower acts on.
    expect(updates.updateState().offlineReady).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('the snapshot', () => {
  it('is a new object on every change, not the same one mutated', () => {
    updates.startServiceWorker();
    const before = updates.updateState();
    stub.options?.onNeedRefresh?.();
    const after = updates.updateState();
    // Identity, deliberately. `useSyncExternalStore` bails out on ===, so a
    // mutated snapshot would never re-render and the banner would never appear.
    expect(after).not.toBe(before);
    expect(before.needRefresh).toBe(false);
    expect(after.needRefresh).toBe(true);
  });

  it('keeps the same object between reads when nothing has happened', () => {
    updates.startServiceWorker();
    expect(updates.updateState()).toBe(updates.updateState());
  });

  it('does not lose one flag when the other is set', () => {
    updates.startServiceWorker();
    stub.options?.onOfflineReady?.();
    stub.options?.onNeedRefresh?.();
    expect(updates.updateState()).toEqual({ needRefresh: true, offlineReady: true });
  });
});

describe('subscribers', () => {
  it('are told when a build is waiting', () => {
    updates.startServiceWorker();
    const seen = vi.fn();
    updates.subscribeToUpdates(seen);
    stub.options?.onNeedRefresh?.();
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('stop being told once they unsubscribe', () => {
    updates.startServiceWorker();
    const seen = vi.fn();
    const off = updates.subscribeToUpdates(seen);
    off();
    stub.options?.onNeedRefresh?.();
    expect(seen).not.toHaveBeenCalled();
  });

  it('are told when a dismissal changes the state too', () => {
    updates.startServiceWorker();
    stub.options?.onNeedRefresh?.();
    const seen = vi.fn();
    updates.subscribeToUpdates(seen);
    updates.dismissUpdate();
    expect(seen).toHaveBeenCalledTimes(1);
    expect(updates.updateState().needRefresh).toBe(false);
  });
});

describe('applying an update', () => {
  it('reloads the page rather than swapping the worker underneath the old bundle', async () => {
    updates.startServiceWorker();
    stub.options?.onNeedRefresh?.();
    await updates.applyUpdate();
    // `true` is the reload. Without it the page runs the old bundle against the
    // new worker's cache, which is the one combination neither build was
    // tested as.
    expect(stub.applied).toEqual([true]);
  });

  it('does nothing, quietly, when no worker ever registered', async () => {
    // A browser with no service worker support, or an insecure context. The
    // banner cannot appear there, but a stray call must not throw into a click
    // handler with no catch.
    await expect(updates.applyUpdate()).resolves.toBeUndefined();
    expect(stub.applied).toEqual([]);
  });

  it('is not what dismissing does', async () => {
    updates.startServiceWorker();
    stub.options?.onNeedRefresh?.();
    updates.dismissUpdate();
    // The worker keeps waiting. Dismissing hides the banner for this visit; it
    // must not activate the build the grower just declined.
    expect(stub.applied).toEqual([]);
    stub.options?.onNeedRefresh?.();
    expect(updates.updateState().needRefresh).toBe(true);
  });
});
