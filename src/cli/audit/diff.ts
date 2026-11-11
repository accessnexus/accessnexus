/**
 * Pure logic for `accessnexus audit --out` / `audit diff`: a versioned, stable
 * access snapshot and the comparison of two snapshots (access diff for PRs).
 * No I/O here. A snapshot holds only scopes, notes and finding ids: no row
 * data, no connection details.
 */
import { scopeWidth } from './matrix.js';
import { AUDIT_ROLES, type AuditReport, type AuditRole, type MatrixRow, type RoleAccess, type Scope, type Severity } from './types.js';

export const SNAPSHOT_FORMAT = 'accessnexus-audit-snapshot';
export const SNAPSHOT_VERSION = 1;

export interface SnapshotFinding {
  id: string;
  severity: Severity;
  table: string;
}

export interface AccessSnapshot {
  format: typeof SNAPSHOT_FORMAT;
  formatVersion: number;
  precision: 'heuristic';
  matrix: MatrixRow[];
  findings: SnapshotFinding[];
}

const SCOPES: readonly Scope[] = ['none', 'own', 'tenant', 'filtered', 'all', 'unclassified'];
const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low', 'info', 'review'];

const byTable = (a: { table: string }, b: { table: string }): number => (a.table < b.table ? -1 : a.table > b.table ? 1 : 0);

/** Build the stable (sorted, timestamp-free) snapshot of an audit report. */
export function buildSnapshot(report: AuditReport): AccessSnapshot {
  const matrix = [...report.matrix]
    .sort(byTable)
    .map((r) => ({
      table: r.table,
      anon: { read: r.anon.read, write: r.anon.write },
      authenticated: { read: r.authenticated.read, write: r.authenticated.write },
      notes: [...r.notes].sort(),
    }));
  const findings = report.findings
    .map((f) => ({ id: f.id, severity: f.severity, table: f.table }))
    .sort((a, b) => byTable(a, b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { format: SNAPSHOT_FORMAT, formatVersion: SNAPSHOT_VERSION, precision: 'heuristic', matrix, findings };
}

export function serializeSnapshot(snapshot: AccessSnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

/** Validate untrusted JSON as a snapshot. Returns the snapshot or a reason string. */
export function parseSnapshot(value: unknown): AccessSnapshot | string {
  if (typeof value !== 'object' || value === null) return 'not a JSON object';
  const v = value as Record<string, unknown>;
  if (v.format !== SNAPSHOT_FORMAT) return `missing format "${SNAPSHOT_FORMAT}" (was it written by \`audit --out\`?)`;
  if (v.formatVersion !== SNAPSHOT_VERSION) return `unsupported formatVersion ${String(v.formatVersion)} (this CLI reads ${SNAPSHOT_VERSION})`;
  if (!Array.isArray(v.matrix) || !Array.isArray(v.findings)) return 'matrix and findings must be arrays';
  const access = (a: unknown): a is RoleAccess =>
    typeof a === 'object' && a !== null
    && SCOPES.includes((a as RoleAccess).read) && SCOPES.includes((a as RoleAccess).write);
  for (const r of v.matrix as unknown[]) {
    const row = r as Record<string, unknown> | null;
    if (!row || typeof row.table !== 'string' || !access(row.anon) || !access(row.authenticated) || !Array.isArray(row.notes)) {
      return 'a matrix row is malformed';
    }
  }
  for (const f of v.findings as unknown[]) {
    const fr = f as Record<string, unknown> | null;
    if (!fr || typeof fr.id !== 'string' || typeof fr.table !== 'string' || !SEVERITIES.includes(fr.severity as Severity)) {
      return 'a finding is malformed';
    }
  }
  return value as AccessSnapshot;
}

export type ScopeChangeKind = 'widened' | 'narrowed';

export interface ScopeChange {
  table: string;
  role: AuditRole;
  operation: 'read' | 'write';
  from: Scope;
  to: Scope;
  change: ScopeChangeKind;
}

export interface AccessDiff {
  /** True when something got more exposed (and `allowWidening` did not downgrade it). */
  failed: boolean;
  widened: boolean;
  newCritical: number;
  summary: {
    tablesAdded: number;
    tablesRemoved: number;
    widened: number;
    narrowed: number;
    rlsDisabled: number;
    newFindings: number;
    resolvedFindings: number;
  };
  scopeChanges: ScopeChange[];
  tablesAdded: Array<{ table: string; exposed: boolean }>;
  tablesRemoved: string[];
  rlsDisabled: string[];
  newFindings: SnapshotFinding[];
  resolvedFindings: SnapshotFinding[];
}

/** A table that appears with `all`/`unclassified` reach for any role (or `filtered` for anon) counts as exposure. */
function isExposed(r: MatrixRow): boolean {
  return AUDIT_ROLES.some((role) =>
    [r[role].read, r[role].write].some((s) => s === 'all' || s === 'unclassified' || (role === 'anon' && s === 'filtered')));
}

const fkey = (f: SnapshotFinding): string => `${f.table}\u0000${f.id}`;

export function diffSnapshots(base: AccessSnapshot, head: AccessSnapshot, opts: { allowWidening?: boolean } = {}): AccessDiff {
  const baseRows = new Map(base.matrix.map((r) => [r.table, r]));
  const headRows = new Map(head.matrix.map((r) => [r.table, r]));

  const scopeChanges: ScopeChange[] = [];
  const tablesAdded: AccessDiff['tablesAdded'] = [];
  const rlsDisabled: string[] = [];

  for (const h of [...head.matrix].sort(byTable)) {
    const b = baseRows.get(h.table);
    if (!b) {
      tablesAdded.push({ table: h.table, exposed: isExposed(h) });
      continue;
    }
    for (const role of AUDIT_ROLES) {
      for (const operation of ['read', 'write'] as const) {
        const from = b[role][operation];
        const to = h[role][operation];
        if (from === to) continue;
        scopeChanges.push({ table: h.table, role, operation, from, to, change: scopeWidth(to) > scopeWidth(from) ? 'widened' : 'narrowed' });
      }
    }
    if (h.notes.includes('RLS off') && !b.notes.includes('RLS off')) rlsDisabled.push(h.table);
  }
  const tablesRemoved = [...baseRows.keys()].filter((t) => !headRows.has(t)).sort();

  const baseFindings = new Set(base.findings.map(fkey));
  const headFindings = new Set(head.findings.map(fkey));
  const newFindings = head.findings.filter((f) => !baseFindings.has(fkey(f)));
  const resolvedFindings = base.findings.filter((f) => !headFindings.has(fkey(f)));
  const newCritical = newFindings.filter((f) => f.severity === 'critical').length;

  const widenedCount = scopeChanges.filter((c) => c.change === 'widened').length;
  const widened = widenedCount > 0 || rlsDisabled.length > 0 || tablesAdded.some((t) => t.exposed);
  const failed = (widened || newCritical > 0) && !opts.allowWidening;

  return {
    failed,
    widened,
    newCritical,
    summary: {
      tablesAdded: tablesAdded.length,
      tablesRemoved: tablesRemoved.length,
      widened: widenedCount,
      narrowed: scopeChanges.length - widenedCount,
      rlsDisabled: rlsDisabled.length,
      newFindings: newFindings.length,
      resolvedFindings: resolvedFindings.length,
    },
    scopeChanges,
    tablesAdded,
    tablesRemoved,
    rlsDisabled,
    newFindings,
    resolvedFindings,
  };
}

export function renderDiffText(d: AccessDiff): string {
  const lines: string[] = [];
  const s = d.summary;
  lines.push(`Access diff: ${s.widened} widened, ${s.narrowed} narrowed, ${s.tablesAdded} table(s) added, ${s.tablesRemoved} removed, ${s.rlsDisabled} RLS turned off, ${s.newFindings} new finding(s), ${s.resolvedFindings} resolved.`);
  for (const c of d.scopeChanges) {
    lines.push(`  ${c.change === 'widened' ? '!! WIDENED ' : '   narrowed'} ${c.table} ${c.role} ${c.operation}: ${c.from} -> ${c.to}`);
  }
  for (const t of d.rlsDisabled) lines.push(`  !! RLS turned off: ${t}`);
  for (const t of d.tablesAdded) lines.push(`  ${t.exposed ? '!!' : '  '} new table: ${t.table}${t.exposed ? ' (exposed: all/unclassified/anon-filtered access)' : ''}`);
  for (const t of d.tablesRemoved) lines.push(`     removed table: ${t}`);
  for (const f of d.newFindings) lines.push(`  ${f.severity === 'critical' ? '!!' : '  '} new finding [${f.severity}] ${f.id} on ${f.table}`);
  for (const f of d.resolvedFindings) lines.push(`     resolved [${f.severity}] ${f.id} on ${f.table}`);
  if (d.failed) lines.push('Access was widened or a new critical finding appeared. Review it, or pass --allow-widening if intended.');
  else if (d.widened || d.newCritical > 0) lines.push('Widening allowed by --allow-widening.');
  else lines.push('No widening of access.');
  return lines.join('\n');
}
