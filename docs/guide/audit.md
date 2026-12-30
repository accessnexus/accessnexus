# Is your Supabase leaking?

Row Level Security is easy to get wrong and easy to forget. A table created in a hurry, a policy
pasted from a chat, an `ALL` grant nobody revisited: any of them can leave data readable or
writable by someone who should not have it. `npx accessnexus audit` answers one question about a
**live** database: *who can reach your data, and how?*

It needs no schema file, it is read-only, and it never reads row data.

## What it shows

```bash
npx accessnexus audit --project-ref <ref>     # needs SUPABASE_ACCESS_TOKEN
```

The output has two parts.

**The access matrix.** One row per table, with what `anon` (not logged in) and `authenticated`
(any logged-in user) can read and write. Each cell is a scope:

| Scope | Meaning |
| --- | --- |
| `none` | No access. A table with RLS on and no policy is deny-all. |
| `own` | Only rows the user owns (for example `user_id = auth.uid()`). |
| `tenant` | Rows of the organizations the user belongs to. |
| `filtered` | Every row matching a column filter (`is_active`, `status = 'published'`, `deleted_at IS NULL`). For `anon` it is still an exposure, never "safe". |
| `all` | Every row. For `anon`, that is the whole table, to anyone with the public key. |
| `unclassified` | A policy the audit could not understand. Verify it by hand. |

**The holes.** Findings with a severity. The command exits `1` when any exposure is critical, so it can
gate a deploy.

| What | Findings |
| --- | --- |
| Tables and policies | `RLS_DISABLED`, `ANON_WRITE_ALL`, `ANON_READ_ALL`, `ANON_READ_FILTERED`, `AUTHENTICATED_WRITE_ALL`, `GRANTS_WITHOUT_POLICIES`, `FORCE_RLS_MISSING`, `UNCLASSIFIED_POLICY` |
| Functions | `FUNCTION_NULL_BYPASS`, `FUNCTION_HARDCODED_KEY`, `ANON_FUNCTION_WRITE`, `ANON_FUNCTION_READ`, `AUTHENTICATED_FUNCTION_WRITE`, `AUTHENTICATED_FUNCTION_READ` |
| Columns | `SENSITIVE_COLUMN_WRITABLE`, `SENSITIVE_COLUMN_REVIEW` |
| Storage | `STORAGE_ANON_WRITE`, `STORAGE_AUTHENTICATED_WRITE`, `STORAGE_ANON_READ`, `STORAGE_AUTHENTICATED_READ` |

### Functions that bypass RLS

A `SECURITY DEFINER` function runs as its owner, so RLS does not apply inside it, and Supabase lets `anon`
call every function in `public` unless you revoke it. The audit reads each body as text and reports the ones
that touch data without looking at the caller (`auth.uid()`, `auth.jwt()`, or a function of yours that does).
Some are public on purpose, such as a booking form: check how the app calls a function before revoking it.

`FUNCTION_NULL_BYPASS` is critical. This check looks right and lets everyone in:

```sql
IF admin_key <> 'the-secret' THEN RAISE EXCEPTION 'denied'; END IF;
```

With `admin_key = null` the comparison is null, not true, so nothing is refused. `ALTER FUNCTION ... STRICT`
closes it. Better: check `auth.uid()` and a role instead of a shared key.

### Columns RLS does not protect

"Users edit their own profile" also lets them edit `role`, `is_admin`, `plan` or `subscription_status` in that
row, because RLS limits rows, not columns. The audit goes by column **name**, so it misses unusual names. Lock
the columns with [`trigger.lockColumns`](/api/trigger#lockcolumns) or with column grants.

### Storage policies

Policies on `storage.objects` are always checked. A policy that only compares `bucket_id` lets any signed-in
user replace or delete everyone's files, even when a stricter policy sits beside it: permissive policies are OR-ed.

Findings print worst first (critical, high, medium, review, low, info) under a one-line count by
severity. A low or info finding that repeats on four or more tables (typically `FORCE_RLS_MISSING`,
which is `info`: `anon` and `authenticated` are not table owners, so it is not an API exposure) prints
once with the table names, and so do functions that share the same warning; the `--json` output keeps one entry per table.

Some findings carry a `note` (JSON `note`, a `note:` line in text) with a caution to read before applying the one-line `fix`. Before enabling FORCE for `FORCE_RLS_MISSING`, check the SECURITY DEFINER functions, triggers and views owned by the table owner that read the table: they bypass RLS today and with FORCE may return empty results or fail. Test on a copy or staging first (AccessNexus-generated schemas already account for this). For `GRANTS_WITHOUT_POLICIES`, revoke only if nothing but the service role (backend) needs the grants; verify in the app code.

Other findings are listed one by one. An `UNCLASSIFIED_POLICY` finding shows the SQL
expression (whitespace collapsed, cut at about 300 characters), the policy roles and the custom
functions it calls, so you can review it without opening the database. For those functions the audit also
reads the catalog (`pg_proc`, no row data) and adds a line such as
`app_can_read(): SECURITY DEFINER, uses auth.uid()` or `get_x(): not found in the catalog (extension/built-in?)`,
plus `functionInfo` (with the first ~300 characters of the body) in `--json`. This is context only: the policy
stays `unclassified` and reviewing the body is still manual. These details stay in the local output; they
are never written to `--out` snapshots nor sent as telemetry.

Supabase-managed schemas (`auth`, `storage`, `realtime`, `extensions`, `graphql`, `vault`, `cron`, ...)
are left out by default so the report shows your own tables (Storage policies are the exception); the output and the JSON (`schemas.excluded`)
name what was skipped. Pass `--include-system-schemas` to audit them too.

## Three ways to look

| Mode | Flag | What it reads | Needs |
| --- | --- | --- | --- |
| A | `--project-ref <ref>` | The catalog, through the Supabase Management API read-only endpoint. | `SUPABASE_ACCESS_TOKEN`. No database password. |
| B | `--db-url <url>` | The catalog, in a read-only transaction. | A Postgres URL. Use a read-only role. |
| C | `--project-url <url> --i-own-this` | What an anonymous visitor can fetch through the public API: row **counts** and column **names**. | The anon key in `ACCESSNEXUS_ANON_KEY`. |

Modes A and B look at policies and grants from the inside. Mode C looks from the outside, the way
an attacker would, and confirms that a table is really reachable. It sends one `HEAD` request per
table with `Prefer: count=exact`, so no row value is ever received. It is rate limited and capped,
and it refuses a service-role key. It only runs when you pass `--i-own-this`: audit your own project.

Mode C can be combined with A or B. The result then holds both views, and an `EXPOSED_TO_VISITOR`
finding marks each table where a visitor can read at least one row. A table that answers
with 0 visible rows is not a finding, but it is not proof of safety either (RLS may be hiding rows, or
the table may be empty); the matrix shows it as "none visible".

## The fix cycle

`audit` finds the problem, and the rest of AccessNexus fixes it in code instead of in the dashboard:

```bash
npx accessnexus audit --project-ref <ref>   # 1. find the holes
npx accessnexus init --db-url "$DB_URL"     # 2. import the database as a schema (fail-closed)
# 3. edit accessnexus.schema.ts: replace the broad policies with policy.isOwner, belongsTo, ...
npx accessnexus generate                    # 4. regenerate migrations and RLS
npx accessnexus push                        # 5. apply them
npx accessnexus audit --project-ref <ref>   # 6. confirm the holes are gone
```

`init --db-url` imports policies fail-closed: roles it cannot map are kept restrictive, and it never
writes `policy.public()` for a policy that was not granted to `public`. With `--json`, `audit` also
prints a `remediation` block with these steps, so a coding agent can run the loop itself.

## Catch regressions in pull requests

Save a snapshot and compare two of them. A snapshot holds only scopes, notes and finding ids: no
row data and no connection details.

```bash
npx accessnexus audit --out base.json --db-url "$BASE_DB_URL"
npx accessnexus audit --out head.json --db-url "$HEAD_DB_URL"
npx accessnexus audit diff base.json head.json
```

`audit diff` works offline. It reports scopes that widened or narrowed, tables added or removed,
RLS turned off, and new or resolved findings. It exits `1` (`AUDIT_ACCESS_WIDENED`) when access was
widened, RLS was turned off, a new table is exposed or a new critical finding appeared. Pass
`--allow-widening` when the change is intended.

### GitHub Action

The repository ships a composite action that audits the base and head databases and posts the diff
as a comment on the pull request (updating it on every push). Point it at a **preview or branch
database** for the head: the audit reads what is deployed, not your schema file.

```yaml
name: access-diff
on: pull_request

permissions:
  contents: read
  pull-requests: write

jobs:
  access-diff:
    runs-on: ubuntu-latest
    steps:
      - uses: accessnexus/accessnexus@main # pin a tag or a commit in real use
        with:
          base-db-url: ${{ secrets.BASE_DB_URL }}
          head-db-url: ${{ secrets.PREVIEW_DB_URL }}
          # allow-widening: 'true'   # report, but do not fail
```

For mode A use `base-project-ref`, `head-project-ref` and `access-token` instead. Use read-only
credentials. Secrets reach the action only through `env`, and the comment contains table names,
scopes and finding ids, never row data. Inputs: `base-db-url`, `head-db-url`, `base-project-ref`,
`head-project-ref`, `access-token`, `allow-widening`, `comment`, `github-token`, `version`.

On pull requests from forks, repository secrets are not available: run this check only for branches
of the same repository.

## What the audit does not promise

- **The scopes are heuristic.** The audit reads policy expressions as text and classifies the common
  shapes (`auth.uid()` ownership, membership subqueries, role checks). It does not execute your
  policies, so it can over- or under-estimate. A `role` check, for example, is reported as `all` for
  `authenticated`, an upper bound.
- **Ownership through a lookup.** `user_id = (SELECT id FROM users WHERE auth_id = auth.uid())` (optionally
  with simple column filters and `AND user_id IS NOT NULL`) counts as `own`; with `OR`, functions, joins,
  negation or a membership-looking table it does not (the latter is `tenant`).
- **Unclassified is never safe.** Anything it does not recognize (negations, unusual functions,
  complex joins) is reported as `unclassified` and as a `review` finding. It fails closed.
- **It says what it did not check.** Every report ends with "Not checked by this audit", also in `--json` as
  `coverage.notChecked`: views, whether a function that mentions `auth.uid()` really checks it, whether a
  bucket is public, Edge Functions and the app code.
- **A clean audit is not a proof.** Function bodies are read as text, not executed. For real guarantees on your own rules, write
  [RLS tests](/guide/testing).
- **Mode C sees only what `anon` can see.** It says nothing about logged-in users.
- The Management API endpoint used by mode A is in beta.

See the [`audit` command reference](/api/cli#audit) for every flag and the JSON shape, and
[Errors](/api/errors) for the `AUDIT_*` codes.
