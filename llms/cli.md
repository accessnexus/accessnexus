# AccessNexus: CLI reference, config and seed

> Part of the agent reference. Read `../llms.txt` first: it has the rules, the workflow and the index of these files.

## CLI reference

`npx accessnexus <command> [flags]`; `npx accessnexus <command> --help` lists flags.

Flags on every command: `--json` (one JSON object on stdout, nothing else; colors off —
also for `help --json` and `<command> --help --json`),
`--verbose` (debug + stack traces; same as `DEBUG=accessnexus`), `--config <path>`.
Unknown flags and commands are errors (with a did-you-mean hint), never ignored.
Colors are disabled when stdout is not a TTY or `NO_COLOR` is set.

- `init` — scaffold AccessNexus in any Node project (Next.js app/pages, Vite with any framework,
  CRA, or a plain Node/other project): schema (template or imported from the DB),
  `accessnexus.config.ts`, SDK wrappers reusing an existing Supabase client, a `accessnexus` npm
  script, and a AccessNexus block in `AGENTS.md` (plus a pointer in `CLAUDE.md` if present).
  - **Flags:** `--yes`/`-y` (required without a TTY), `--src <dir>`, `--sdk <dir>` (default
    `<src>/lib/accessnexus`), `--prefix <name>`, `--db-url <url>`, `--no-introspect`, `--install`
    (install missing @supabase packages), `--force` (overwrite an existing schema), `--no-agents`.
  - **Re-running is safe:** an existing schema is kept (unless `--force`) and the AGENTS.md block is
    replaced in place. With `--yes` in a folder without `package.json` it creates a minimal one.
  - **RLS import (`--db-url`):** each policy is imported without ever granting more than the
    database did. Review the rules (comments name the source policy) and replace `policy.custom`
    with semantic builders where possible.
    - Policies for non-API roles (`TO service_role`) are skipped; `TO authenticated` adds the
      signed-in check; RESTRICTIVE policies are AND-ed in; anon-only policies become a TODO (denied).
    - An operation with no applicable policy becomes `policy.none()`.
    - A table whose RLS is off in the database gets an explicit `enableRLS: false` (with a comment)
      so `push` does not change it silently — remove it to lock the table.
  - **RLS over REST (no `--db-url`):** RLS cannot be read, so the imported tables have no policies.
    `push` turns RLS on for all of them, and a table whose RLS was off becomes deny-all until you
    add policies (or `enableRLS: false`).
  - **Tables and columns (`--db-url`):** exact column types (`numeric(10,2)`, enums as `enum(...)`,
    `text[]` / `int[]` / `uuid[]`), column defaults, composite primary keys (`compositePrimaryKey`),
    multi-column UNIQUE (as unique `indexes`), FKs to other schemas (`'auth.users.id'`) with their
    `ON DELETE`. Enum columns get AccessNexus's own enum type (`<table>_<column>_enum`).
  - **Functions (`--db-url`):** parameter defaults, volatility (`volatility`) and `SET` options
    (`set`, from `pg_proc.proconfig`).
    - Every imported function is re-created with `SET search_path = pg_catalog, public, pg_temp`. Each one
      whose search_path changes (another value such as `'public'`, or none) gets a `// NOTE:`
      comment and is listed in `hardenedFunctions` (`--json`) — check its body schema-qualifies
      anything outside `public`.
    - Functions returning `TABLE(...)`, `SETOF <imported table>` or `SETOF <type>` import fully as
      `returns: { table }` / `{ setof }`. One whose result (`record`, composite, OUT params) or an
      argument (composite type, typed `'json'`) rpc() cannot express is emitted signature-only WITH
      its real `args` (typed client, no SQL; its SQL stays in your migrations) — never an empty
      `rpc()` when the function has arguments.
  - **Function grants (`--db-url`):** follow the EFFECTIVE privilege in the source
    (`has_function_privilege`, PUBLIC counts).
    - A definer function anon could execute gets `allowAnon: true` + a `// NOTE:` and is listed in
      `anonExecutableFunctions` — show that list to the user: maintenance/admin functions exposed
      to anon need a deliberate keep/remove decision.
    - One authenticated could not execute is still granted to authenticated (rpc() cannot express
      it): `// NOTE:` + `authenticatedGrantedFunctions`.
  - **Triggers (`--db-url`):** user triggers become `trigger.custom` (timing, events, `FOR EACH`,
    `WHEN`, `SECURITY DEFINER`, `SET` options kept; `UPDATE OF cols` becomes a WHEN on those columns
    changing; trigger functions are always VOLATILE).
  - **Not importable:** left as a `// WARNING:` comment in the schema, never dropped silently:
    triggers with arguments, disabled, INSTEAD OF / TRUNCATE-only or non-plpgsql ones; array/other
    types with no AccessNexus equivalent (imported as `text`); generated columns; multi-column FKs.
  - **First push to the same database:** the originals are still there after `init`, so `push` refuses.
    - `FOREIGN_POLICIES` while a managed table has a policy not named `<prefix>_<table>_<op>`
      (Postgres ORs permissive policies, so the old ones would keep granting access). Once the
      imported rules are reviewed, ask the user, then `push --replace-foreign-policies` drops them
      in the push transaction.
    - `FOREIGN_TRIGGERS` because imported triggers are recreated as `<prefix>_<table>_<name>` and
      both would fire. Ask the user, then `push --replace-foreign-triggers`. It drops the triggers
      only, never their functions; `keptTriggerFunctions` lists each with its `pg_depend` dependents
      (`orphaned: true` = nothing depends on it; dropping it is a manual, reviewed step).
- `validate` — load + check the schema, write nothing. Flags: `--schema <path>`.
  `--against-db` (with `--url`/`--target`) also compiles everything push would run — raw
  `policy.custom`, `trigger.custom` bodies, RPC bodies, checks — in a rolled-back transaction;
  a rejection is an error `SQL_REJECTED` whose `path` is the schema item (`rpcs.<name>`,
  `<table>.triggers[<i>]`, `<table>.policies.<op>`).
- `simulate` — run the access tests (`accessnexus.access.ts`) against the schema WITHOUT a
  database and exit 1 when an expectation fails (`ACCESS_TESTS_FAILED`) or cannot be decided
  (`ACCESS_TESTS_UNDECIDED`); the report is still in the JSON. Flags: `--access <path>` (default
  `config.access` or `./accessnexus.access.ts`), `--schema <path>`, `--allow-undecided`,
  `--explain`. Validates the schema first. See `testing.md`.
- `generate` — write migrations, policies, triggers, RPCs and the SDK. Files that only differ
  in the `-- Generated at:` line are left untouched. `generate` and `diff` warn
  `NOT_NULL_COLUMN_ADDED` (in `warnings`) when a new migration adds a NOT NULL column without
  default to an existing table — push fails if it has rows (recipe in `multi-tenant.md`). Flags: `--schema`, `--output <dir>` (every
  output folder goes under `<dir>`, overriding the paths in `accessnexus.config.ts` — handy to
  preview into a scratch folder), `--sql-only`, `--sdk-only`, `--prefix <name>`.
- `diff` — what `generate` would change; writes nothing. Same flags + `--check` (exit 1 when
  anything is out of date). It compares the schema with the generated FILES, not the
  database; when a database URL is configured its result carries a `hint` pointing to
  `--against-db`.
- `diff --against-db` — live change plan: connects (same `--url`/`--db-url`/env/`--target`
  resolution as `push`), takes the push advisory lock without waiting (`PUSH_LOCKED` if a
  push is running), BEGINs, snapshots the catalog of everything the schema manages, applies
  exactly what `generate` + `push` would apply (the SQL the current schema generates, through
  the push code path), snapshots again and ROLLs BACK. Nothing persists — no objects, no
  `accessnexus_migrations` rows. Foreign policies/triggers are dropped in the plan only with
  `--replace-foreign-policies` / `--replace-foreign-triggers` (as in push); without them they
  are reported in `blockers`. `--allow-destructive` likewise. `--check` exits 1
  (`LIVE_DB_CHANGES`) when the database would change; a push Postgres would reject exits 1
  (`PUSH_WOULD_FAIL`) with `failed: { file, message, sqlState, line, statement }` and the
  PARTIAL plan (what applies before the failure: `wouldApply`, `changes`). A pending migration
  adding a NOT NULL column without default to a table with rows is reported before Postgres
  fails: blocker `NOT_NULL_ON_NON_EMPTY_TABLE` with `details: { table, column, rows }`.
- `push` — apply generated SQL in order migrations → rpcs → policies → triggers, tracked in
  `public.accessnexus_migrations`. The whole push (bookkeeping, foreign-policy drops and every
  file) runs in ONE transaction under an advisory lock: if anything fails, nothing from that
  push stays applied. (Exception: a migration that adds an enum value cannot use that value in
  the same push — Postgres forbids it inside a transaction; push the enum change first.) Re-running skips unchanged files and
  re-applies changed policy/trigger/RPC files; editing an applied migration is refused. Before
  touching the database it checks that the generated SQL matches the schema
  (`GENERATED_OUT_OF_DATE`) and that no pending migration destroys data
  (`DESTRUCTIVE_MIGRATION`), and that the role bypasses RLS when the SQL has SECURITY DEFINER
  helpers (`PUSH_ROLE_NO_BYPASSRLS`). It reads `pg_policies` for every table the schema
  manages and refuses (`FOREIGN_POLICIES`, nothing applied) while any policy there is not one
  AccessNexus generates (`<prefix>_<table>_<op>`); `--replace-foreign-policies` drops them in the
  same transaction. Same for triggers not named `<prefix>_<table>_...` (`FOREIGN_TRIGGERS`,
  `--replace-foreign-triggers`). Prints a notice instead of waiting silently when another
  push holds the lock. Flags: `--url <db-url>` (alias `--db-url`), `--dry-run` (lists files and
  destructive statements; when a database URL is set it also rehearses the push of the files
  on disk like `diff --against-db` and returns that plan as `livePlan` — nothing persists; go on only with
  `preflightStatus: 'passed'`: `not_verified` means the database was not checked, see `preflightError`),
  `--allow-destructive`, `--replace-foreign-policies`, `--replace-foreign-triggers`, `--seed` (also run the seed), `--allow-remote-seed`, `--output`,
  `--schema`, `--prefix`, `--adapter`, `--target`.
- `migration discard` — drop the NEWEST migration when the database never applied it
  (checks `public.accessnexus_migrations` through `--url`/`--target`/env; without a database
  only with `--force`) and restore the snapshot to the state before it (the snapshot keeps a
  history). It does NOT regenerate the migration (`regenerated: null`). Derived files (SDK,
  policies, triggers, RPCs): when the schema already matches the restored state they are
  rewritten (`refreshed: [paths]`); otherwise the ones that changed together with the
  discarded migration (recorded in the snapshot as `derivedChanged`) are listed in
  `stale: [paths]` with a `hint` — revert the schema and run `generate`.
  `migration amend` = discard + generate, and reports the file it wrote in `regenerated`
  (`null` when the schema matches the restored state). Refuses with
  `MIGRATION_ALREADY_APPLIED`; `MIGRATION_HISTORY_MISSING` for snapshots from < 0.4.1.
  Use them to replace a pending migration (e.g. NOT NULL → nullable) instead of editing it.
- `migration data <name>` — create `<migrations>/data/<timestamp>__<name>.sql`: a data
  migration YOU write (e.g. a backfill UPDATE). Push applies it once, in timestamp order with
  the schema migrations (so between the migration generated before it and the one after),
  inside the push transaction, recorded in `accessnexus_migrations` (immutable afterwards).
  Messages and plans name a migration `generate` has not written yet `<pending>__changes.sql`.
- `test-db up | down` — a disposable local `supabase/postgres` in Docker (`--port` 55433,
  `--name`, `--image`), prepared for RLS tests (GoTrue-like `auth.uid()`/`auth.jwt()`,
  `auth.users.email_confirmed_at`, `realtime.messages`); `up --push` also pushes the schema.
  Waits until connections are stable (the image restarts Postgres after its init). Prints the
  URL. `DOCKER_NOT_FOUND`, `TEST_DB_PORT_IN_USE` (pick another `--port`), `TEST_DB_START_FAILED`.
- `audit` — read-only access audit of a LIVE database; needs no schema file. Prints who can
  read/write each table (`anon`, `authenticated`) and the holes. Source: `--project-ref <ref>` with
  `SUPABASE_ACCESS_TOKEN` (mode A, Management API read-only endpoint, no DB password; also
  `SUPABASE_PROJECT_REF` env) or `--db-url` / `--url` (mode B, read-only transaction, catalog
  only; also `ACCESSNEXUS_DB_URL`, `SUPABASE_DB_URL`, `DATABASE_URL`). Flags win over env; both
  flags together are `INVALID_FLAG_VALUE`. No row data is read, nothing is written. Exit 0 when no
  critical finding, 1 on any critical (`AUDIT_CRITICAL_FINDINGS`; the report is still in the JSON).
  Scopes are heuristic: `unclassified` / `UNCLASSIFIED_POLICY` (severity `review`) means "verify by
  hand", never "safe". Scope `filtered` = every row matching a column filter (`is_active`,
  `status = 'published'`); for anon it is `ANON_READ_FILTERED` (medium), never safe; widening order
  none < own < tenant < filtered < all. `FORCE_RLS_MISSING` is `info` (not an API exposure; its `note` says to check SECURITY DEFINER functions/triggers/views owned by the table owner before enabling FORCE, and to test on staging first). `GRANTS_WITHOUT_POLICIES` notes: revoke only if nothing but the service role needs the grants. Text output
  groups a low/info finding on >= 4 tables into one entry (JSON keeps one per table) and orders
  critical, high, medium, review, low, info (functions with the same warning are grouped too).
  Beyond RLS it checks: (1) `SECURITY DEFINER` functions the API can call: `FUNCTION_NULL_BYPASS`
  (critical for anon: `IF key <> '...' THEN RAISE` passes with null; fix `ALTER FUNCTION ... STRICT`),
  `FUNCTION_HARDCODED_KEY`, `ANON_FUNCTION_WRITE|READ`, `AUTHENTICATED_FUNCTION_WRITE|READ` (touches data,
  never mentions auth.uid()/auth.jwt(); may be public on purpose: read how the app calls it and ask the
  user before a REVOKE); (2) `SENSITIVE_COLUMN_WRITABLE|REVIEW`: users can set role/plan/status columns on
  rows they may write (fix `trigger.lockColumns`); (3) `STORAGE_ANON_WRITE|READ`,
  `STORAGE_AUTHENTICATED_WRITE|READ`: a policy that only compares `bucket_id`. `coverage.notChecked` lists
  what was not looked at: never call a project safe without telling the user about it. `UNCLASSIFIED_POLICY` carries `expression`, `roles`, `functions` and
  `functionInfo` (catalog context for those functions: `securityDefiner`, `usesAuthUid`, body start; the
  policy stays unclassified, reviewing the body is manual; local output only, never in `--out` snapshots or
  telemetry). `col = (SELECT x FROM users WHERE users.auth_id = auth.uid())` is `own` (a membership-looking
  table stays `tenant`). Fix loop: `init --db-url` -> edit schema -> `generate` -> `push` -> `audit`.
  Mode C (black-box, `--project-url https://<ref>.supabase.co`, NOT the Postgres URL) checks what an
  anonymous visitor can read through the public API: lists tables from the OpenAPI root, then one
  `HEAD ...?select=*&limit=0` with `Prefer: count=exact` per table, so no row value is ever received;
  only the row count and column names are kept (`blackbox.exposed[]: { table, rows, columns }`).
  Required: `--i-own-this` (else `AUDIT_OWNERSHIP_REQUIRED`) and the anon key in `ACCESSNEXUS_ANON_KEY`
  or `--anon-key` (`AUDIT_ANON_KEY_MISSING`; service-role/`sb_secret_` keys are refused with
  `AUDIT_ANON_KEY_INVALID`; the key is never printed). Limits: `--rate <n>` req/s (default 5, max 20),
  `--request-timeout <ms>` (10000), `--max-requests <n>` (300, rest counted in `blackbox.skipped`).
  `--tables a,b` probes named tables when anon cannot read the OpenAPI root (`AUDIT_BLACKBOX_NO_SCHEMA`).
  Alone it is black-box only (`source: { mode: 'blackbox', host }`); with an explicit `--db-url` /
  `--url` / `--project-ref` it is merged into that audit. Each readable table becomes finding
  `EXPOSED_TO_VISITOR` (verified: `high` when a visitor sees rows, `medium` when the count is unknown; HTTP 200 with count 0 is NOT a finding, the anon matrix cell reads "none visible (0 rows; table may be empty)" and is never a proof of safety; 401/403/404 mean denied). Matrix rows get `anonProbe` / `anonExposed`; `blackbox.tables[]: { table, status: 'visible'|'none_visible'|'denied'|'error', rows }` lists every probe;
  `--out` snapshots stay catalog-only. Other codes: `AUDIT_BLACKBOX_UNREACHABLE`, `AUDIT_BLACKBOX_TIMEOUT`,
  `AUDIT_BLACKBOX_BAD_RESPONSE`. Black-box flags without `--project-url` are `INVALID_FLAG_VALUE`.
  Supabase-managed schemas (`auth`, `storage`, `realtime`, `extensions`, `graphql`, `graphql_public`, `vault`,
  `pgsodium`, `cron`, `net`, `supabase_*`, ...) are left out of the matrix and findings by default;
  `--include-system-schemas` audits them too. The JSON `schemas: { includeSystemSchemas, excluded: string[] }`
  lists what was left out, so the cut is never silent.
  `--out <file>` also writes a versioned access snapshot (`format: 'accessnexus-audit-snapshot'`,
  `formatVersion: 1`, sorted, no timestamp, no row data, no connection details), even when the audit
  exits 1; the JSON gets `snapshot: { path, formatVersion }`. `audit diff <base.json> <head.json>`
  compares two snapshots offline (no database): per table x role x read/write scope widened or
  narrowed, tables added/removed, RLS turned off, new/resolved findings. Exit 1
  (`AUDIT_ACCESS_WIDENED`, report in the JSON) when access was widened, RLS was turned off, a new table
  is exposed (`all`/`unclassified`) or a new critical finding appeared; `--allow-widening` keeps exit 0
  (`failed: false`, `widened`/`newCritical` still reported). Typical PR check: `audit --out base.json` on
  the base DB, `audit --out head.json` on the preview, `audit diff base.json head.json`.
  GitHub Action: `action.yml` in the repo root (`uses: accessnexus/accessnexus@<tag>`) does exactly that on a
  pull request and posts/updates one comment (marker `<!-- accessnexus-audit-diff -->`). Inputs: `base-db-url`,
  `head-db-url` (mode B) or `base-project-ref`, `head-project-ref`, `access-token` (mode A), `allow-widening`
  (default `false`), `comment` (default `true`), `github-token`, `version`; output `failed`. Needs
  `permissions: pull-requests: write`; secrets are not available on fork PRs. Human walkthrough:
  docs page `guide/audit`.
- Update notice — every command reports a newer version: `updateAvailable` in `--json`, stderr otherwise
  (once a day at a terminal, always for a security fix). One request a day to the npm registry
  (`npm_config_registry` if set), nothing about the project is sent, nothing is installed, and the exit code
  does not change. Off in CI and with `ACCESSNEXUS_NO_UPDATE_CHECK=1`, `NO_UPDATE_NOTIFIER=1` or `DO_NOT_TRACK=1`.
- `telemetry on|off|status` — opt-in anonymous usage measurement, OFF by default (never on in CI or
  without a TTY unless you turn it on). `on` writes the state file in the user config dir
  (`ACCESSNEXUS_CONFIG_DIR`, else `$XDG_CONFIG_HOME/accessnexus`, else `~/.config/accessnexus`) with a random
  install id; `off` forgets the id. `ACCESSNEXUS_TELEMETRY=1|0` overrides the state file; `DO_NOT_TRACK=1`
  always wins. Once opted in, events go to a built-in default https endpoint;
  `ACCESSNEXUS_TELEMETRY_URL` (http/https) overrides it, and an empty value or `off` disables sending entirely.
  Telemetry is never on without explicit opt-in, CI included. Only `audit` (and an `init` that follows it, via a local marker file) reports: `{ installId,
  version, command: 'audit'|'init', mode: 'A'|'B'|'C'|'B+C'|'A+C', findings: { <FINDING_ID>: count },
  initAfterAudit }`. Never paths, URLs, table names, tokens or row data. The sender has a 1.5 s timeout and
  never fails a command. JSON: `{ ok, command: 'telemetry', action, enabled, reason: 'do-not-track'|'env-off'|
  'env-on'|'state-on'|'default-off', source: 'do-not-track'|'env'|'state-file'|'default', stateFile,
  endpointConfigured, endpoint: 'default'|'custom'|'disabled' (never the URL), installId, configDir }`; `status` also adds `payloadExample` (illustrative values, not your
  data) and `payloadExampleNote`. `on`/`off` print a confirmation and the state file path, not the example.
- `seed` — upsert seed rows. Flags: `--seed <path>`, `--url` (alias `--db-url`), `--dry-run` (prints the SQL),
  `--allow-remote-seed`, `--schema`, `--prefix`, `--adapter`, `--target`.
- `help [command]`, `version` (also `--version`). With `--json` both print one object.

Database connections (`push`, `seed`, `diff --against-db`, `init --db-url`) give up after 10 s with
`DB_CONNECTION_FAILED` instead of hanging; set `ACCESSNEXUS_DB_CONNECT_TIMEOUT=<seconds>` to change it.

Exit codes: `0` success; `1` user-fixable (bad flag, missing file, schema error, missing DB
URL, unreachable DB, SQL rejected, stale output, destructive migration without
`--allow-destructive`, failed seed, failed or undecided access test); `2` internal error
(a AccessNexus bug — rerun with `--verbose` and report the stack).

## defineConfig

```ts
// accessnexus.config.ts — every field optional
import { defineConfig } from 'accessnexus';

export default defineConfig({
  schema: './accessnexus.schema.ts',
  seed: './accessnexus.seed.ts',
  access: './accessnexus.access.ts',    // access tests run by `simulate`
  output: {
    dir: './generated',                 // base for the folders below
    migrations: './supabase/migrations',
    sdk: './src/lib/accessnexus',           // where the app imports the client from
    functions: './supabase/functions',  // Edge Functions (default; deployed by the Supabase CLI)
  },
  naming: { policyPrefix: 'app' },      // policy names: <prefix>_<table>_<operation>
  generate: { sqlOnly: false, sdkOnly: false },
  adapterOptions: {
    dbUrlEnv: 'SUPABASE_DB_URL',        // env var push/seed read the DB URL from
    deterministic: true,                // omit the "Generated at" header line
    reactQuery: true,                   // also emit <sdk>/react-query.ts (TanStack Query v5)
    uuidGeneration: 'v7',               // time-ordered uuid PKs via public.accessnexus_uuidv7()
  },
  targets: {                            // push/seed --target <name>
    staging: { adapter: 'supabase', adapterOptions: { dbUrlEnv: 'STAGING_DB_URL' } },
  },
});
```

`uuidGeneration: 'v7'`: migrations define `public.accessnexus_uuidv7()` (RFC 9562 UUIDv7: 48-bit
millisecond timestamp, version 7, random tail) before the first table that uses it. EXECUTE is
revoked from `PUBLIC` and `anon` (so PostgREST does not expose it to anonymous callers) and
granted to `authenticated` and `service_role`; `anon` gets it only when a v7 table's insert
policy lets anonymous users write. There is no `uuid_generate_v7()`.

## defineSeed

```ts
// accessnexus.seed.ts — applied by `accessnexus seed` or `accessnexus push --seed` (never implicitly)
import { defineSeed } from 'accessnexus';
import schema from './accessnexus.schema.js';

export default defineSeed(schema, {
  profiles: [
    { id: '00000000-0000-0000-0000-000000000001', name: 'Admin' },
  ],
});
```

Database mode: `defineSeed<Database>({ table: [rows] })`. Rows whose columns reference
`auth.users.id` provision those users in `auth.users` (email confirmed) with a random,
unknowable password — set `ACCESSNEXUS_SEED_PASSWORD` to log in as them locally. Seeding a hosted
Supabase database (`*.supabase.co` / `*.supabase.com`) is refused without
`--allow-remote-seed`. Seeds upsert by primary key, so re-running is safe.
