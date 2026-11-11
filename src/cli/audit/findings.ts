import { classifyExpression } from './classify.js';
import { buildMatrixRow, qualifiedName } from './matrix.js';
import { AUDIT_ROLES, type AuditSnapshot, type AuditTable, type Finding, type Severity } from './types.js';

export const SEVERITY_ORDER: readonly Severity[] = ['critical', 'high', 'medium', 'low', 'review', 'info'];

const anyGrant = (t: AuditTable): boolean =>
  AUDIT_ROLES.some((r) => Object.values(t.grants[r]).some(Boolean));

const FIX = 'Run `accessnexus init --db-url`, adjust the policy in accessnexus.schema.ts, then `accessnexus generate` and `accessnexus push`.';

function tableFindings(t: AuditTable): Finding[] {
  const out: Finding[] = [];
  const name = qualifiedName(t);
  const row = buildMatrixRow(t);
  const add = (id: string, severity: Severity, message: string, remediation: string) =>
    out.push({ id, severity, table: name, message, remediation });

  if (!t.rlsEnabled) {
    const exposed = anyGrant(t);
    add(
      'RLS_DISABLED',
      exposed ? 'critical' : 'medium',
      exposed
        ? 'Row Level Security is off and anon/authenticated hold table privileges: every row is reachable through the API.'
        : 'Row Level Security is off. No API role has privileges today, but any future grant exposes every row.',
      `Enable RLS and define explicit policies. ${FIX}`,
    );
  } else {
    if (!t.rlsForced) {
      add('FORCE_RLS_MISSING', 'low', 'RLS is enabled but not forced: the table owner bypasses it.', `Add FORCE ROW LEVEL SECURITY (AccessNexus emits it by default). ${FIX}`);
    }
    if (t.policies.length === 0) {
      if (anyGrant(t)) {
        add('GRANTS_WITHOUT_POLICIES', 'low', 'RLS is on with no policies (deny-all) while anon/authenticated keep table privileges. One permissive policy added later opens the table.', `Revoke unneeded grants or define the intended policies. ${FIX}`);
      } else {
        add('RLS_NO_POLICIES', 'info', 'RLS is on with no policies: deny-all for API roles.', 'Nothing to fix if the table is meant to be server-only; otherwise define policies.');
      }
    }
  }

  if (row.anon.write === 'all') {
    add('ANON_WRITE_ALL', 'critical', 'Unauthenticated users can write any row.', `Remove the anon write path or restrict it with policy.isOwner/policy.belongsTo. ${FIX}`);
  }
  if (row.anon.read === 'all') {
    add('ANON_READ_ALL', 'high', 'Unauthenticated users can read every row.', `If the table is not public data, replace the permissive policy with an authenticated one. ${FIX}`);
  }
  if (row.authenticated.write === 'all') {
    add('AUTHENTICATED_WRITE_ALL', 'high', 'Any signed-in user can write any row.', `Scope writes to the owner or tenant. ${FIX}`);
  }

  for (const p of t.policies) {
    const exprs: Array<[string, string | null]> = [['USING', p.using], ['WITH CHECK', p.withCheck]];
    for (const [label, expr] of exprs) {
      if (expr === null) continue;
      if (classifyExpression(expr).kind === 'unclassified') {
        add(
          'UNCLASSIFIED_POLICY',
          'review',
          `Policy "${p.name}" (${p.cmd}) has a ${label} expression the audit cannot classify: not unsafe, not verified.`,
          `Review the expression by hand, or express it with policy.* builders. ${FIX}`,
        );
        break;
      }
    }
  }
  return out;
}

export function findHoles(snapshot: AuditSnapshot): Finding[] {
  const all = snapshot.tables.flatMap(tableFindings);
  return all.sort(
    (a, b) =>
      SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
      a.table.localeCompare(b.table) ||
      a.id.localeCompare(b.id),
  );
}
