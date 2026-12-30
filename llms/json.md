# AccessNexus: --json result types

> The TypeScript shape of what each `npx accessnexus <command> --json` prints. Part of
> the agent reference: read `../llms.txt` first.

Every result has `ok`, `command` and `version`. Failures add `error` (and keep any partial
result fields, e.g. `issues`, `applied`). Any result can also have `updateAvailable`.

```ts
export interface UpdateAvailable { // absent when up to date, when the check is off, or when npm did not answer
  current: string; latest: string;
  security: boolean;  // the installed version is older than one that fixed a security problem
  command: string;    // e.g. 'pnpm add -D accessnexus@latest' (from the project's lockfile): ask the user first
  changelog: string;  // URL
  message: string;
}

export interface SchemaIssue {
  severity: 'error' | 'warning';
  code: string;   // e.g. 'UNKNOWN_COLUMN'
  path: string;   // e.g. 'posts.policies.update'
  message: string;
  hint?: string;  // how to fix it
}

export interface ErrorResult {
  ok: false;
  command: string;
  version: string;
  error: { code: string; message: string; hint?: string; stack?: string /* --verbose */ };
  issues?: SchemaIssue[]; // SCHEMA_VALIDATION_FAILED
}

export interface SimulateResult {
  ok: boolean; // false for ACCESS_TESTS_FAILED / ACCESS_TESTS_UNDECIDED (the fields below are still present)
  command: 'simulate'; version: string;
  schemaPath: string; accessPath: string;
  summary: { total: number; passed: number; failed: number; undecided: number };
  results: Array<{
    name: string; // the test's name, or '<as> can|cannot <op> <table>'
    as: string;   // 'anon' or a key of users (a test with an array in `as` gives one result per user)
    op: 'select' | 'insert' | 'update' | 'delete'; table: string;
    expect: 'allow' | 'deny';
    actual: 'allow' | 'deny' | 'undecided'; // undecided: needs a database, nothing was proven
    pass: boolean;                          // actual === expect
    denial?: 'error' | 'no_rows';           // for deny: error 42501, or zero rows without an error
    reason: string;   // the clause and rule that decided, e.g. "select USING is false: isOwner('owner_id'): ..."
    trace: string[];  // every clause evaluated and its rule tree, as indented text
    notes: string[];  // caveats, e.g. triggers on the table that are not simulated
  }>;
  untested: string[]; // '<table>.<op>' policies no test exercises
}

export interface AuditResult {
  ok: boolean; // false only for AUDIT_CRITICAL_FINDINGS (the fields below are still present)
  command: 'audit'; version: string;
  source: { mode: 'db'; database: string /* password redacted */ } | { mode: 'api'; projectRef: string } | { mode: 'blackbox'; host: string };
  blackbox?: { host: string; probed: number; requests: number; skipped: number; denied: number; errors: number; tables: { table: string; status: string; rows: number | null }[]; exposed: { table: string; rows: number | null; columns: string[] }[] }; // mode C
  precision: 'heuristic';
  schemas: { includeSystemSchemas: boolean; excluded: string[] /* Supabase-managed schemas left out, e.g. ['auth','storage'] */ };
  summary: { tables: number; findings: number; bySeverity: Record<'critical' | 'high' | 'medium' | 'low' | 'review' | 'info', number> };
  matrix: Array<{
    table: string; // 'public.invoices'
    anon: { read: 'none' | 'own' | 'tenant' | 'filtered' | 'all' | 'unclassified'; write: 'none' | 'own' | 'tenant' | 'filtered' | 'all' | 'unclassified' };
    authenticated: { read: 'none' | 'own' | 'tenant' | 'filtered' | 'all' | 'unclassified'; write: 'none' | 'own' | 'tenant' | 'filtered' | 'all' | 'unclassified' };
    notes: string[];
  }>;
  // table: 'public.t', a function 'public.f(p_id uuid)' or 'storage.objects (bucket b)'. columns: SENSITIVE_COLUMN_* only
  findings: Array<{ id: string; severity: string; table: string; columns?: string[]; message: string; remediation: string; note?: string /* caution before applying remediation: FORCE_RLS_MISSING, GRANTS_WITHOUT_POLICIES */; expression?: string /* UNCLASSIFIED_POLICY: SQL, whitespace collapsed, ~300 chars max */; roles?: string[]; functions?: string[] /* custom functions called */; functionInfo?: Array<{ name: string; found: boolean /* false: not in public/user schemas (extension/built-in?) */; securityDefiner: boolean | null; usesAuthUid: boolean | null; definition: string | null /* body start, ~300 chars */ }> /* UNCLASSIFIED_POLICY: read-only pg_proc context */ }>;
  coverage: { checked: string[]; notChecked: string[] }; // never report a project as safe without reading notChecked
  remediation: { steps: Array<{ step: number; command: string; description: string }>; notes: string[] };
}

export interface AuditDiffResult {
  ok: boolean; // false only for AUDIT_ACCESS_WIDENED (the fields below are still present)
  command: 'audit'; version: string; base: string; head: string;
  failed: boolean; widened: boolean; newCritical: number;
  summary: { tablesAdded: number; tablesRemoved: number; widened: number; narrowed: number; rlsDisabled: number; newFindings: number; resolvedFindings: number };
  scopeChanges: Array<{ table: string; role: 'anon' | 'authenticated'; operation: 'read' | 'write'; from: string; to: string; change: 'widened' | 'narrowed' }>;
  tablesAdded: Array<{ table: string; exposed: boolean }>; tablesRemoved: string[]; rlsDisabled: string[];
  newFindings: Array<{ id: string; severity: string; table: string }>; resolvedFindings: Array<{ id: string; severity: string; table: string }>;
}

export interface ValidateResult {
  ok: true; command: 'validate'; version: string;
  schemaPath: string;
  mode: 'manual' | 'database';
  tables: Array<{ name: string; columns: number; primaryKey: string | null; rls: boolean; policies: string[]; triggers: Array<{ kind: string; name: string | null }>; realtime: boolean | null }>;
  rpcs: string[];
  channels: string[];
  functions: string[];
  issues: SchemaIssue[]; // warnings only (errors make ok=false); with --against-db a rejection is SQL_REJECTED
  summary: { errors: number; warnings: number };
}

export interface DestructiveStatement {
  file: string;   // migration file
  line: number;
  kind: 'drop_table' | 'drop_column' | 'alter_column_type' | 'drop_type' | 'truncate';
  sql: string;
}

export interface GenerateResult {
  ok: true; command: 'generate'; version: string;
  schemaPath: string;
  mode: 'manual' | 'database';
  files: Array<{ path: string; category: 'migrations' | 'policies' | 'triggers' | 'rpcs' | 'sdk' | 'functions'; status: 'created' | 'updated' | 'unchanged' }>;
  destructive: DestructiveStatement[]; // in migrations written by this run
  summary: { created: number; updated: number; unchanged: number; files: number; tables: number };
  warnings: SchemaIssue[];
}

export interface DiffResult {
  ok: boolean; // false only with --check and pending changes (error.code GENERATED_OUT_OF_DATE)
  command: 'diff'; version: string;
  schemaPath: string;
  changed: boolean;
  destructive: DestructiveStatement[]; // in migrations generate would write
  summary: { added: number; modified: number; removed: number; renamed: number };
  changes: Array<{ path: string; status: 'added' | 'modified' | 'removed'; diff: string }>;
  warnings: SchemaIssue[];
  hint?: string; // set when a database URL is configured: use `diff --against-db` for the live plan
}

export type PlanKind = 'table' | 'column' | 'constraint' | 'index' | 'rls' | 'policy' | 'trigger' | 'function' | 'grant';

export interface PlanChange {
  kind: PlanKind;
  // 'public.notes' (table, rls) | 'public.notes.body' (column) | 'public.notes.<policy|trigger|constraint>'
  // | 'public.<index>' | 'public.fn(uuid, text)' (function) | 'table public.notes' / 'function public.fn()' (grant)
  object: string;
  change: 'added' | 'removed' | 'modified' | 'renamed'; // renamed: an index under a new name (before.name → after.name), same definition
  before?: Record<string, unknown>; // normalized catalog properties (absent when added)
  after?: Record<string, unknown>;  // (absent when removed)
  fields?: string[];                // modified: the properties that differ
  // properties per kind:
  //   column:     { type, notNull, default, identity, generated }   (type via format_type, default via pg_get_expr)
  //   constraint: { type, definition }    index: { table, definition }    rls: { enabled, forced }
  //   policy:     { command, permissive, roles: string[], using, withCheck }
  //   trigger:    { timing, events: string[], level, when, function, enabled }
  //   function:   { returns, language, volatility, securityDefiner, strict, config: string[], bodyHash, definition }
  //               ('definition' = pg_get_functiondef, shown but not compared; a body change shows as 'bodyHash')
  //   grant:      { privileges: string[], effective: string[] }
  //               privileges = literal ACL, e.g. 'anon=EXECUTE', 'PUBLIC=EXECUTE', 'authenticated=SELECT*' (* = WITH GRANT OPTION)
  //               effective  = what PUBLIC / anon / authenticated can really do (has_*_privilege), e.g. 'anon=EXECUTE'
  notes?: string[]; // grants: access path per role, e.g. 'anon EXECUTE: via PUBLIC → direct grant (no change in access)'
}

export interface RiskyChange {
  code: 'table_dropped' | 'column_dropped' | 'column_type_changed' | 'column_default_removed'
    | 'column_nullability_relaxed' | 'column_nullability_tightened' // existing nulls fail; old clients writing null break
    | 'rls_disabled' | 'policy_dropped' | 'policy_roles_widened'
    | 'policy_permissive_changed' | 'trigger_dropped' | 'function_dropped'
    | 'function_volatility_changed' | 'function_config_changed' | 'function_security_changed'
    | 'function_result_changed' // an RPC's result type/columns change: callers reading the old shape break
    | 'grant_widened'   // PUBLIC/anon/authenticated gains EFFECTIVE access on an existing object
    | 'grant_narrowed'; // ... loses it (PUBLIC losing what anon and authenticated both keep is not flagged)
  kind: PlanKind; object: string;
  message: string; // e.g. 'function public.f() STABLE → VOLATILE'
}

export interface LivePlan {
  database: string;              // redacted URL
  wouldApply: string[];          // files push would execute; with `failed`: those applied before the failure
  skipped: Array<{ path: string; reason: 'already_applied' | 'checksum_normalized' }>;
  droppedPolicies: ForeignPolicy[];   // only with --replace-foreign-policies
  droppedTriggers: ForeignTrigger[];  // only with --replace-foreign-triggers
  keptTriggerFunctions: KeptTriggerFunction[]; // functions of the dropped triggers: never dropped
  foreignPolicies: ForeignPolicy[];
  foreignTriggers: ForeignTrigger[];
  blockers: Array<{ code: string; message: string; hint?: string; details?: Record<string, unknown> }>; // refusals the real push would stop at
  // (FOREIGN_POLICIES, FOREIGN_TRIGGERS, DESTRUCTIVE_MIGRATION, PUSH_ROLE_NO_BYPASSRLS,
  //  NOT_NULL_ON_NON_EMPTY_TABLE with details { table, column, rows }): the push would apply nothing
  failed: null | {
    file: string | null; code: string; message: string; sqlState: string | null;
    line: number | null; statement: string | null; // the statement Postgres rejected (1-based line in file)
  }; // push would fail; `changes` then hold the partial plan up to it
  changed: boolean;
  summary: { added: number; modified: number; removed: number; renamed: number };
  changes: PlanChange[];
  riskyChanges: RiskyChange[];
  persisted: false;              // always: the rehearsal is rolled back
}

export interface DiffAgainstDbResult extends LivePlan {
  ok: boolean; // false with --check and changes (LIVE_DB_CHANGES) or when the push would fail (PUSH_WOULD_FAIL)
  command: 'diff'; version: string;
  schemaPath: string;
  againstDb: true;
  adapter: string; target: string | null;
  generatedUpToDate: boolean; // false: plan is from the schema; run generate before push
  warnings: SchemaIssue[];
}

export interface PushResult {
  ok: true; command: 'push'; version: string;
  dryRun: boolean;
  adapter: string;
  target: string | null;
  plan: Array<{ category: string; files: string[] }>;
  destructive?: DestructiveStatement[]; // --dry-run: in all migration files
  foreignPolicies?: ForeignPolicy[] | null; // --dry-run: null when no database URL (not checked)
  foreignTriggers?: ForeignTrigger[] | null; // --dry-run: { schema, table, trigger, function }
  preflightStatus?: 'passed' | 'blocked' | 'not_verified'; // --dry-run: not_verified = no database URL, or the rehearsal could not run (see preflightError)
  preflightError?: { code: string; message: string; hint?: string } | null; // --dry-run: why the rehearsal could not run, e.g. DB_CONNECTION_FAILED, PUSH_LOCKED
  wouldRefuse?: boolean; // --dry-run: preflightStatus !== 'passed' (blocked: foreign policies/triggers without their --replace-* flag, or livePlan blockers/failed)
  livePlan?: LivePlan | null;               // --dry-run: rehearsal of the files on disk; null without a database URL (or unreachable)
  applied: string[];
  droppedPolicies: ForeignPolicy[];         // --replace-foreign-policies
  droppedTriggers: ForeignTrigger[];        // --replace-foreign-triggers
  keptTriggerFunctions: KeptTriggerFunction[]; // --replace-foreign-triggers
  skipped: Array<{ path: string; reason: 'already_applied' | 'checksum_normalized' }>;
  seed: null | { path: string; status: 'applied' | 'skipped'; authUsers: number; durationMs?: number }; // only with --seed
  // on failure: error.code DESTRUCTIVE_MIGRATION adds destructive[]; GENERATED_OUT_OF_DATE adds
  // stale: Array<{ path: string; status: string }>; FOREIGN_POLICIES adds foreignPolicies[]; FOREIGN_TRIGGERS adds foreignTriggers[];
  // PUSH_FAILED / MIGRATION_DRIFT: applied is [] (rolled back), rolledBack: string[] lists the files
  // that had run, PUSH_FAILED adds failed: string; a failed --seed keeps applied[] and seed.status 'failed'
}

export interface ForeignTrigger {
  schema: string; table: string; trigger: string;
  function: string; // the trigger function, regprocedure text, e.g. 'touch()' or 'audit.log_change()'
}

export interface KeptTriggerFunction {
  function: string;
  dependents: string[]; // pg_depend, e.g. 'trigger t on table other.events' (calls inside other bodies are not tracked)
  orphaned: boolean;    // no dependents left
}

export interface ForeignPolicy {
  schema: string; table: string; policy: string;
  command: string;      // SELECT | INSERT | UPDATE | DELETE | ALL
  permissive: boolean;  // false = RESTRICTIVE
}

export interface SeedResult {
  ok: true; command: 'seed'; version: string;
  dryRun: boolean; seedPath: string; checksum: string; rows: number;
  authUsers: number; // auth.users rows the seed provisions
  applied: boolean;
  sql?: string; // --dry-run
}

export interface InitResult {
  ok: true; command: 'init'; version: string;
  status: 'initialized' | 'already_initialized';
  framework?: string;
  schemaSource?: 'template' | 'database' | 'rest';
  sdkPath?: string;
  policyPrefix?: string;
  installed?: string[]; // packages installed by --install
  files: Array<{ path: string; action: 'created' | 'updated' | 'skipped' }>;
  agents: null | { agentsMd: 'created' | 'updated' | 'unchanged'; claudeMd: 'updated' | 'unchanged' | 'absent' };
  // --db-url: imported functions whose search_path generate pins to 'pg_catalog, public, pg_temp'
  // (from: the database value, null when it had none). name is `table.trigger` for triggers.
  hardenedFunctions?: Array<{ kind: 'rpc' | 'trigger'; name: string; from: string | null; to: string }>;
  // --db-url: definer functions anon could execute in the source (imported with allowAnon: true)
  anonExecutableFunctions?: string[];
  // --db-url: definer functions authenticated could NOT execute (generate grants it anyway)
  authenticatedGrantedFunctions?: string[];
  nextSteps?: string[];
}

export interface HelpResult { // help --json, <command> --help --json
  ok: true; command: 'help'; version: string;
  topic: string | null; // the command asked about, null for the overview
  commands: Array<{
    name: string; summary: string; examples: string[];
    flags: Array<{ name: string; kind: 'boolean' | 'string'; value?: string; description: string }>;
  }>;
  exitCodes: Record<'0' | '1' | '2', string>;
  docs: string; // path of this file
}

export interface VersionResult { ok: true; command: 'version'; version: string }
```
