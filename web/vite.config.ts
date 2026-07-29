/**
 * Build config.
 *
 * Two things here are load-bearing and would be easy to remove as clutter.
 *
 * `optimizeDeps.exclude` on sqlite-wasm: the package ships a .wasm binary
 * alongside its JS, and Vite's dependency pre-bundler rewrites the import paths
 * that locate it. Pre-bundled, SQLite loads and then cannot find its own wasm at
 * runtime, in the browser only, with an error that points at the bundler rather
 * than at this line.
 *
 * `headers`: the OPFS SyncAccessHandle pool VFS does not require cross-origin
 * isolation — that is the whole reason it was chosen over the plain `opfs` VFS,
 * which does. These headers are set anyway because Safari has historically been
 * inconsistent about which OPFS APIs it exposes outside an isolated context, and
 * being isolated costs this app nothing: it loads no cross-origin subresources.
 * Supabase is reached by fetch, which is unaffected. `public/_headers` sets the
 * same pair in production — Cloudflare reads that file out of the asset
 * directory — and the two must agree or a bug appears in one and not the other.
 *
 * The SPA fallback is neither here nor in a `_redirects` file. It is
 * `not_found_handling` in `wrangler.jsonc`, for the reason written there. Dev
 * has a fallback built in, so its absence in production stays invisible until
 * the first hard refresh.
 */

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      // `prompt`, not `autoUpdate`: a reload underneath a grower mid-capture
      // discards an open camera stream and a frame that has been taken but not
      // yet written. See platform/updates.ts.
      registerType: 'prompt',
      // Registration is done by hand, through `virtual:pwa-register` in
      // platform/updates.ts, because `prompt` mode is only useful if something
      // is listening for `onNeedRefresh`. The auto-injected `registerSW.js`
      // registers with no callbacks, so the waiting worker would wait forever
      // and the phone would pin itself to the build it first installed.
      injectRegister: null,
      // No `includeAssets`, and `includeManifestIcons` off. The icons live in
      // `public/`, so `vite build` copies them to `dist/` where `globPatterns`
      // below already matches `**/*.png`. Both of the other two routes add them
      // again: each icon appeared in the precache manifest twice, under two
      // different revision hashes, so an install downloaded every icon twice and
      // a changed icon invalidated only one of the two copies.
      includeManifestIcons: false,
      manifest: {
        name: 'Orchid Leaf Metrics',
        short_name: 'Orchid',
        // Explicit, and must never change. The default is derived from
        // `start_url`, so moving the app to a subpath later would present as a
        // second, separate installed app beside the first — with its own OPFS
        // origin, and therefore none of the queued captures.
        id: '/',
        description: 'Tap-to-measure growth tracking for Phalaenopsis orchids.',
        theme_color: '#1f6b3a',
        background_color: '#f6f7f5',
        display: 'standalone',
        // Portrait only. The capture protocol assumes a top-down frame with the
        // plant centred, and the centre-occupancy threshold in the quality gate
        // was calibrated against a portrait frame; letting the viewport rotate
        // would change what fraction of it the plant fills without anything
        // recording that it had changed.
        orientation: 'portrait',
        start_url: '/',
        scope: '/',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,png,svg,wasm}'],
        // The wasm binary is ~1 MB and precaching it is the point: without it
        // the database does not open offline, which is every use of this app.
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        // Stops the SPA fallback answering a same-origin `/api/...` navigation
        // with index.html — the failure that presents as an HTML page arriving
        // where JSON was expected, which is a parse error a long way from its
        // cause. Nothing is served from `/api` today; Supabase is a different
        // origin entirely and the navigation fallback never applies to it. This
        // is here so that the day something is, it does not have to be
        // discovered.
        navigateFallbackDenylist: [/^\/api/],
      },
      devOptions: { enabled: false },
    }),
  ],
  optimizeDeps: {
    exclude: ['@sqlite.org/sqlite-wasm'],
  },
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  preview: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
});

// Test config is in vitest.config.ts, not here. It aliases `platform/sqlite` to
// a stub that throws, and that alias must never be reachable from a build.
