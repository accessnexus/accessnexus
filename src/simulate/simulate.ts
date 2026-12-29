// ============================================
// AccessNexus - Access simulation: one request against the schema
// Answers "would this API request be allowed?" from the schema alone, no
// database: the clauses Postgres evaluates for the statement (role the policy
// is granted TO, USING on existing rows, WITH CHECK on written rows, the
// SELECT policy a filtered UPDATE/DELETE also needs) plus the two generated
// write guards that are pure functions of OLD and NEW (soft-delete guard,
// `trigger.lockColumns`).
//
// Not simulated: other triggers (custom, sameTenant, memberOfTenant,
// keepAtLeastOne), constraints, column grants, and RPCs / service-role code
// (SECURITY DEFINER bypasses RLS: test those against a real database).
// ============================================

import { expandAllPolicy } from '../core/policy/expand.js';
import { policyRoleFor } from '../core/policy/roles.js';
import type { PolicyOperation, PolicyRule, TablePolicies } from '../core/types/policy.js';
import type { SchemaDef, TableDef } from '../core/types/schema.js';
import type { LockColumnsTrigger, TriggerRule } from '../core/types/triggers.js';
import { jwtClaims, type AccessUser } from './claims.js';
import { bareTable, blame, evaluateRule, renderTrace, type RuleContext, type TraceNode, type Tri } from './evaluate.js';
import { UNKNOWN, columnOperand, evaluateSql, sqlEquals, type Row } from './sql.js';

/** A request through the API: one statement on one row. */
export interface AccessRequest {
  op: PolicyOperation;
  table: string;
  /**
   * `select` / `update` / `delete`: the existing row the request targets.
   * `insert`: the row being inserted. A column a rule reads and the row does
   * not set makes the answer `undecided` (write `null` for SQL NULL).
   */
  row?: Row;
  /** `update` only: the columns the request sets. The written row is `{ ...row, ...changes }`. */
  changes?: Row;
  /**
   * `insert` only: the request reads the row back (`.insert(...).select()`, what the generated
   * SDK's `create` does), so the new row must also pass the SELECT policy. Default: false.
   */
  returning?: boolean;
}

/** One clause Postgres evaluates for the request. */
export interface AccessCheck {
  /** e.g. `update USING on the existing row`. */
  name: string;
  result: Tri;
  /** How Postgres refuses when this check fails: an error (42501) or silently zero rows. */
  denial: 'error' | 'no_rows';
  /** Why, when no rule was evaluated (no policy, wrong role, a trigger). */
  why?: string;
  /** The evaluated policy rule. */
  trace?: TraceNode;
}

export interface AccessVerdict {
  /** `undecided`: a rule could not be evaluated without a database. Never treat it as allowed or denied. */
  outcome: 'allow' | 'deny' | 'undecided';
  /** For `deny`: an error (`42501`), or no error and zero rows (rows the USING clause hides). */
  denial?: 'error' | 'no_rows';
  /** One line: what decided the outcome. */
  reason: string;
  /** Every clause evaluated, in the order Postgres applies them. */
  checks: AccessCheck[];
  /** Caveats, e.g. triggers on the table that are not simulated. */
  notes: string[];
}

export interface SimulationWorld {
  /** Rows that exist, per table: membership (`belongsTo`, `sharesTenant`) and profile lookups read them. */
  rows?: Record<string, Row[]>;
}

/** Triggers that can reject a write and are not simulated. */
const UNSIMULATED: Record<string, PolicyOperation[]> = {
  keep_at_least_one: ['update', 'delete'],
  same_tenant: ['insert', 'update'],
  member_of_tenant: ['insert', 'update'],
};

function triggersOf(def: TableDef): TriggerRule[] {
  return Array.isArray(def.triggers) ? def.triggers : [];
}

function softDeleteColumn(def: TableDef): string | undefined {
  if (def.softDelete) return def.softDelete;
  const t = triggersOf(def).find((trigger) => trigger?.kind === 'soft_delete') as { column?: string } | undefined;
  return t?.column;
}

/** `NEW.col IS DISTINCT FROM OLD.col`, or 'unknown' when the existing row does not say. */
function changed(def: TableDef, column: string, oldRow: Row, newRow: Row, unknowns: string[]): Tri {
  const o = columnOperand(oldRow, column, def.columns, unknowns, 'row (set it to tell whether the update changes it)');
  const n = columnOperand(newRow, column, def.columns, unknowns);
  if (o.v === UNKNOWN || n.v === UNKNOWN) return 'unknown';
  if (o.v === null || n.v === null) return !(o.v === null && n.v === null);
  const eq = sqlEquals(o, n, unknowns);
  return eq === UNKNOWN ? 'unknown' : eq !== true;
}

function not(t: Tri): Tri {
  return t === 'unknown' ? t : !t;
}

/** The generated BEFORE UPDATE guards, which reject API users (anon / authenticated). */
function triggerChecks(def: TableDef, table: string, oldRow: Row, changes: Row, ctx: RuleContext): AccessCheck[] {
  const checks: AccessCheck[] = [];
  const newRow = { ...oldRow, ...changes };
  const soft = softDeleteColumn(def);
  if (soft && Object.prototype.hasOwnProperty.call(changes, soft)) {
    const unknowns: string[] = [];
    const moved = changed(def, soft, oldRow, newRow, unknowns);
    checks.push({
      name: `soft-delete guard on ${soft}`,
      result: not(moved),
      denial: 'error',
      why: moved === 'unknown'
        ? [...new Set(unknowns)].join('; ')
        : moved
          ? `${table}.${soft} can only be set by DELETE: an UPDATE cannot soft-delete or restore a row`
          : `${soft} does not change`,
    });
  }
  const managed = triggersOf(def).filter((t) => t?.kind === 'updated_at').map((t) => (t as unknown as { column: string }).column);
  for (const trigger of triggersOf(def)) {
    if (trigger?.kind !== 'lock_columns') continue;
    const lock = trigger as LockColumnsTrigger;
    const locked = Array.isArray(lock.except)
      ? Object.keys(changes).filter((c) => !lock.except!.includes(c) && !managed.includes(c))
      : (lock.columns ?? []).filter((c) => !managed.includes(c) && Object.prototype.hasOwnProperty.call(changes, c));
    const unknowns: string[] = [];
    const states = locked.map((c) => [c, changed(def, c, oldRow, newRow, unknowns)] as const);
    const hit = states.filter(([, s]) => s === true).map(([c]) => c);
    const maybe = states.filter(([, s]) => s === 'unknown').map(([c]) => c);
    if (hit.length === 0 && maybe.length === 0) continue;
    let result: Tri = hit.length > 0 ? false : 'unknown';
    let why = hit.length > 0 ? `${hit.map((c) => `${table}.${c}`).join(', ')} cannot be changed (lockColumns)` : [...new Set(unknowns)].join('; ');
    if (lock.unless !== undefined) {
      // The guard steps aside when `unless` is TRUE (NULL counts as false).
      const scope = { row: newRow, table, columns: def.columns, qualified: { new: newRow, old: oldRow }, uid: ctx.uid, claims: ctx.claims };
      const unless = evaluateSql(lock.unless, scope);
      if (unless.value === true) {
        result = true;
        why = `lockColumns steps aside: unless (${lock.unless.replace(/\s+/g, ' ').trim()}) is true`;
      } else if (unless.value === UNKNOWN) {
        result = 'unknown';
        why = `lockColumns unless: ${unless.unknowns.join('; ') || 'cannot be decided without a database'}`;
      }
    }
    checks.push({ name: `lockColumns${lock.name ? ` (${lock.name})` : ''}`, result, denial: 'error', why });
  }
  return checks;
}

function unsimulatedTriggers(def: TableDef, op: PolicyOperation): string[] {
  const names: string[] = [];
  for (const trigger of triggersOf(def)) {
    if (!trigger) continue;
    const t = trigger as { kind: string; name?: string; column?: string; events?: string[] };
    if (t.kind === 'custom') {
      if ((t.events ?? []).some((event) => event.endsWith(`_${op}`))) names.push(`custom trigger ${t.name ?? ''}`.trim());
    } else if (UNSIMULATED[t.kind]?.includes(op)) {
      const label = t.kind.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      names.push(t.column ? `${label}(${t.column})` : label);
    }
  }
  return names;
}

/** Custom BEFORE row triggers can rewrite the written row before WITH CHECK sees it. */
function rewritingTriggers(def: TableDef, op: PolicyOperation): string[] {
  return triggersOf(def)
    .filter((t) => t?.kind === 'custom' && ((t as { events?: string[] }).events ?? []).includes(`before_${op}`))
    .map((t) => (t as { name?: string }).name ?? 'custom');
}

function summarize(check: AccessCheck): string {
  return check.trace ? blame(check.trace) : check.why ?? '';
}

/**
 * Simulate one API request as `user` (`null`: an anonymous visitor) against the schema.
 * Throws when the table is not in the schema.
 */
export function simulateAccess(
  schema: SchemaDef,
  user: AccessUser | null,
  request: AccessRequest,
  world: SimulationWorld = {},
): AccessVerdict {
  const table = bareTable(request.table);
  const def = schema[table];
  if (!def) throw new Error(`[AccessNexus] simulate: table "${request.table}" is not in the schema`);
  const { op } = request;
  const row = request.row ?? {};
  const notes: string[] = [];

  if (def.enableRLS === false && !def.policies) {
    return {
      outcome: 'allow',
      reason: `RLS is off on ${table} (enableRLS: false): anon and authenticated read and write every row`,
      checks: [{ name: 'row level security', result: true, denial: 'error', why: 'RLS is off (enableRLS: false)' }],
      notes,
    };
  }

  const policies = (expandAllPolicy(def.policies ?? {}) ?? {}) as TablePolicies;
  const rows = world.rows ?? {};
  const uid = user?.id ?? null;
  const claims = jwtClaims(user);
  const contextFor = (target: Row): RuleContext => ({ schema, table, row: target, uid, claims, rows });

  const policyCheck = (policyOp: PolicyOperation, side: 'using' | 'check', target: Row, name: string, denial: 'error' | 'no_rows'): AccessCheck => {
    const rule = policies[policyOp] as PolicyRule | undefined;
    if (!rule) {
      const why = def.policies ? `${table} has no ${policyOp} policy: RLS denies ${policyOp} by default` : `${table} has no policies: RLS denies everything (service role only)`;
      return { name, result: false, denial, why };
    }
    if (user === null && policyRoleFor(policyOp, rule) === 'authenticated') {
      return { name, result: false, denial, why: `the ${policyOp} policy is granted TO authenticated: an anonymous request has no ${policyOp} policy` };
    }
    const trace = evaluateRule(rule, side, contextFor(target));
    return { name, result: trace.result, denial, trace };
  };

  const checks: AccessCheck[] = [];
  if (op === 'select') {
    checks.push(policyCheck('select', 'using', row, 'select USING', 'no_rows'));
  } else if (op === 'insert') {
    checks.push(policyCheck('insert', 'check', row, 'insert WITH CHECK', 'error'));
    if (request.returning) checks.push(policyCheck('select', 'using', row, 'select USING on the new row (RETURNING)', 'error'));
  } else if (op === 'update') {
    const changes = request.changes ?? {};
    const written = { ...row, ...changes };
    // A filtered UPDATE reads the table: the SELECT policy applies to the existing and the written row.
    checks.push(policyCheck('select', 'using', row, 'select USING on the existing row', 'no_rows'));
    checks.push(policyCheck('update', 'using', row, 'update USING on the existing row', 'no_rows'));
    checks.push(...triggerChecks(def, table, row, changes, contextFor(written)));
    checks.push(policyCheck('update', 'check', written, 'update WITH CHECK on the written row', 'error'));
    checks.push(policyCheck('select', 'using', written, 'select USING on the written row', 'error'));
  } else {
    checks.push(policyCheck('select', 'using', row, 'select USING on the existing row', 'no_rows'));
    checks.push(policyCheck('delete', 'using', row, 'delete USING on the existing row', 'no_rows'));
  }

  if (op === 'insert' || op === 'update') {
    const rewriting = rewritingTriggers(def, op);
    if (rewriting.length > 0) {
      notes.push(`custom trigger ${rewriting.join(', ')} runs before this ${op} and can change the written row: the simulation checks the row as sent`);
    }
  }
  const failed = checks.find((c) => c.result === false);
  const unknown = checks.find((c) => c.result === 'unknown');
  if (failed) {
    return { outcome: 'deny', denial: failed.denial, reason: `${failed.name} is false: ${summarize(failed)}`, checks, notes };
  }
  if (unknown) {
    return { outcome: 'undecided', reason: `${unknown.name} cannot be decided without a database: ${summarize(unknown)}`, checks, notes };
  }
  if (op !== 'select') {
    const skipped = unsimulatedTriggers(def, op);
    if (skipped.length > 0) notes.push(`not simulated, and able to reject this ${op}: ${skipped.join(', ')}`);
    if (op === 'delete' && softDeleteColumn(def)) notes.push(`soft delete: the row is kept with ${softDeleteColumn(def)} set`);
  }
  return { outcome: 'allow', reason: `${checks.map((c) => c.name).join(', ')}: passed`, checks, notes };
}

/** Text lines for a verdict's checks (the rule tree of each clause). */
export function renderChecks(verdict: AccessVerdict): string[] {
  return verdict.checks.flatMap((check) => {
    if (check.trace) return [`${check.name} → ${check.result}`, ...renderTrace(check.trace, 1)];
    return [`${check.name} → ${check.result}${check.why ? ` (${check.why})` : ''}`];
  });
}

/** A simulator bound to a schema and a set of existing rows. */
export interface AccessSimulator {
  /** Simulate one request as `user` (`null`: anonymous). */
  check(user: AccessUser | null, request: AccessRequest): AccessVerdict;
}

/**
 * Bind the schema and the rows that exist, then ask about requests. No database.
 *
 * @example
 * ```ts
 * import { createAccessSimulator } from 'accessnexus/testing';
 * import schema from './accessnexus.schema';
 *
 * const sim = createAccessSimulator(schema, { rows: { org_members: [{ org_id: ORG, user_id: ALICE.id, role: 'owner' }] } });
 * sim.check(ALICE, { op: 'select', table: 'projects', row: { org_id: ORG } }).outcome; // 'allow'
 * sim.check(null, { op: 'select', table: 'projects', row: { org_id: ORG } }).outcome;  // 'deny'
 * ```
 */
export function createAccessSimulator(schema: SchemaDef, world: SimulationWorld = {}): AccessSimulator {
  return { check: (user, request) => simulateAccess(schema, user, request, world) };
}
