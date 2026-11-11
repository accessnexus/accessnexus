import { classifyExpression } from './classify.js';
import { buildMatrixRow, qualifiedName } from './matrix.js';
import { AUDIT_ROLES, type AuditFunction, type AuditSnapshot, type AuditTable, type Finding, type FunctionInfo, type Severity } from './types.js';

export const SEVERITY_ORDER: readonly Severity[] = ['critical', 'high', 'medium', 'review', 'low', 'info'];

/** Longest expression kept in an UNCLASSIFIED_POLICY finding. */
export const EXPRESSION_MAX = 300;

/** Collapse whitespace and truncate with an ellipsis, so a finding never carries a wall of SQL. */
export function compactExpression(expr: string, max = EXPRESSION_MAX): string {
  const flat = expr.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Names that look like calls but are SQL syntax, casts or well-known built-ins: not user functions. */
const KNOWN_CALLS = new Set([
  'select', 'in', 'any', 'all', 'some', 'array', 'exists', 'not', 'and', 'or', 'cast', 'case', 'when', 'where', 'on', 'from',
  'lower', 'upper', 'coalesce', 'nullif', 'greatest', 'least', 'now', 'abs', 'length', 'trim', 'btrim', 'date_trunc',
  'extract', 'to_char', 'current_setting', 'varchar', 'char', 'numeric', 'character', 'timestamp', 'row',
  'jsonb_build_object', 'jsonb_extract_path_text', 'has_role', 'has_any_role',
]);

/** Functions an expression calls that are not syntax/built-ins/auth.*: where the unclassified logic lives. */
export function calledFunctions(expr: string): string[] {
  const out: string[] = [];
  for (const m of expr.matchAll(/(?<![\w.])((?:"?[a-z_][\w]*"?\.)?"?[a-z_][\w]*"?)\s*\(/gi)) {
    const full = m[1]!.replace(/"/g, '');
    const [schema, base] = full.includes('.') ? (full.split('.') as [string, string]) : [undefined, full];
    if (schema?.toLowerCase() === 'auth' || KNOWN_CALLS.has(base.toLowerCase())) continue;
    if (!out.includes(full)) out.push(full);
  }
  return out;
}

/** Longest function body kept in `functionInfo`. */
export const FUNCTION_DEFINITION_MAX = 300;

/** Custom function names (as written) called by the unclassified policy expressions of a snapshot, in order. */
export function unclassifiedFunctionNames(tables: AuditTable[]): string[] {
  const out: string[] = [];
  for (const t of tables) {
    for (const p of t.policies) {
      for (const expr of [p.using, p.withCheck]) {
        if (expr === null || classifyExpression(expr).kind !== 'unclassified') continue;
        for (const f of calledFunctions(expr)) if (!out.includes(f)) out.push(f);
      }
    }
  }
  return out;
}

/** One-line text for a function, e.g. "get_x(): SECURITY DEFINER, uses auth.uid()". */
export function describeFunction(i: FunctionInfo): string {
  if (!i.found) return `${i.name}(): not found in the catalog (extension/built-in?)`;
  const bits = [i.securityDefiner ? 'SECURITY DEFINER' : 'SECURITY INVOKER', i.usesAuthUid ? 'uses auth.uid()' : 'does not mention auth.uid()'];
  return `${i.name}(): ${bits.join(', ')}`;
}

function functionInfoFor(names: string[], catalog: AuditFunction[]): FunctionInfo[] {
  return names.map((name) => {
    const [schema, base] = name.includes('.') ? (name.split('.') as [string, string]) : [undefined, name];
    const hits = catalog.filter((f) => f.name.toLowerCase() === base.toLowerCase() && (schema === undefined || f.schema.toLowerCase() === schema.toLowerCase()));
    if (hits.length === 0) return { name, found: false, securityDefiner: null, usesAuthUid: null, definition: null };
    // Overloads: report the riskiest reading (any definer / any auth use), keep the first body.
    return {
      name,
      found: true,
      securityDefiner: hits.some((h) => h.securityDefiner),
      usesAuthUid: hits.some((h) => h.usesAuthUid),
      definition: compactExpression(hits[0]!.definition, FUNCTION_DEFINITION_MAX),
    };
  });
}

const anyGrant = (t: AuditTable): boolean =>
  AUDIT_ROLES.some((r) => Object.values(t.grants[r]).some(Boolean));

const FIX = 'Run `accessnexus init --db-url`, adjust the policy in accessnexus.schema.ts, then `accessnexus generate` and `accessnexus push`.';

const FORCE_NOTE =
  'FORCE ROW LEVEL SECURITY also subjects the table owner to RLS. Before enabling it, check SECURITY DEFINER functions, triggers and views owned by the table owner that read this table: they bypass RLS today and with FORCE may return empty results or fail. Test on a copy or staging first. AccessNexus-generated schemas already account for this.';

const GRANTS_NOTE =
  'Revoke only if nothing but the service role (backend) needs these grants; verify in the app code first.';

function tableFindings(t: AuditTable, catalog: AuditFunction[] | undefined): Finding[] {
  const out: Finding[] = [];
  const name = qualifiedName(t);
  const row = buildMatrixRow(t);
  const add = (id: string, severity: Severity, message: string, remediation: string, extra: Partial<Finding> = {}) =>
    out.push({ id, severity, table: name, message, remediation, ...extra });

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
      add(
        'FORCE_RLS_MISSING',
        'info',
        'RLS is enabled but not forced: the table owner bypasses it. Informational, not an API exposure (anon and authenticated are not owners).',
        'Optional hardening: ALTER TABLE ... FORCE ROW LEVEL SECURITY, after checking the note.',
        { note: FORCE_NOTE },
      );
    }
    if (t.policies.length === 0) {
      if (anyGrant(t)) {
        add(
          'GRANTS_WITHOUT_POLICIES',
          'low',
          'RLS is on with no policies (deny-all) while anon/authenticated keep table privileges. One permissive policy added later opens the table.',
          'Revoke the anon/authenticated grants, or define the intended policies.',
          { note: GRANTS_NOTE },
        );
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
  if (row.anon.read === 'filtered') {
    add('ANON_READ_FILTERED', 'medium', 'Readable without login, limited by a column filter: anyone with the public key reads every row matching it.', `Confirm the filtered rows are meant to be public; otherwise require a signed-in user. ${FIX}`);
  }
  if (row.anon.write === 'filtered') {
    add('ANON_WRITE_FILTERED', 'high', 'Writable without login, limited by a column filter: unauthenticated users can write rows matching it.', `Remove the anon write path or restrict it with policy.isOwner/policy.belongsTo. ${FIX}`);
  }
  if (row.authenticated.write === 'filtered') {
    add('AUTHENTICATED_WRITE_FILTERED', 'medium', 'Any signed-in user can write rows matching a column filter (not scoped to the owner or tenant).', `Scope writes to the owner or tenant. ${FIX}`);
  }
  if (row.authenticated.write === 'all') {
    add('AUTHENTICATED_WRITE_ALL', 'high', 'Any signed-in user can write any row.', `Scope writes to the owner or tenant. ${FIX}`);
  }

  for (const p of t.policies) {
    const exprs: Array<[string, string | null]> = [['USING', p.using], ['WITH CHECK', p.withCheck]];
    for (const [label, expr] of exprs) {
      if (expr === null) continue;
      if (classifyExpression(expr).kind === 'unclassified') {
        const shown = compactExpression(expr);
        const roles = p.roles.length > 0 ? [...p.roles] : ['public'];
        const fns = calledFunctions(expr);
        const calls = fns.length === 0 ? '' : ` Calls custom function${fns.length > 1 ? 's' : ''} ${fns.map((f) => `${f}()`).join(', ')}: review ${fns.length > 1 ? 'their bodies' : 'its body'}.`;
        const info = catalog !== undefined && fns.length > 0 ? functionInfoFor(fns, catalog) : undefined;
        add(
          'UNCLASSIFIED_POLICY',
          'review',
          `Policy "${p.name}" (${p.cmd}, roles: ${roles.join(', ')}) has a ${label} expression the audit cannot classify (not unsafe, not verified): ${shown}${calls}`,
          `Review the expression by hand, or express it with policy.* builders. ${FIX}`,
          { expression: shown, roles, ...(fns.length > 0 ? { functions: fns } : {}), ...(info ? { functionInfo: info } : {}) },
        );
        break;
      }
    }
  }
  return out;
}

export function findHoles(snapshot: AuditSnapshot): Finding[] {
  const all = snapshot.tables.flatMap((t) => tableFindings(t, snapshot.functions));
  return all.sort(
    (a, b) =>
      SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
      a.table.localeCompare(b.table) ||
      a.id.localeCompare(b.id),
  );
}
