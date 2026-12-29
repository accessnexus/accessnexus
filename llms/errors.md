# AccessNexus: Error codes and fixes

> Part of the agent reference. Read `../llms.txt` first: it has the rules, the workflow and the index of these files.

## Troubleshooting by error code

- `SCHEMA_NOT_FOUND` — no schema at the path: create `accessnexus.schema.ts`
  (`npx accessnexus init --yes`), pass `--schema`, or set `schema` in `accessnexus.config.ts`.
- `SCHEMA_NO_DEFAULT_EXPORT` — end the file with `export default defineSchema({...})`.
- `SCHEMA_INVALID` — a builder rejected the definition (bad identifier, unknown reference,
  unknown role in definePermissions); the message names the table/field.
- `SCHEMA_VALIDATION_FAILED` — see `issues[]`; fix each `path` as its `hint` says. Common
  codes: `UNKNOWN_COLUMN`, `UNKNOWN_TABLE`, `UNKNOWN_COLUMN_TYPE`, `OWNER_COLUMN_NOT_UUID`,
  `INVALID_POLICY_RULE` (wrote `'public'` instead of `policy.public()`),
  `UNKNOWN_POLICY_OPERATION` (`read`/`create` used as policy keys; `all` is valid),
  `INVALID_RPC_RETURNS` (`returns` not a type, `'void'`, `{ table }` or `{ setof }`), `EMPTY_COMBINATOR`,
  `MISSING_COLUMNS`, `AUDIT_TABLE_MISMATCH`, `RPC_IN_TABLES`, `INVALID_TRIGGER`,
  `RPC_VOLATILITY_CONFLICT` (`immutable` contradicts `volatility`: keep only `volatility`),
  `INVALID_FUNCTION_SET` (a `set` key that is not a GUC name, or a non-string value),
  `INVALID_REFERENCE`, `INVALID_IDENTIFIER`, `RESERVED_IDENTIFIER` (rename `order` → `orders`),
  `INVALID_PRIMARY_KEY` (`compositePrimaryKey` with fewer than two columns, together with
  `primaryKey`, or with `softDelete`),
  `UNKNOWN_TABLE_KEY` (typo such as `polices:`, or tables nested under a `tables:` key —
  pass them directly to `defineSchema`), `INVALID_ENUM_VALUE` (a `belongsTo` `where` value
  that is not in the membership column's enum, e.g. a misspelled role).
  `INVALID_DEFAULT` (`default` is raw SQL: write `"'todo'"`, not `'todo'`),
  `INVALID_ON_DELETE` (unknown action, no foreign key, or `'set null'` on a NOT NULL column),
  `CASCADE_INTO_SOFT_DELETE` (use `'restrict'`), `DUPLICATE_TRIGGER` (two triggers get the
  same generated name: give each its own short `name`; never remove a `sameTenant` /
  `memberOfTenant` guard to silence it), `BELONGS_TO_PROFILE_WRITABLE` (use
  `through`, or make `profiles.<col>` server-written only), `RLS_DISABLED_WITH_POLICIES`
  (remove `enableRLS: false`).
  Warnings: `NO_POLICIES` (table is deny-all for the API — add policies if the client uses
  it), `RLS_DISABLED` (`enableRLS: false`: the table is open to the anon key),
  `TENANT_PARENT_UNCHECKED` (add the same-tenant guard trigger), `NO_PRIMARY_KEY`, `UNWRAPPED_AUTH_CALL` (bare `auth.uid()` in a
  custom policy or an RPC body), `PUBLIC_WRITE` (insert/update/delete open to anonymous
  visitors through `policy.public()`), `USER_ROW_INSERT_OPEN` (use `policy.isOwner('id')`),
  `AUDIT_INSERT_OPEN`, `GLOBAL_ROLE_IN_TENANT_TABLE`, `SCHEMA_EMPTY`.
  Realtime: errors `INVALID_REALTIME` (`realtime` must be true/false/{ replicaIdentity }),
  `INVALID_CHANNEL` (bad topic, unknown option, `table` without `{param}` or with a composite
  key, a `{placeholder}` that is not the topic parameter), `CHANNEL_RULE_NOT_SUPPORTED` (row
  rule in a channel: use `table` or `policy.custom`); warnings `REALTIME_NOT_READABLE` (published
  table without select policy: nobody receives), `REALTIME_RLS_DISABLED` (everyone receives
  every row), `REALTIME_REPLICA_FULL_WITH_RLS`, `CHANNEL_TABLE_NOT_READABLE` (nobody can
  join), `CHANNEL_PUBLIC_SEND`, `CHANNEL_CLOSED` (no rule).
  Edge Functions: errors `INVALID_EDGE_FUNCTION` (name, unknown option, bad `auth`, `input`/`output`
  shape, two names with the same camelCase), `TABLE_NAME_CLASH` (a table named `functions` or
  `channels` next to declared functions/channels); field types are `UNKNOWN_COLUMN_TYPE`; warning
  `EDGE_FUNCTION_PUBLIC` (`auth` accepts `'none'`).
- `SCHEMA_LOAD_FAILED` / `CONFIG_LOAD_FAILED` / `SEED_LOAD_FAILED` — the file threw while
  running or imports a package that is not installed; fix the named file/import.
- `MODULE_SYNTAX_ERROR` — TypeScript/syntax error at the location shown. `TS_LOADER_MISSING`
  — esbuild (a accessnexus dependency) is missing: reinstall with `npm install -D accessnexus`.
- `CONFIG_NOT_FOUND` / `CONFIG_INVALID` — fix `--config` or the config's default export.
- `UNKNOWN_COMMAND`, `UNKNOWN_FLAG`, `MISSING_FLAG_VALUE`, `INVALID_FLAG_VALUE`,
  `UNEXPECTED_ARGUMENT`, `INVALID_FLAGS` — follow the hint / `--help`.
- `GENERATED_OUT_OF_DATE` — `diff --check` or `push` found generated files that do not match
  the schema: run `generate` (review `diff`), then retry.
- `DESTRUCTIVE_MIGRATION` — a pending migration drops a table/column or changes a column
  type. Nothing was applied. If it is a rename, rename in the schema; otherwise confirm with
  the user (and a backup) before `push --allow-destructive`.
- `NOTHING_TO_PUSH` — run `generate` first (or fix `--output`).
- `DB_URL_MISSING` — pass `--url` or set `SUPABASE_DB_URL` (or `ACCESSNEXUS_DB_URL`/`DATABASE_URL`).
- `PG_DRIVER_MISSING` — `push`, `seed` and `init --db-url` need it: `npm install -D pg`.
- `PUSH_ROLE_NO_BYPASSRLS` — the connected role does not bypass RLS, which the generated
  SECURITY DEFINER helpers need. Nothing was applied. Connect as `postgres` (Supabase
  Session pooler string) or `ALTER ROLE <role> BYPASSRLS` as a superuser.
- `SEED_REMOTE_BLOCKED` — seeding a hosted Supabase project; use a local database or pass
  `--allow-remote-seed` if the project is disposable.
- `DB_CONNECTION_FAILED` — wrong URL/password/network; for Supabase use the Session pooler
  string; local databases may need `?sslmode=disable`. A host that never answers fails after
  10 s (`ACCESSNEXUS_DB_CONNECT_TIMEOUT=<seconds>`).
- `FOREIGN_POLICIES` — a table the schema manages has RLS policies AccessNexus did not
  generate (listed in the message and `foreignPolicies`). Nothing was applied. Permissive
  policies OR together, so they would keep granting access. Port any rule still needed into
  the schema, ask the user, then `push --replace-foreign-policies` (drops them in the push
  transaction).
- `FOREIGN_TRIGGERS` — a table the schema manages has triggers AccessNexus did not generate
  (`foreignTriggers`). Nothing was applied. They would fire next to the generated ones (after
  `init --db-url`, the imported copy and the original both run). Port what is still needed
  (`trigger.custom`), ask the user, then `push --replace-foreign-triggers`.
- `PUSH_FAILED` — Postgres rejected a file (message has the SQL error; `failed` names it). The
  whole push was rolled back: nothing from it is applied (`applied` is `[]`, `rolledBack` lists
  the files that had run). Fix the schema, `generate`, `push` again.
- `PUSH_WOULD_FAIL` — `diff --against-db` rehearsed the push and Postgres rejected a file
  (`failed.file`, `failed.line`, `failed.statement`, `failed.message`, `failed.sqlState`; the
  partial plan shows what applied before it). Nothing was persisted. Fix the schema (or the
  database state) and plan again.
- `NOT_NULL_ON_NON_EMPTY_TABLE` — a pending migration adds a NOT NULL column without default to
  a table with rows (`details.rows`): nullable → data migration backfill → NOT NULL (recipe
  "Required column on a table with data"); `migration discard` replaces an unpushed migration.
- `MIGRATION_ALREADY_APPLIED` — `migration discard` refused: the database applied it; generate
  a new `__changes` migration instead. `MIGRATION_DISCARD_NEEDS_DB` — pass `--url`/`--target`
  (or `--force` if no environment ever applied it). `MIGRATION_HISTORY_MISSING` — the snapshot
  predates the history (< 0.4.1). `NO_MIGRATION_TO_DISCARD` — run `generate` first.
- `AUDIT_OWNERSHIP_REQUIRED` / `AUDIT_ANON_KEY_MISSING` / `AUDIT_ANON_KEY_INVALID` /
  `AUDIT_BLACKBOX_NO_SCHEMA` / `AUDIT_BLACKBOX_UNREACHABLE` / `AUDIT_BLACKBOX_TIMEOUT` /
  `AUDIT_BLACKBOX_BAD_RESPONSE` — `audit` mode C (black-box); see the `audit` command.
- `AUDIT_SOURCE_MISSING` — `audit` found no way to read the database: set `SUPABASE_ACCESS_TOKEN` +
  `--project-ref`, or pass `--db-url`. `AUDIT_CRITICAL_FINDINGS` — exit 1, at least one critical
  exposure; read `findings` and follow `remediation`. `AUDIT_QUERY_FAILED` — the catalog query
  failed (role cannot read pg_catalog). `AUDIT_API_TOKEN_MISSING` / `AUDIT_API_UNAUTHORIZED` /
  `AUDIT_API_FORBIDDEN` / `AUDIT_API_NOT_FOUND` / `AUDIT_API_RATE_LIMITED` (about 120 req/min) /
  `AUDIT_API_UNREACHABLE` / `AUDIT_API_BAD_RESPONSE` / `AUDIT_API_ERROR` — Management API
  failures (mode A, endpoint is beta); fall back to `--db-url`.
- `AUDIT_ACCESS_WIDENED` — `audit diff` exit 1: access widened / RLS turned off / exposed new table /
  new critical finding; read `scopeChanges`, `newFindings`. `AUDIT_SNAPSHOT_INVALID` — a diff input is
  unreadable, not JSON, or not an `audit --out` snapshot of a supported `formatVersion`.
  `AUDIT_OUT_WRITE_FAILED` — `audit --out` could not write the file. `MISSING_ARGUMENT` — `audit diff`
  needs both files.
- `TELEMETRY_STATE_WRITE_FAILED` — `telemetry on|off` could not write the user config dir; set
  `ACCESSNEXUS_CONFIG_DIR`. `MISSING_ARGUMENT` / `UNKNOWN_COMMAND` — `telemetry` needs `on`, `off` or `status`.
- `DOCKER_NOT_FOUND` / `TEST_DB_PORT_IN_USE` / `TEST_DB_START_FAILED` — `test-db` needs Docker,
  a free `--port` (default 55433) and container `--name`; see `docker logs <name>`.
- `SQL_REJECTED` (validate --against-db issue) — Postgres rejected the SQL generated for
  `path`; fix that policy.custom / trigger.custom / rpc body / check.
- `UNKNOWN_ENUM` — `'enum:<name>'` without `defineSchema(..., { enums: [defineEnum(...)] })`.
- `LIVE_DB_CHANGES` — `diff --against-db --check` found that push would change the database;
  the plan (`changes`, `riskyChanges`) is in the result.
- `PUSH_LOCKED` — the live plan does not wait for a running push; retry when it finishes.
- `MIGRATION_DRIFT` — an applied migration file was edited: restore it, change the schema,
  `generate` a new `__changes` migration.
- `ACCESS_TESTS_FAILED` — `simulate`: an access test expected `deny` and the schema allows (a
  leak), or the reverse. `results[]` with `pass: false` say which rule decided (`reason`,
  `trace`). Fix the policy; change the expectation only if the user confirms it was wrong.
  `ACCESS_TESTS_UNDECIDED` — a rule could not be evaluated without a database: set the column
  the `reason` names in `row`, or pass `--allow-undecided` and test that rule with
  `accessnexus/testing`. `ACCESS_TESTS_NOT_FOUND` — create `accessnexus.access.ts` (or `--access`,
  `config.access`). `ACCESS_TESTS_INVALID` — `issues[]` list each problem with its `path`
  (`ACCESS_UNKNOWN_TABLE`, `ACCESS_UNKNOWN_COLUMN`, `ACCESS_UNKNOWN_USER`, `ACCESS_TEST_INVALID`).
  `ACCESS_TESTS_LOAD_FAILED` — the file threw while loading.
- `SEED_NOT_FOUND` / `SEED_EMPTY` / `SEED_FAILED` — create/fix `accessnexus.seed.ts`; seed after
  push. With `push --seed`, the SQL was already pushed when the seed fails.
- `ADAPTER_NOT_FOUND` / `ADAPTER_AMBIGUOUS` / `ADAPTER_UNSUPPORTED` / `TARGET_NOT_FOUND` —
  only the `supabase` adapter exists. `TARGET_INVALID` — the named entry in
  `config.targets` has no `adapter`; add `adapter: 'supabase'` to it.
- `INIT_NOT_INTERACTIVE` — add `--yes`. `INIT_NEEDS_INPUT` — pass the flag named in the hint.
  `INIT_DETECT_FAILED` — run init in the project root (the folder with package.json), or
  create one (`npm init -y`, or `init --yes` creates a minimal one).
- `INTERNAL_ERROR` (exit 2) — a AccessNexus bug: rerun with `--verbose`, report the stack.
