# Standing up the Supabase project

Project `orchid-metrics`, ref `wubeongoczghcppolzhi`.

The schema is six migrations in `supabase/migrations/`, applied in filename
order, plus `supabase/seed.sql` which creates the first organisation and the
invitation you sign in against. All of it is executed against a real Postgres in
`tools/pg_harness/` before it reaches this project — 127 tests, including the
tenant-isolation suite and the membership path below. Nothing here is a first
run in production.

## 1. Link the CLI

```
brew install supabase/tap/supabase
supabase login
cd "<repo root>"
supabase init            # writes supabase/config.toml beside the existing migrations
supabase link --project-ref wubeongoczghcppolzhi
```

`link` asks for the database password — the one set when the project was
created, not the account password. If it has been lost it can be reset under
Settings → Database without affecting anything else.

Check `git status` after `init`. It writes `config.toml` and may add its own
`.gitignore`; it should not have touched `seed.sql` or anything under
`migrations/`, and if it has, discard that.

## 2. Edit the seed before running anything

`supabase/seed.sql` has five values in a marked block at the top and refuses to
run while the email is still the placeholder. The one that matters is the pot
diameter.

**Pot diameter is the constant that turns pixels into millimetres.** A value
that is ten percent wrong does not produce an obviously wrong reading; it
produces a normal-looking growth curve that is ten percent wrong, for every
plant, for as long as it stands. Measure the outer rim of a real pot with
calipers — moulded pots run under their nominal size, so the supplier's figure
is not the figure.

If you do not have calipers to hand, set it to `NULL`. `v_plant_scale` then
reports `scale_resolvable = false`, the app refuses to display millimetres, and
you fix it later with no data to correct. That is recoverable. A plausible wrong
number is not, because nothing about it looks wrong.

The diameter is written to both the site default and the batch, and the batch
wins. That is what makes a pot-up safe later: the new batch carries the new
diameter and every measurement taken either side of the change stays correct
without anyone editing the site.

## 3. Push the schema and the seed

```
supabase db push --include-seed
```

Use `--include-seed` exactly once, on this first push. The seed is idempotent —
every row is looked up by its natural key first, and the harness asserts that
three consecutive runs leave one organisation, one site, one bench, one batch
and twelve plants — so a repeat is harmless rather than destructive. It is still
worth not making a habit of, because the flag exists for throwaway development
data and this project's seed is not that.

Verify in the dashboard that `plants` has twelve rows and `org_invitations` has
one, unconsumed.

## 4. Create your login

The app has a sign-in screen and no sign-up screen, deliberately: growers are
given accounts, they do not create them. So the first account is created in the
dashboard, under Authentication → Users → Add user.

**Tick "Auto Confirm User".** Without it the account exists but
`signInWithPassword` refuses with "Email not confirmed", and since there is no
screen in the app that can resend a confirmation, the account is unusable and
the error does not say why.

Use the same address that is in the seed. On insert, the `on_auth_user_created`
trigger finds the invitation, writes a `profiles` row pointing at the
organisation, and marks the invitation consumed.

### Why membership works this way

Every policy in this schema is gated on `auth_org_id()`, which reads
`profiles.organisation_id`. Until migration `20260729000007_membership.sql`,
nothing ever wrote that row — so a real signup landed with an auth account, no
profile, and no access to anything.

The obvious fix is a trigger that joins every new account to the single
organisation. It is also a data breach: **Supabase projects accept public
signups by default**, so that trigger makes knowing the hostname sufficient to
read every plant, capture and measurement. Nothing in the app would look wrong;
the organisation would simply acquire members.

Turning public signups off in the dashboard closes it, but a setting in a web
console is invisible from the repository, unversioned, and reversible by anyone
clicking through auth options a year from now. A schema that is only safe while
a checkbox stays ticked is not safe.

So membership is by invitation and the trigger consumes one. An uninvited signup
gets an auth account and no profile, which is the state `orgIdFor` already
distinguishes from a network failure and the sign-in screen already reports
honestly. Public signups being left on costs nothing.

To add a grower later, as your admin account:

```sql
insert into org_invitations (email, organisation_id, role)
values ('anna@example.com', '<org id>', 'grower');
```

Then create their user in the dashboard. Revoking access is a delete of their
`profiles` row, not of their auth account — the account owns capture sessions
through `operator_id`, and deleting it would turn "Anna left" into "these
captures were taken by nobody".

## 5. Wire the two variables into Cloudflare

Settings → API Keys in the Supabase dashboard.

```
VITE_SUPABASE_URL        https://wubeongoczghcppolzhi.supabase.co
VITE_SUPABASE_ANON_KEY   the publishable key (sb_publishable_…)
```

The variable is named `ANON_KEY` for historical reasons. Supabase is retiring
the legacy `anon` key in favour of a publishable key, and either works in that
slot — it is passed straight to `createClient` as the second argument. Take the
publishable one; the legacy tab is there for projects that predate the change.

Either key is public by design. It ships to every phone and grants nothing on
its own, because every table is behind row-level security keyed on the caller's
organisation, and that isolation is proven tenant-against-tenant in
`tools/pg_harness/rls.test.mjs` rather than assumed. **The secret / service-role
key must never go in a `VITE_` variable** — it bypasses RLS, and anything
prefixed `VITE_` is compiled into the bundle every phone downloads.

Both are read by Vite at build time, so they must be set as **build** variables
in the Worker's Settings → Build, beside the build command and Path — not as
runtime Variables and Secrets, which are injected into a Worker script at
request time and this Worker has no script. See `DEPLOY.md`.

Setting them is not enough on its own. The values are compiled into the bundle,
so the project needs a rebuild before anything changes.

## 6. What you should see

A grey screen means `supabaseClient.ts` threw at import because a variable was
missing, and React never mounted. Check the browser console; the guard names the
variable.

A sign-in screen that accepts your password and then shows an empty plant list
means the profile row is missing — the account exists but is not linked to an
organisation. Check `select * from profiles`.

A plant list with twelve entries means every layer is connected, and the next
thing to run is the eight-step reload checklist in `web/README.md`, on the phone
that will actually be used.
