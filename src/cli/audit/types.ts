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
}

export interface AuditSnapshot {
  tables: AuditTable[];
}

/** How far a role's access reaches. `unclassified` is a risk, never "safe". */
export type Scope = 'none' | 'own' | 'tenant' | 'all' | 'unclassified';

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
  /** Qualified table name, e.g. "public.invoices". */
  table: string;
  message: string;
  remediation: string;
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
}

export interface AuditJson extends AuditReport {
  remediation: AgentRemediation;
}
