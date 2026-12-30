/**
 * Pure data types for `accessnexus audit`. No I/O lives in src/cli/audit/*:
 * a collector (separate module) fills an AuditSnapshot from catalog queries,
 * everything here only reasons about that snapshot.
 */

export type AuditRole = 'anon' | 'authenticated';
export const AUDIT_ROLES: readonly AuditRole[] = ['anon', 'authenticated'];

export type PolicyCmd = 'ALL' | 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
export type Command = 'select' | 'insert' | 'update' | 'delete';

/** Effective table privileges of a role (own grants plus PUBLIC). */
export interface RoleGrants {
  select: boolean;
  insert: boolean;
  update: boolean;
  delete: boolean;
}

export interface AuditPolicy {
  name: string;
  cmd: PolicyCmd;
  /** Role names the policy applies to. Empty or containing "public" means everyone. */
  roles: string[];
  /** API roles it reaches, role inheritance included, as Postgres decides it. Absent: derived from `roles`. */
  appliesTo?: Record<AuditRole, boolean>;
  permissive: boolean;
  /** USING expression as returned by pg_policies.qual, null when absent. */
  using: string | null;
  /** WITH CHECK expression as returned by pg_policies.with_check, null when absent. */
  withCheck: string | null;
}

export interface AuditTable {
  schema: string;
  name: string;
  rlsEnabled: boolean;
  rlsForced: boolean;
  grants: Record<AuditRole, RoleGrants>;
  policies: AuditPolicy[];
  /** Columns and what `authenticated` may write in them (grants). Absent when the catalog was not asked. */
  columns?: AuditColumn[];
  /** Enabled BEFORE row triggers. Bodies are local only. */
  triggers?: AuditTrigger[];
}

export interface AuditColumn {
  name: string;
  writable: { insert: boolean; update: boolean };
}

export interface AuditTrigger {
  events: Array<'insert' | 'update'>;
  /** The function body. */
  body: string;
  /** The WHEN condition, if any. */
  when?: string;
}

/** Catalog facts about a function. The body may hold keys: never in reports, snapshots or telemetry. */
export interface AuditFunction {
  schema: string;
  name: string;
  /** pg_get_function_identity_arguments, e.g. "p_id uuid". */
  args: string;
  securityDefiner: boolean;
  /** The body mentions auth.uid(), auth.jwt() or current_setting('request.jwt...'). */
  usesAuthUid: boolean;
  /** Start of the body (prosrc), whitespace collapsed, about 300 characters. */
  definition: string;
  /** Full body (prosrc), for the local analysis only. */
  body: string;
  /** STRICT / RETURNS NULL ON NULL INPUT: Postgres does not run it with a null argument. */
  strict?: boolean;
  /** API roles that can execute it (EXECUTE plus USAGE on its schema). */
  executableBy?: Record<AuditRole, boolean>;
  /** Result type, e.g. "boolean". */
  returns?: string;
}

export interface AuditSnapshot {
  tables: AuditTable[];
  /**
   * Functions of the user schemas (extension-owned and trigger functions left out). Absent when the catalog
   * was not asked (fixtures, black-box): the report then says functions were not checked.
   */
  functions?: AuditFunction[];
  /** The function list hit its cap: some were not checked. */
  functionsTruncated?: boolean;
}

/**
 * How far a role's access reaches. `filtered` is every row matching a column
 * filter (`is_active`, `status = 'published'`). `unclassified` is a risk, never "safe".
 */
export type Scope = 'none' | 'own' | 'tenant' | 'filtered' | 'all' | 'unclassified';

export interface RoleAccess {
  read: Scope;
  write: Scope;
}

export interface MatrixRow {
  table: string;
  anon: RoleAccess;
  authenticated: RoleAccess;
  notes: string[];
  /** Mode C: what an anonymous API probe saw (text for the anon cell). Absent without --project-url. */
  anonProbe?: string;
  /** Mode C: the probe read at least one row. */
  anonExposed?: boolean;
}

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info' | 'review';

export interface Finding {
  id: string;
  severity: Severity;
  /** What it is about: a qualified table ("public.invoices"), a function ("public.f(p_id uuid)") or a bucket. */
  table: string;
  message: string;
  remediation: string;
  /** Optional caution to read before applying `remediation` (FORCE_RLS_MISSING, GRANTS_WITHOUT_POLICIES). */
  note?: string;
  /** SENSITIVE_COLUMN_* only: the columns. */
  columns?: string[];
  /** UNCLASSIFIED_POLICY only: the offending SQL, whitespace collapsed, truncated. Local output, never telemetry. */
  expression?: string;
  /** UNCLASSIFIED_POLICY only: roles the policy applies to (`public` when none is listed). */
  roles?: string[];
  /** UNCLASSIFIED_POLICY only: non-built-in functions the expression calls (bodies are not inspected). */
  functions?: string[];
  /**
   * UNCLASSIFIED_POLICY only: what the catalog says about each called function (read-only context; the
   * classification stays `unclassified`, reviewing the body is manual). Local output, never snapshots or telemetry.
   */
  functionInfo?: FunctionInfo[];
}

export interface FunctionInfo {
  name: string;
  /** false: no such function in public/user schemas (extension or built-in?). */
  found: boolean;
  securityDefiner: boolean | null;
  usesAuthUid: boolean | null;
  /** Body start, whitespace collapsed, about 300 characters; null when not found. */
  definition: string | null;
}

export interface RemediationStep {
  step: number;
  command: string;
  description: string;
}

export interface AgentRemediation {
  steps: RemediationStep[];
  notes: string[];
}

export interface AuditReport {
  /** Access scopes from a live database are heuristic, never exact. */
  precision: 'heuristic';
  /** Which schemas were left out of matrix and findings, so the cap is never silent. */
  schemas: {
    includeSystemSchemas: boolean;
    /** Supabase-managed schemas present in the database and excluded (empty when included). */
    excluded: string[];
  };
  summary: {
    tables: number;
    findings: number;
    bySeverity: Record<Severity, number>;
  };
  matrix: MatrixRow[];
  findings: Finding[];
  /** What this run looked at and what it did not: no finding about something not checked means nothing. */
  coverage: AuditCoverage;
}

export interface AuditCoverage {
  checked: string[];
  notChecked: string[];
}

export interface AuditJson extends AuditReport {
  remediation: AgentRemediation;
}
