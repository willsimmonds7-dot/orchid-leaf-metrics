# Orchid Leaf Metrics — web app

A progressive web app for taking top-down growth measurements of Phalaenopsis
orchids on a phone, at a bench, with no signal.

## Running it locally

```
npm install
cp .env.example .env.local        # then fill in the two Supabase values
npm run dev
```

`VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are required at build time and
are thrown on at import if missing, rather than being allowed to present later
as every request failing with an opaque network error.

```
npm run build      # vite build, emits dist/
npm run preview    # serves dist/ with the production headers
npx vitest run     # the suite
npx tsc --noEmit   # typecheck
```

The camera and the origin private file system both require a secure context, so
`npm run dev` on `localhost` works but reaching the dev server from a phone over
`http://192.168.x.x` does not. Test on a device against a deployed preview, or
tunnel with TLS.

## What is stored where

Nothing about a capture is held in the service worker cache. Photographs go into
the origin private file system as blobs; every row — sessions, captures,
annotations, measurements, and the outbox that sends them — is in SQLite,
compiled to WebAssembly, also in OPFS. The service worker caches only the app
shell, so clearing it costs a download and nothing else.

Auth tokens are in `localStorage`, which is a real security regression from the
native build's use of the iOS keychain. It is written up honestly at the top of
`src/sync/supabaseClient.ts`, along with what is done about it and what is not.

## Storage eviction, stated plainly

**On iOS, a browser tab's storage is cleared after roughly seven days without a
visit.** That includes OPFS, and therefore includes every capture that has not
yet been synced. It is the one data-loss mode this port has that the native app
did not.

Two things change that:

- **Add to Home Screen.** An installed PWA is exempt from the seven-day cap.
  This is the mitigation that actually matters, and it is why the home screen
  says so rather than leaving it in a settings page nobody opens.
- **`navigator.storage.persist()`.** Chrome grants it silently to an installed
  or sufficiently engaged origin; Safari grants it on add-to-home-screen.
  Neither prompts, so asking costs nothing. The home screen asks on a tap rather
  than on mount, because asking before the grower has done anything is the
  reliable way to be refused.

The home screen reports the result of `navigator.storage.persisted()` next to
the queue depth, so "12 waiting to sync" and "storage is not protected" are read
together, which is the only way either number means anything.

None of this is a substitute for syncing. An installed app with persistent
storage granted can still be deleted, dropped, or replaced. Sync when there is
signal.

## Updates

The service worker is registered in `prompt` mode and a new build waits rather
than reloading the page. `autoUpdate` would reload underneath a grower mid-
capture, discarding an open camera stream and a frame that has been taken but
not yet written; nothing in a routine deploy is worth that. The offer appears as
a banner at the foot of the screen, and is suppressed entirely on the capture
and measure screens.

The cost is that a phone whose owner never taps **Update** stays on an old build
indefinitely. That is survivable because the sync RPCs reject payloads they do
not understand, so an old build fails loudly rather than writing something
wrong.

`public/_headers` sets `Cache-Control: no-cache` on `sw.js` and `index.html`. If
that is lost, a cached service worker pins the phone to one build permanently
and no deploy will reach it.

## Hosting requirements

Deployed as a Cloudflare Worker with static assets and no Worker script. See
`wrangler.jsonc`, and `DEPLOY.md` at the repository root for the dashboard
settings.

- **The SPA fallback is `not_found_handling` in `wrangler.jsonc`**, not a
  `_redirects` file. Without it, a hard refresh on `/plants` or a shared
  `/capture/<id>` link returns 404 in production while working perfectly in
  dev, which is what makes the bug invisible until deploy. The Pages-style
  `/* /index.html 200` line does **not** work here and is actively harmful:
  Workers applies `_redirects` whether or not an asset matches, so that rule
  proxies `sw.js`, the wasm and every bundle to the HTML page.
- `public/_headers` sets `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`. The SAHPool OPFS VFS does not
  require cross-origin isolation — that is why it was chosen over the plain
  `opfs` VFS, which does — but Safari has been inconsistent about which OPFS
  APIs it exposes outside an isolated context, and isolation costs this app
  nothing. `vite.config.ts` sets the same pair for `dev` and `preview`, and the
  two must agree or a bug appears in one and not the other.
- The same file sets `Cache-Control: no-cache` on `sw.js` and `index.html`,
  overriding the `max-age=0, must-revalidate` Workers serves by default. This is
  the one setting here that a later deploy cannot repair.

Moving to a host that expects Netlify-style rewrites would mean restoring a
`public/_redirects` containing `/*  /index.html  200`. It was removed rather
than left in place, because on Cloudflare it is not inert.

## Verification, and where it stops

`npx tsc --noEmit` and `npx vitest run` cover the data layer, the sync engine,
the capture pipeline, the quality gate, the scale resolution, the handover
rules, sign-in, the update prompt's state machine, and the SQLite adapter's
queueing and transaction semantics — 370 tests across 16 files, against node's
SQLite, which is the same engine the phone runs.

What is **not** covered, and mostly cannot be in a node process:

1. **OPFS itself.** `workerDb.test.ts` drives the adapter against a scripted
   worker backed by node's SQLite, so the queue, the transaction handling and
   the worker-death path are all proven. What is not proven is that the SAHPool
   VFS keeps a byte of it across a page load. That claim rests on the checklist
   below.
2. **`getUserMedia`.** No camera in node, and a faked one would prove nothing
   about the frame an iPhone actually returns.
3. **`DeviceMotion`.** Same.
4. **Every component.** There is no DOM or component test in the suite at all.
   The screens, the router shell and the update banner are typechecked and
   nothing more; each of their behaviours — the two gates in `App.tsx`, the
   banner's suppression on the full-bleed routes — rests on reading the code.
5. **The real `coerce`.** `platform/sqlite.worker.ts` cannot be imported in
   node, so the coercion the browser actually runs is never executed here.
   `__tests__/fakeSqliteWorker.ts` holds a hand-copied duplicate, and it is the
   duplicate the suite exercises. Both files say so; the risk is that they
   diverge and the suite goes on passing.

`CAPTURE_PROTOCOL.md` records which of the capture claims rest on hand
verification rather than on the suite.

### The reload checklist

Run against `npm run preview`, or against a deploy, on the phone that will be
used. Each step is one of the ways this app can silently lose a morning.

1. Sign in. Open the browser's storage inspector, or just note the home
   screen's "stored on this device" figure. Then open **Select a plant** and
   confirm the list is not empty: the first visit fetches plants, batches and
   site settings, and everything after this step depends on that having worked.
   An empty picker here names its own cause — offline, signed out, a server
   error, or an organisation with no plants — and only the last of those is
   something to take to your administrator.
2. Take one capture and measure it. **Do not sync.** Home should say
   `1 waiting to sync` — or more, since a capture leaves both a capture row and
   an annotation row in the outbox.
3. **Hard-reload the page.** Home must still say the same thing. If the queue
   is empty here, OPFS is not persisting and nothing else in this list matters.
4. Force-quit the browser entirely and reopen the app. Same again.
5. Add to Home Screen, open from there, and check that
   `navigator.storage.persisted()` now reports true — the home screen shows this
   as the absence of the "Storage is not protected" card.
6. Turn the phone to airplane mode, take three more captures, and confirm they
   are written and the queue grows. This is the actual working condition.
7. Restore signal, tap **Send now** in Settings, and confirm the queue drains
   and the photographs appear in the Supabase bucket under
   `<org>/<session>/<capture>.jpg`. The same tap also refreshes the plant list
   and says how many it found — that line is the only visible confirmation that
   the pull half of sync ran, so read it rather than skipping to the queue.
8. Open a second tab on the same origin. The SAHPool VFS is exclusive to one
   tab, so the second must show an error rather than corrupting anything.

## Icons

`tools/make_icons.py` draws the three PNGs in `public/`. Checked in as a script
rather than as opaque binaries so the mark can be changed without redrawing it,
and so the maskable variant cannot drift out of step with the plain one. Run
`python3 tools/make_icons.py` after editing.

## Layout

```
src/capture/    capture pipeline, quality gate, session and identity
src/db/         SQLite schema, queries, outbox
src/platform/   browser adapters: camera, OPFS blobs, SQLite worker, motion, updates
src/screens/    Sign in, Home, Plants, Capture, Measure, Settings
src/sync/       Supabase client, auth and handover rules, sync engine
src/ui/         router shell, update banner, theme
```

`src/platform/` is the only directory that knows it is in a browser. Everything
else was ported unchanged from the React Native build and is covered by the same
tests, which is the point: the reference for the SQLite adapter's semantics is
`src/__tests__/fakeSqlite.ts`, not the expo-sqlite documentation.
