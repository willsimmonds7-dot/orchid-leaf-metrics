# Deploying the PWA to Cloudflare Pages

The repository root is not the app root. `web/` is, and Pages has to be told so
in two places — the root directory and the build output — or the build succeeds
and publishes the wrong tree.

| Setting | Value |
| --- | --- |
| Root directory | `web` |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Node version | 22 (set `NODE_VERSION=22` if the default is older) |

`npm run build` runs `tsc --noEmit` first, on purpose: a type error fails the
deploy rather than shipping. That is worth the fifteen seconds.

## The two variables

Both are read by Vite at **build** time and baked into the bundle, so they must
be set on the Pages project before the first build, and a change to either needs
a rebuild rather than a restart.

```
VITE_SUPABASE_URL        https://<project>.supabase.co
VITE_SUPABASE_ANON_KEY   <the anon key>
```

Set them for **both** Production and Preview, or preview deploys build a bundle
that throws at import and presents as a blank screen.

The anon key is public by design — it ships to every phone and grants nothing on
its own, because every table is behind row-level security keyed on the caller's
organisation. The **service-role key must never be set here**: it bypasses RLS,
and anything in a `VITE_` variable is in the bundle.

## Connecting the repository

The commit is local and has no remote yet. From the project folder:

```
git remote add origin git@github.com:<you>/orchid-leaf-metrics.git
git push -u origin main
```

Then in the Cloudflare dashboard: **Workers & Pages → Create → Pages → Connect
to Git**, pick the repository, and enter the settings in the table above.

### Or straight from the terminal, without a repository

```
cd web
npm ci
VITE_SUPABASE_URL=... VITE_SUPABASE_ANON_KEY=... npm run build
npx wrangler pages deploy dist --project-name orchid-leaf-metrics
```

`wrangler` will open a browser to authorise the first time. This route builds on
your machine, which means the deployed bundle is whatever your working tree
contained — convenient for a first look, not what you want as the habit.

## What must survive the deploy

`public/_headers` and `public/_redirects` are copied into `dist/` by the build
and read by Pages from there. Neither is optional:

- Without `_redirects`, a hard refresh on `/plants` or a shared `/capture/<id>`
  link returns 404 in production while working perfectly in dev.
- Without the `no-cache` lines in `_headers`, a cached `sw.js` pins every phone
  that has already installed the app to that build, permanently. No later deploy
  reaches it. This is the failure that cannot be fixed by deploying again.

Confirm both after the first deploy: request `/plants` directly and check it
returns the app, and check `curl -I https://<host>/sw.js` reports
`cache-control: no-cache`.

## Then, on the phone

Deploying is not verification. `web/README.md` has the reload checklist — eight
steps, each one a way this app can silently lose a morning's work. Step 3 is the
one that matters most: take a capture, hard-reload, and confirm the queue still
says it is waiting. If OPFS is not persisting, nothing else in the app is true.

Run it on the phone that will actually be used, over the deployed URL. A camera
and OPFS both need a secure context, so it cannot be run against
`http://192.168.x.x`.
