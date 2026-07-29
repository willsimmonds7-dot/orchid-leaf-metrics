# Deploying the PWA to Cloudflare

Deployed as a **Worker with static assets**, not as a Pages project. Cloudflare
now routes new projects into the Workers flow, and Workers supports everything
this app needs from a host — `_headers`, and an SPA fallback — so there was no
reason to hunt for the old Pages path.

There is no Worker script. `web/wrangler.jsonc` declares an asset directory and
nothing else, so requests are served straight from the edge and no code runs.

## Dashboard settings

The repository root is not the app root. `web/` is, and if the root directory is
left blank the build runs at the top of the repo, finds no `package.json`, and
fails in a way that reads like a Node problem.

| Setting | Value |
| --- | --- |
| Project name | `orchid-leaf-metrics` |
| Root directory | `web` — under **Advanced settings** |
| Build command | `npm run build` |
| Deploy command | `npx wrangler deploy` (the default) |
| Node version | 22, via a `NODE_VERSION` variable if the default is older |

`npm run build` runs `tsc --noEmit` before Vite, on purpose: a type error fails
the deploy rather than shipping. That is worth the fifteen seconds.

`npx wrangler deploy` reads `web/wrangler.jsonc` and uploads `web/dist/`. There
is no "build output directory" field in this flow — the asset directory is
declared in the config file instead.

## The two variables

Both are read by Vite at **build** time and compiled into the bundle, so they
must exist on the project before the first build, and changing either needs a
rebuild rather than a restart.

```
VITE_SUPABASE_URL        https://<project>.supabase.co
VITE_SUPABASE_ANON_KEY   <the anon key>
```

Set them for **both** production and preview branches, or a preview build
produces a bundle that throws at import and presents as a blank screen with
nothing useful in the console.

Take the **anon/public** key from Supabase → Settings → API. It is public by
design: it ships to every phone and grants nothing on its own, because every
table is behind row-level security keyed on the caller's organisation. The
**service-role key must never be set here** — it bypasses RLS, and anything in a
`VITE_` variable is in the bundle every phone downloads.

## What must survive the deploy

Two host-level behaviours, and neither announces itself when it breaks.

**The SPA fallback** is `assets.not_found_handling: "single-page-application"`
in `web/wrangler.jsonc`. Without it, a hard refresh on `/plants` or a shared
`/capture/<id>` link returns 404 in production while working perfectly in dev.

It is deliberately **not** a `_redirects` file. Cloudflare's Workers
documentation states that redirects are followed whether or not an asset matches
the request, so the Pages-style `/*  /index.html  200` rule would proxy `sw.js`,
the wasm binary and every hashed bundle to the HTML page — the shell would load
and nothing else would. `public/_redirects` was deleted for that reason. If this
app ever moves to a host that expects Netlify-style rewrites, it comes back.

**`public/_headers`** carries cross-origin isolation and, more importantly,
`Cache-Control: no-cache` on `sw.js` and `index.html`. Workers serves assets
with `public, max-age=0, must-revalidate` by default and `_headers` overrides
it. Lose that override and a phone which installs the app under a cached `sw.js`
is pinned to that build permanently — no later deploy reaches it. This is the
only failure here that cannot be fixed by deploying again.

Check both after the first deploy:

```
curl -sI https://<host>/sw.js      | grep -i cache-control   # must say no-cache
curl -s  -o /dev/null -w '%{http_code}\n' https://<host>/plants   # must be 200
curl -sI https://<host>/icon-192.png | head -1                # must be 200, not HTML
```

The third one is the check that the fallback is not swallowing assets.

## Then, on the phone

Deploying is not verification. `web/README.md` has the reload checklist — eight
steps, each one a way this app can silently lose a morning's work. Step 3 is the
one that matters: take a capture, hard-reload, and confirm the queue still says
it is waiting. If OPFS is not persisting, nothing else in the app is true.

Run it on the phone that will actually be used, against the deployed URL. The
camera and OPFS both need a secure context, so it cannot be run against
`http://192.168.x.x`.
