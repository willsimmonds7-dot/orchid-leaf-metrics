/**
 * A real Postgres with this project's migrations applied.
 *
 * `check_schema.py` says of itself that it is a static check, and it is: it
 * parses the migration text and compares it against the client payloads. It
 * cannot tell you whether the SQL runs, whether a policy admits the row it was
 * meant to admit, or whether a trigger fires in the order the comments claim.
 * Everything in this directory exists to answer those questions by executing
 * the migrations rather than reading them.
 *
 * The engine is PGlite — genuine Postgres 16, compiled to WebAssembly. Same
 * parser, same planner, same executor, same row-security implementation. It is
 * not a simulation of Postgres and it is not a second schema written for tests;
 * it runs supabase/migrations/*.sql unmodified, in order, and fails if any of
 * them fails.
 *
 * ## The two deviations from a real Supabase project, both deliberate
 *
 * 1. `supabase_platform.sql` stands in for the auth and storage schemas that
 *    the platform creates before any migration runs. See the header of that
 *    file; every definition in it is copied from Supabase's source.
 *
 * 2. PGlite ships no `pgcrypto`, so `create extension "pgcrypto"` cannot
 *    succeed. The line is neutralised — and `assertPgcryptoUnused` below
 *    refuses to do that unless the migrations use pgcrypto for nothing but
 *    `gen_random_uuid()`, which Postgres 16 provides in core anyway. If anyone
 *    later reaches for `crypt()` or `digest()`, the harness stops rather than
 *    quietly testing a schema the production database would not accept.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
/**
 * The migrations under test.
 *
 * Overridable only so `tools/mutate_rls.py` can point the harness at a damaged
 * copy; a developer running `node --test` gets the working tree and cannot be
 * pointed anywhere else by accident.
 */
const MIGRATIONS = process.env.MUT_MIGRATIONS || join(REPO, 'supabase', 'migrations');
const PLATFORM = join(HERE, 'supabase_platform.sql');

/**
 * Functions that only pgcrypto provides.
 *
 * `gen_random_uuid` is absent on purpose: it moved into core in Postgres 13, so
 * a schema that uses it and nothing else from pgcrypto behaves identically with
 * the extension missing. Everything below genuinely would not.
 */
const PGCRYPTO_ONLY = [
  'crypt', 'gen_salt', 'digest', 'hmac', 'gen_random_bytes',
  'pgp_sym_encrypt', 'pgp_sym_decrypt', 'pgp_pub_encrypt', 'pgp_pub_decrypt',
  'armor', 'dearmor',
];

export function migrationFiles() {
  return readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
}

function assertPgcryptoUnused(sql, file) {
  for (const fn of PGCRYPTO_ONLY) {
    if (new RegExp(`\\b${fn}\\s*\\(`, 'i').test(sql)) {
      throw new Error(
        `${file} calls ${fn}(), which only pgcrypto provides. PGlite has no ` +
          `pgcrypto, so this harness can no longer stand in for the real ` +
          `database — run these migrations against supabase db reset instead ` +
          `of trusting the result here.`,
      );
    }
  }
}

/**
 * Neutralise the extension line, having established it is safe to.
 *
 * Rewritten to a comment rather than deleted so that line numbers in any error
 * Postgres reports still line up with the file on disk.
 */
function stripPgcrypto(sql) {
  return sql.replace(
    /create\s+extension\s+if\s+not\s+exists\s+"?pgcrypto"?\s*;/gi,
    '-- [harness] pgcrypto omitted; gen_random_uuid is in core since PG13',
  );
}

/**
 * A fresh database with the platform prelude and every migration applied.
 *
 * Each call builds a new in-memory instance, so tests cannot leak state into
 * one another — which matters more than usual here, because a row inserted as a
 * superuser in one test would be invisible to RLS in the next and the failure
 * would look like a policy bug.
 */
export async function freshDatabase({ verbose = false } = {}) {
  const db = await PGlite.create();
  const applied = [];

  await db.exec(readFileSync(PLATFORM, 'utf8'));

  for (const file of migrationFiles()) {
    const raw = readFileSync(join(MIGRATIONS, file), 'utf8');
    assertPgcryptoUnused(raw, file);
    try {
      await db.exec(stripPgcrypto(raw));
    } catch (e) {
      throw new Error(`migration ${file} failed to apply:\n  ${e.message}`);
    }
    applied.push(file);
    if (verbose) console.log(`  applied ${file}`);
  }

  return { db, applied };
}

/**
 * Run a callback as an authenticated user of a given organisation.
 *
 * The role switch is the part that must not be skipped: row security does not
 * apply to a superuser, so the same test body run without SET ROLE passes
 * against a database with no policies at all. `set_config` with `is_local` true
 * scopes the claim to the surrounding transaction, which is how PostgREST does
 * it — a claim that leaked into the next statement would let one test's
 * identity silently authorise the following one.
 */
export async function asUser(db, userId, fn) {
  await db.exec('begin');
  try {
    await db.query(`select set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: userId, role: 'authenticated' }),
    ]);
    await db.exec('set local role authenticated');
    return await fn();
  } finally {
    await db.exec('rollback');
  }
}

/**
 * Whether a statement was refused, and why. Never throws.
 *
 * The savepoint is not tidiness. A failed statement in Postgres poisons the
 * whole transaction — every statement after it returns "current transaction is
 * aborted" — and since `asUser` runs its entire body in one transaction, the
 * first refused insert would otherwise make every later assertion in that block
 * fail for a reason that has nothing to do with what it was testing. Rolling
 * back to the savepoint returns the transaction to a usable state and leaves the
 * refusal itself as the only thing the caller observes.
 */
export async function attempt(db, fn) {
  await db.exec('savepoint attempt_sp');
  try {
    const result = await fn();
    await db.exec('release savepoint attempt_sp');
    return { ok: true, result };
  } catch (e) {
    await db.exec('rollback to savepoint attempt_sp');
    return { ok: false, message: e.message, code: e.code ?? null };
  }
}
