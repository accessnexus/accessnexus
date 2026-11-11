import { describeFunction, findHoles, SEVERITY_ORDER } from './findings.js';
import { buildMatrix } from './matrix.js';
import type {
  AgentRemediation,
  Finding,
  AuditJson,
  AuditReport,
  AuditSnapshot,
  MatrixRow,
  RoleAccess,
  Severity,
} from './types.js';

/** Schemas managed by Supabase or Postgres extensions: not the app's own access rules. */
export const SYSTEM_SCHEMAS: readonly string[] = [
  'auth', 'storage', 'realtime', '_realtime', 'extensions', 'graphql', 'graphql_public', 'vault', 'pgsodium',
  'pgsodium_masks', 'cron', 'net', 'pgbouncer', 'pgtle', 'supabase_functions', 'supabase_migrations',
  '_analytics', '_supavisor', 'information_schema', 'pg_catalog', 'pg_toast', 'topology', 'tiger', 'tiger_data',
];

export function isSystemSchema(schema: string): boolean {
  return SYSTEM_SCHEMAS.includes(schema) || schema.startsWith('supabase_') || schema.startsWith('pg_');
}

export interface ReportOptions {
  /** Keep Supabase-managed schemas (auth, storage, realtime, ...) in the report. */
  includeSystemSchemas?: boolean;
}

export function buildReport(full: AuditSnapshot, options: ReportOptions = {}): AuditReport {
  const include = options.includeSystemSchemas === true;
  const excluded = include ? [] : [...new Set(full.tables.filter((t) => isSystemSchema(t.schema)).map((t) => t.schema))].sort();
  const snapshot: AuditSnapshot = include ? full : { ...full, tables: full.tables.filter((t) => !isSystemSchema(t.schema)) };
  const matrix = buildMatrix(snapshot);
  const findings = findHoles(snapshot);
  const bySeverity = Object.fromEntries(SEVERITY_ORDER.map((s) => [s, 0])) as Record<Severity, number>;
  for (const f of findings) bySeverity[f.severity]++;
  return {
    precision: 'heuristic',
    schemas: { includeSystemSchemas: include, excluded },
    summary: { tables: matrix.length, findings: findings.length, bySeverity },
    matrix,
    findings,
  };
}

export function remediationBlock(): AgentRemediation {
  return {
    steps: [
      { step: 1, command: 'accessnexus init --db-url', description: 'Import the current database state into accessnexus.schema.ts.' },
      { step: 2, command: 'edit accessnexus.schema.ts', description: 'Fix each finding with the policy.* builders (isOwner, belongsTo, hasRole, ...).' },
      { step: 3, command: 'accessnexus generate', description: 'Regenerate migrations, RLS policies and the SDK.' },
      { step: 4, command: 'accessnexus push', description: 'Apply the corrected RLS to the database, then re-run `accessnexus audit`.' },
    ],
    notes: [
      'Scopes come from heuristics over pg_policies, grants and RLS flags, not from an exact model.',
      'Findings with severity "review" are unclassified expressions: verify them manually, never treat them as safe.',
    ],
  };
}

export function toJson(report: AuditReport): AuditJson {
  return { ...report, remediation: remediationBlock() };
}

function cell(a: RoleAccess): string {
  if (a.read === 'none' && a.write === 'none') return '—';
  const parts: string[] = [];
  if (a.read !== 'none') parts.push(`read: ${a.read}`);
  if (a.write !== 'none') parts.push(`write: ${a.write}`);
  return parts.join('  ');
}

const FORCE_NOTE = 'FORCE RLS off';
/** Same low/info finding on at least this many tables prints once, with the table names. */
export const GROUP_THRESHOLD = 4;
const GROUPABLE: readonly Severity[] = ['low', 'info'];
const WRAP = 88;

function row(r: MatrixRow): string[] {
  const noRls = r.notes.includes('RLS off');
  const mark = r.anon.read === 'all' || r.anon.write === 'all' || noRls ? '✗ ' : '';
  const base = cell(r.anon);
  const anon = r.anonProbe === undefined ? base : base === '—' ? r.anonProbe : `${base} (probed: ${r.anonProbe})`;
  // "FORCE RLS off" is info-level and repeats on most tables: summarised once in the footer instead.
  const notes = r.notes.filter((n) => n !== FORCE_NOTE);
  return [r.table, anon, cell(r.authenticated), (mark || (r.anonExposed ? '✗ ' : '')) + notes.join('; ')];
}

function wrapList(items: string[], indent: string): string[] {
  const lines: string[] = [];
  let cur = '';
  items.forEach((item, i) => {
    const piece = i < items.length - 1 ? `${item}, ` : item;
    if (cur !== '' && indent.length + cur.length + piece.length > WRAP) {
      lines.push(indent + cur.trimEnd());
      cur = '';
    }
    cur += piece;
  });
  if (cur !== '') lines.push(indent + cur.trimEnd());
  return lines;
}

function renderFindings(findings: Finding[]): string[] {
  const counts = SEVERITY_ORDER.map((s) => [s, findings.filter((f) => f.severity === s).length] as const).filter(([, n]) => n > 0);
  const lines = [`Findings (${findings.length}): ${counts.map(([s, n]) => `${n} ${s}`).join(', ')}`];
  const groups = new Map<string, Finding[]>();
  for (const f of findings) {
    if (GROUPABLE.includes(f.severity)) {
      const key = `${f.severity}\u0000${f.id}`;
      groups.set(key, [...(groups.get(key) ?? []), f]);
    }
  }
  const printed = new Set<string>();
  // findings are already sorted by severity (SEVERITY_ORDER), then table, then id.
  for (const f of findings) {
    const key = `${f.severity}\u0000${f.id}`;
    const group = groups.get(key);
    if (group && group.length >= GROUP_THRESHOLD) {
      if (printed.has(key)) continue;
      printed.add(key);
      lines.push(`  [${f.severity}] ${f.id} (${group.length} tables)`, `      ${f.message}`, `      fix: ${f.remediation}`, ...(f.note ? [`      note: ${f.note}`] : []), '      tables:');
      lines.push(...wrapList(group.map((g) => g.table), '        '));
      continue;
    }
    lines.push(`  [${f.severity}] ${f.table}  ${f.id}`, `      ${f.message}`);
    if (f.functionInfo && f.functionInfo.length > 0) {
      lines.push(`      catalog: ${f.functionInfo.map(describeFunction).join('; ')}. Still unclassified: reviewing the body is manual.`);
    }
    lines.push(`      fix: ${f.remediation}`);
    if (f.note) lines.push(`      note: ${f.note}`);
  }
  return lines;
}

export function renderText(report: AuditReport): string {
  const header = ['table', 'anon', 'authenticated', 'notes'];
  const rows = [header, ...report.matrix.map(row)];
  const widths = header.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  const line = (r: string[]) => r.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  const lines = [...rows.map(line)];
  lines.push('');
  if (report.findings.length === 0) {
    lines.push('No findings.');
  } else {
    lines.push(...renderFindings(report.findings));
  }
  const noForce = report.matrix.filter((m) => m.notes.includes(FORCE_NOTE)).length;
  if (noForce > 0) {
    lines.push('', `FORCE RLS is off on ${noForce} table${noForce === 1 ? '' : 's'} (info: the table owner bypasses RLS; anon and authenticated do not).`);
  }
  if (report.schemas.excluded.length > 0) {
    lines.push('', `Excluded system schemas: ${report.schemas.excluded.join(', ')} (use --include-system-schemas to audit them).`);
  }
  lines.push('', 'Scopes are heuristic. "unclassified" means review manually; it is never a pass.');
  return lines.join('\n');
}
