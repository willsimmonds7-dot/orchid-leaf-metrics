#!/usr/bin/env python3
"""
Static consistency check for the Supabase migrations.

There is no Postgres in this environment, so this is NOT a substitute for
running the migrations. What it does catch is the class of error that a parse
check misses entirely and that only shows up at runtime in production: an INSERT
naming a column the table does not have, an ON CONFLICT target with no unique
constraint behind it, a table with policies but RLS never enabled, or a client
payload key that no server function reads.

Run `supabase db reset` for real validation. Run this in CI for the fast check.
"""

from __future__ import annotations

import glob
import json
import os
import re
import sys

MIG = os.path.join(os.path.dirname(__file__), "..", "supabase", "migrations")
APP = os.path.join(os.path.dirname(__file__), "..", "app", "src")


def read_all() -> str:
    out = []
    for f in sorted(glob.glob(os.path.join(MIG, "*.sql"))):
        out.append(open(f).read())
    return "\n".join(out)


def strip_comments(s: str) -> str:
    return re.sub(r"--[^\n]*", "", s)


# --------------------------------------------------------------- table model


def parse_tables(sql: str) -> dict[str, dict]:
    """Column names, plus which columns carry a unique or primary key."""
    tables: dict[str, dict] = {}
    for m in re.finditer(
        r"create table\s+(?:if not exists\s+)?(\w+)\s*\((.*?)\n\);", sql, re.S | re.I
    ):
        name, body = m.group(1), m.group(2)
        cols: list[str] = []
        unique: set[str] = set()
        required: set[str] = set()
        depth = 0
        buf = ""
        parts = []
        for ch in body:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
            if ch == "," and depth == 0:
                parts.append(buf)
                buf = ""
            else:
                buf += ch
        parts.append(buf)

        for p in parts:
            p = p.strip()
            if not p:
                continue
            low = p.lower()
            if low.startswith(("unique", "primary key", "check", "constraint", "foreign key")):
                inner = re.search(r"\(([^)]*)\)", p)
                if inner and low.startswith(("unique", "primary key")):
                    unique.add(
                        ",".join(c.strip() for c in inner.group(1).split(","))
                    )
                continue
            col = p.split()[0]
            cols.append(col)
            if " primary key" in low or low.endswith("primary key") or re.search(r"\bunique\b", low):
                unique.add(col)
            # A NOT NULL column with no default has to be named by every insert.
            # `primary key` implies not null but ids are generated (gen_random_uuid()
            # or identity) often enough that treating them as required produces
            # noise, so they are excluded and handled by the default check instead.
            if (
                "not null" in low
                and "default" not in low
                and "primary key" not in low
                and "generated" not in low
            ):
                required.add(col)
        tables[name] = {"columns": cols, "unique": unique, "not_null_no_default": required}

    # Standalone unique indexes count as conflict targets too.
    for m in re.finditer(r"create unique index\s+\w*\s*on\s+(\w+)\s*\(([^)]*)\)", sql, re.I):
        t, cols = m.group(1), ",".join(c.strip() for c in m.group(2).split(","))
        if t in tables:
            tables[t]["unique"].add(cols)

    apply_alters(sql, tables)
    return tables


def apply_alters(sql: str, tables: dict[str, dict]) -> None:
    """
    Replay `alter table ... add/drop column` over the model built from the
    `create table` statements.

    Without this the model silently describes the schema as it was at migration
    001, and silently is the operative word: every check here would keep passing
    while validating against a shape the database no longer has. An insert naming
    a column added in a later migration would be reported as an error, and — far
    worse, because nothing would draw attention to it — an insert naming a column
    a later migration DROPPED would be reported as fine.

    Migrations are read in filename order (see read_all), so replaying them in
    source order is the same order Postgres applies them in.

    This understands ADD COLUMN and DROP COLUMN only. ALTER COLUMN ... SET NOT
    NULL, type changes and renames are not handled; if one is ever written, this
    function is what has to grow to match.
    """
    for m in re.finditer(
        r"alter table\s+(?:if exists\s+)?(?:only\s+)?(\w+)\s*(.*?);", sql, re.S | re.I
    ):
        table, body = m.group(1), m.group(2)
        if table not in tables:
            continue
        cols = tables[table]["columns"]

        # The column definition has to be allowed to contain commas — a
        # `check (x in ('a','b'))` is full of them — so the clause boundary is
        # found by looking ahead for the next `, add|drop|alter`, not by
        # forbidding commas.
        for a in re.finditer(
            r"add column\s+(?:if not exists\s+)?(\w+)([\s\S]*?)"
            r"(?=,\s*(?:add|drop|alter)\s|\Z)",
            body,
            re.S | re.I,
        ):
            col, rest = a.group(1), a.group(2).lower()
            if col not in cols:
                cols.append(col)
            if re.search(r"\bunique\b", rest):
                tables[table]["unique"].add(col)
            # Same rule as the create-table path: a NOT NULL column with no
            # default must be named by every insert.
            if "not null" in rest and "default" not in rest:
                tables[table]["not_null_no_default"].add(col)

        for d in re.finditer(
            r"drop column\s+(?:if exists\s+)?(\w+)", body, re.I
        ):
            col = d.group(1)
            if col in cols:
                cols.remove(col)
            tables[table]["unique"].discard(col)
            tables[table]["not_null_no_default"].discard(col)


# ------------------------------------------------------------------- checks


class Checker:
    def __init__(self) -> None:
        self.errors: list[str] = []
        self.notes: list[str] = []

    def err(self, msg: str) -> None:
        self.errors.append(msg)

    def note(self, msg: str) -> None:
        self.notes.append(msg)


def check_inserts(sql: str, tables: dict[str, dict], c: Checker) -> None:
    for m in re.finditer(r"insert into\s+(\w+)\s*\(([^;]*?)\)\s*values", sql, re.S | re.I):
        table, collist = m.group(1), m.group(2)
        if table not in tables:
            if "." in table or table in ("buckets",):
                continue
            c.err(f"INSERT into unknown table `{table}`")
            continue
        cols = [x.strip() for x in collist.replace("\n", " ").split(",") if x.strip()]
        known = set(tables[table]["columns"])
        for col in cols:
            if col not in known:
                c.err(f"INSERT into {table} names column `{col}` which does not exist")


def check_conflicts(sql: str, tables: dict[str, dict], c: Checker) -> None:
    for m in re.finditer(
        r"insert into\s+(\w+)\s*\(.*?on conflict\s*\(([^)]*)\)", sql, re.S | re.I
    ):
        table = m.group(1)
        target = ",".join(x.strip() for x in m.group(2).split(","))
        if table not in tables:
            continue
        if target not in tables[table]["unique"]:
            c.err(
                f"ON CONFLICT ({target}) on {table} has no matching unique/primary key "
                f"(available: {sorted(tables[table]['unique'])})"
            )


def check_conflict_updates(sql: str, tables: dict[str, dict], c: Checker) -> None:
    for m in re.finditer(
        r"insert into\s+(\w+)\s*\(.*?do update set(.*?)(?:returning|;)", sql, re.S | re.I
    ):
        table, body = m.group(1), m.group(2)
        if table not in tables:
            continue
        known = set(tables[table]["columns"])
        for a in re.finditer(r"(\w+)\s*=", body):
            col = a.group(1)
            if col in ("excluded",):
                continue
            if col not in known and f"{table}.{col}" not in body:
                if col not in known:
                    c.err(f"DO UPDATE SET on {table} assigns unknown column `{col}`")


def check_view_security(sql: str, c: Checker) -> None:
    """
    Every view in `public` must be created `with (security_invoker = true)`.

    A Postgres view runs with its OWNER's rights by default, and the owner is the
    table owner, who bypasses RLS. Views in `public` are exposed by PostgREST, so
    one view created without this flag hands every organisation's rows to any
    authenticated caller — around policies that are individually correct. It is a
    one-line omission with total tenancy bypass as its consequence and no
    symptom, which is precisely the shape of thing worth checking mechanically.
    """
    found = 0
    for m in re.finditer(
        r"create\s+(?:or replace\s+)?view\s+(\w+)([\s\S]{0,200}?)\bas\b", sql, re.I
    ):
        found += 1
        name, head = m.group(1), m.group(2)
        if not re.search(r"security_invoker\s*=\s*true", head, re.I):
            c.err(
                f"view `{name}` is not created `with (security_invoker = true)` — "
                f"it runs as the owner and bypasses RLS for every organisation"
            )
    c.note(f"{found} view(s) checked for security_invoker")


def check_rls(sql: str, tables: dict[str, dict], c: Checker) -> None:
    enabled = set(
        m.group(1)
        for m in re.finditer(r"alter table\s+(\w+)\s+enable row level security", sql, re.I)
    )
    policied = set(
        m.group(1)
        for m in re.finditer(r"create policy\s+(?:\w+|\"[^\"]+\")\s+on\s+(?:\w+\.)?(\w+)", sql, re.I)
    )
    for t in sorted(policied):
        if t in tables and t not in enabled:
            c.err(f"table `{t}` has policies but RLS is never enabled — policies are inert")
    for t in sorted(tables):
        if t not in enabled:
            c.err(f"table `{t}` never has RLS enabled and is readable by any authenticated user")
        elif t not in policied:
            c.note(f"table `{t}` has RLS enabled but no policy — it is fully closed")


def _object_literal_after(src: str, start: int) -> str | None:
    """Balanced-brace slice of the object literal beginning at `start`."""
    depth = 0
    for i in range(start, len(src)):
        if src[i] == "{":
            depth += 1
        elif src[i] == "}":
            depth -= 1
            if depth == 0:
                return src[start + 1 : i]
    return None


def payload_bodies(db_src: str) -> list[tuple[str, str]]:
    """
    (entity, object-literal-source) for every enqueue call.

    An earlier version of this function matched only inline object literals with
    a regex. `enqueue(db, 'capture', c.clientUuid, capturePayload(c))` passes a
    FUNCTION CALL instead, so the capture payload — the largest in the system —
    was silently skipped and the checker reported OK while a renamed key went
    unnoticed. Helper calls are now followed to their definition.
    """
    out: list[tuple[str, str]] = []
    for m in re.finditer(r"enqueue\(db,\s*'(\w+)',\s*[^,]+,\s*", db_src):
        entity = m.group(1)
        rest = db_src[m.end() :]
        if rest.lstrip().startswith("{"):
            body = _object_literal_after(db_src, m.end() + (len(rest) - len(rest.lstrip())))
            if body is not None:
                out.append((entity, body))
            continue
        call = re.match(r"(\w+)\(", rest)
        if not call:
            out.append((entity, ""))
            continue
        fn = call.group(1)
        d = re.search(rf"function {fn}\([^)]*\)[^{{]*{{", db_src)
        if not d:
            out.append((entity, ""))
            continue
        ret = db_src.find("return {", d.end())
        body = _object_literal_after(db_src, db_src.index("{", ret))
        out.append((entity, body or ""))
    return out


def check_client_payload_keys(c: Checker) -> None:
    """
    Every key the device puts in an outbox payload must be read by the matching
    server function. A typo here is invisible: the RPC just writes NULL.
    """
    db_src = open(os.path.join(APP, "db", "database.ts")).read()
    sql = strip_comments(read_all())

    seen: set[str] = set()
    for entity, body in payload_bodies(db_src):
        seen.add(entity)
        if not body:
            c.err(f"could not resolve the payload object for `{entity}` — check skipped")
            continue
        # The LAST definition, not the first. `create or replace function` means
        # a later migration supersedes an earlier one, and these functions have
        # been replaced once already — 20260728000006 rewrote all four conflict
        # clauses. Taking the first match would check a body that Postgres never
        # runs, and it would keep passing while the live version dropped a key,
        # which is the one thing this check exists to notice.
        bodies = re.findall(
            rf"create or replace function sync_{entity}\(p jsonb\)(.*?)\n\$\$;", sql, re.S
        )
        if not bodies:
            c.err(f"client enqueues `{entity}` but there is no sync_{entity}() function")
            continue
        read_keys = set(re.findall(r"p(?:->>?|->)\s*'(\w+)'", bodies[-1]))
        for k in re.findall(r"^\s*(\w+):", body, re.M):
            if k not in read_keys:
                c.err(f"sync_{entity}() never reads payload key `{k}` sent by the client")

    # Guard against the failure mode above recurring: if an entity stops being
    # covered at all, say so rather than silently passing.
    for entity in ("session", "capture", "annotation", "measurement"):
        if entity not in seen:
            c.err(f"no enqueue() call found for `{entity}` — payload check did not run for it")


def check_not_null_inserts(sql: str, tables: dict[str, dict], c: Checker) -> None:
    """
    A NOT NULL column with no default must be supplied by every INSERT that
    targets its table, or the write fails at runtime with an opaque error.
    """
    for tname, meta in tables.items():
        required = meta.get("not_null_no_default", set())
        if not required:
            continue
        for m in re.finditer(
            rf"insert into\s+{tname}\s*\(([^;]*?)\)\s*values", sql, re.S | re.I
        ):
            cols = {x.strip() for x in m.group(1).replace("\n", " ").split(",")}
            for col in sorted(required - cols):
                c.err(
                    f"INSERT into {tname} omits `{col}`, which is NOT NULL with no default"
                )


def check_storage_key_shape(c: Checker) -> None:
    """
    The RLS policy authorises from the first path segment, so the key layout in
    supabaseClient.ts must start with the organisation id.
    """
    src = open(os.path.join(APP, "sync", "supabaseClient.ts")).read()
    m = re.search(r"return `([^`]+)`;", src)
    if not m:
        c.err("could not find the storage key template in supabaseClient.ts")
        return
    tmpl = m.group(1)
    if not tmpl.startswith("${orgId}/"):
        c.err(
            f"storage key `{tmpl}` does not start with the org id, but the RLS policy "
            "authorises on (storage.foldername(name))[1]"
        )


def check_qc_matches_gate(c: Checker) -> None:
    """The export QC must not be looser than the gate the app enforces."""
    gate = open(os.path.join(APP, "quality", "qualityGate.ts")).read()
    exp = open(os.path.join(os.path.dirname(__file__), "export_coco.py")).read()

    def g(name: str) -> float | None:
        m = re.search(rf"{name}:\s*([\d.]+)", gate)
        return float(m.group(1)) if m else None

    def q(name: str) -> float | None:
        m = re.search(rf'"{name}":\s*([\d.]+)', exp)
        return float(m.group(1)) if m else None

    pairs = [
        ("blurReject", "blur_min", "ge"),
        ("highlightReject", "highlight_max", "le"),
        ("centreReject", "centre_min", "ge"),
    ]
    for gname, qname, direction in pairs:
        gv, qv = g(gname), q(qname)
        if gv is None or qv is None:
            c.err(f"could not compare {gname} with {qname}")
            continue
        if direction == "ge" and qv < gv:
            c.err(f"export QC {qname}={qv} is looser than the app gate {gname}={gv}")
        if direction == "le" and qv > gv:
            c.err(f"export QC {qname}={qv} is looser than the app gate {gname}={gv}")


def check_local_vs_server(tables: dict[str, dict], c: Checker) -> None:
    """
    The local SQLite outbox must order entities the same way the server foreign
    keys require, or a drain deadlocks on its own dependencies.
    """
    src = open(os.path.join(APP, "db", "localSchema.ts")).read()
    m = re.search(r"ENTITY_ORDER[^=]*=\s*\{(.*?)\}", src, re.S)
    if not m:
        c.err("ENTITY_ORDER not found in localSchema.ts")
        return
    order = {k: int(v) for k, v in re.findall(r"(\w+):\s*(\d+)", m.group(1))}
    required = [("session", "capture"), ("capture", "annotation"), ("annotation", "measurement")]
    for parent, child in required:
        if parent not in order or child not in order:
            c.err(f"ENTITY_ORDER missing `{parent}` or `{child}`")
        elif order[parent] >= order[child]:
            c.err(f"ENTITY_ORDER puts `{child}` before its parent `{parent}`")


def main() -> int:
    sql = strip_comments(read_all())
    tables = parse_tables(sql)
    c = Checker()

    print(f"parsed {len(tables)} tables: {', '.join(sorted(tables))}\n")

    check_inserts(sql, tables, c)
    check_conflicts(sql, tables, c)
    check_conflict_updates(sql, tables, c)
    check_not_null_inserts(sql, tables, c)
    check_rls(sql, tables, c)
    check_view_security(sql, c)
    check_client_payload_keys(c)
    check_storage_key_shape(c)
    check_qc_matches_gate(c)
    check_local_vs_server(tables, c)

    for n in c.notes:
        print(f"note   {n}")
    for e in c.errors:
        print(f"ERROR  {e}")

    print()
    if c.errors:
        print(f"FAILED — {len(c.errors)} problem(s)")
        return 1
    print("OK — schema, RPCs, client payloads and QC thresholds are consistent")
    print("(reminder: this is a static check; run `supabase db reset` to execute the SQL)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
