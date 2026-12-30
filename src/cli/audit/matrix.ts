import { classifyExpression, type ExprKind } from './classify.js';
import {
  AUDIT_ROLES,
  type AuditPolicy,
  type AuditRole,
  type AuditSnapshot,
  type AuditTable,
  type Command,
  type MatrixRow,
  type Scope,
} from './types.js';

/** Widest access wins when permissive policies are OR-ed; unclassified outranks everything but `all`. */
const WIDTH: Record<Scope, number> = { none: 0, own: 1, tenant: 2, filtered: 3, unclassified: 4, all: 5 };

/** Ordering of scopes by reach (none < own < tenant < filtered < unclassified < all). */
export function scopeWidth(s: Scope): number {
  return WIDTH[s];
}

export function widerScope(a: Scope, b: Scope): Scope {
  return WIDTH[b] > WIDTH[a] ? b : a;
}

/** Narrowing for restrictive policies (AND). Unclassified leaves the other side as an upper bound. */
function narrowScope(a: Scope, b: Scope): Scope {
  if (b === 'unclassified') return a;
  if (a === 'unclassified') return b;
  return WIDTH[b] < WIDTH[a] ? b : a;
}

export function qualifiedName(t: Pick<AuditTable, 'schema' | 'name'>): string {
  return t.schema === 'public' ? `public.${t.name}` : `${t.schema}.${t.name}`;
}

function appliesToRole(p: AuditPolicy, role: AuditRole): boolean {
  if (p.appliesTo) return p.appliesTo[role];
  if (p.roles.length === 0) return true;
  return p.roles.some((r) => r === 'public' || r === role);
}

function appliesToCommand(p: AuditPolicy, cmd: Command): boolean {
  return p.cmd === 'ALL' || p.cmd.toLowerCase() === cmd;
}

/** Does a policy apply to this role and command? */
export function policyApplies(p: AuditPolicy, role: AuditRole, cmd: Command): boolean {
  return appliesToRole(p, role) && appliesToCommand(p, cmd);
}

/**
 * The expressions that gate `cmd` for a policy. INSERT is gated by WITH CHECK; UPDATE by USING (old row)
 * and WITH CHECK (new row, USING when absent), so its reach is the narrowest of the two.
 */
function gatingExpressions(p: AuditPolicy, cmd: Command): Array<string | null> {
  if (cmd === 'insert') return [p.withCheck ?? (p.cmd === 'ALL' ? p.using : null)];
  if (cmd === 'update') return p.using !== null && p.withCheck !== null ? [p.using, p.withCheck] : [p.using ?? p.withCheck];
  return [p.using];
}

/** Scope one policy gives a role for one command, before other policies are combined. */
export function policyScope(p: AuditPolicy, cmd: Command, role: AuditRole): Scope {
  const scopes = gatingExpressions(p, cmd).map((e) => scopeFor(classifyExpression(e).kind, role));
  return scopes.reduce((a, b) => narrowScope(a, b));
}

function scopeFor(kind: ExprKind, role: AuditRole): Scope {
  switch (kind) {
    case 'none':
      return 'none';
    case 'public':
      return 'all';
    case 'unclassified':
      return 'unclassified';
    case 'filtered':
      return 'filtered';
    case 'authenticated_or_filtered':
      return role === 'anon' ? 'filtered' : 'all';
    case 'authenticated':
      return role === 'anon' ? 'none' : 'all';
    case 'role':
      // A role/JWT check may well admit anon (e.g. auth.role() = 'anon'): never assume 'none'.
      return role === 'anon' ? 'unclassified' : 'all';
    case 'owner':
      return role === 'anon' ? 'none' : 'own';
    case 'tenant':
      return role === 'anon' ? 'none' : 'tenant';
  }
}

/** Scope a role gets for one command on one table, honouring grants, RLS and policies. */
export function commandScope(table: AuditTable, role: AuditRole, cmd: Command): Scope {
  if (!table.grants[role][cmd]) return 'none';
  if (!table.rlsEnabled) return 'all';
  const applicable = table.policies.filter((p) => policyApplies(p, role, cmd));
  const permissive = applicable.filter((p) => p.permissive);
  if (permissive.length === 0) return 'none'; // RLS on, no policy: deny-all
  let scope: Scope = 'none';
  for (const p of permissive) {
    scope = widerScope(scope, policyScope(p, cmd, role));
  }
  for (const p of applicable.filter((x) => !x.permissive)) {
    scope = narrowScope(scope, policyScope(p, cmd, role));
  }
  return scope;
}

export function buildMatrixRow(table: AuditTable): MatrixRow {
  const notes: string[] = [];
  const row: MatrixRow = {
    table: qualifiedName(table),
    anon: { read: 'none', write: 'none' },
    authenticated: { read: 'none', write: 'none' },
    notes,
  };
  for (const role of AUDIT_ROLES) {
    let write: Scope = 'none';
    for (const cmd of ['insert', 'update', 'delete'] as const) {
      write = widerScope(write, commandScope(table, role, cmd));
    }
    row[role] = { read: commandScope(table, role, 'select'), write };
  }
  if (!table.rlsEnabled) notes.push('RLS off');
  else if (table.policies.length === 0) notes.push('RLS on, no policies (deny-all)');
  if (table.rlsEnabled && !table.rlsForced) notes.push('FORCE RLS off');
  if (table.policies.some((p) => !p.permissive)) notes.push('has restrictive policies');
  const anyUnclassified = AUDIT_ROLES.some((r) => row[r].read === 'unclassified' || row[r].write === 'unclassified');
  if (anyUnclassified) notes.push('unclassified: review');
  if (row.anon.read === 'all') notes.push('readable without login');
  if (row.anon.read === 'filtered') notes.push('readable without login (column filter)');
  if (row.anon.write === 'all') notes.push('writable without login');
  if (row.anon.write === 'filtered') notes.push('writable without login (column filter)');
  return row;
}

export function buildMatrix(snapshot: AuditSnapshot): MatrixRow[] {
  return snapshot.tables
    .map(buildMatrixRow)
    .sort((a, b) => a.table.localeCompare(b.table));
}
