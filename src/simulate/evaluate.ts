// ============================================
// AccessNexus - Access simulation: policy rule evaluation
// Evaluates one PolicyRule against one row, for one request, mirroring the SQL
// the Supabase adapter emits for it (`ruleToSQL` / `ruleToCheckSQL`). Results
// are three-valued: true, false or 'unknown' (cannot be decided without a
// database). 'unknown' never counts as allowed or as denied.
// ============================================

import type { ColumnInput } from '../core/types/columns.js';
import type {
  BelongsToRule,
  CustomRule,
  MatchesFieldRule,
  OwnerRule,
  PolicyRule,
  RoleRule,
  SharesTenantRule,
  WithCheckRule,
} from '../core/types/policy.js';
import type { SchemaDef } from '../core/types/schema.js';
import { UNKNOWN, and3, columnOperand, evaluateSql, or3, sqlEquals, type Operand, type Row, type SqlScope, type Unknown } from './sql.js';

export type Tri = true | false | 'unknown';

/** One evaluated rule, with the rules it combines. */
export interface TraceNode {
  /** The rule as written in the schema, e.g. `isOwner('user_id')`. */
  rule: string;
  result: Tri;
  /** Why, in a few words. */
  why?: string;
  children?: TraceNode[];
}

export interface RuleContext {
  schema: SchemaDef;
  table: string;
  /** The row the clause is evaluated against (existing row for USING, written row for WITH CHECK). */
  row: Row;
  /** `auth.uid()`; null for an anonymous request. */
  uid: string | null;
  /** `auth.jwt()`. */
  claims: Record<string, unknown>;
  /** Rows that exist in other tables (membership and profile lookups read these). */
  rows: Record<string, Row[]>;
}

type Truth = boolean | null | Unknown;

/** A policy clause passes only when it is TRUE: SQL NULL denies like FALSE. */
function tri(value: Truth): Tri {
  if (value === UNKNOWN) return 'unknown';
  return value === true;
}

function show(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

function quote(s: string): string {
  return `'${s}'`;
}

/** Fixture and schema lookups ignore a `public.` qualifier. */
export function bareTable(table: string): string {
  return table.replace(/^public\./, '');
}

function columnsOf(schema: SchemaDef, table: string): Record<string, ColumnInput> | undefined {
  return schema[bareTable(table)]?.columns;
}

function scopeOf(ctx: RuleContext): SqlScope {
  return { row: ctx.row, table: ctx.table, columns: columnsOf(ctx.schema, ctx.table), uid: ctx.uid, claims: ctx.claims };
}

const NOT_SIGNED_IN = 'no signed-in user: auth.uid() is NULL';

/** The label of a rule: how it reads in the schema. */
export function describeRule(rule: PolicyRule): string {
  switch (rule.kind) {
    case 'authenticated':
      return 'isAuthenticated()';
    case 'public':
      return 'public()';
    case 'none':
      return 'none()';
    case 'owner':
      return `isOwner(${quote((rule as OwnerRule).column)})`;
    case 'role':
      return `hasRole(${quote((rule as RoleRule).role)})`;
    case 'belongs_to': {
      const r = rule as BelongsToRule;
      if (!r.through) return `belongsTo(${quote(r.column)})`;
      const where = Object.entries(r.through.where ?? {})
        .map(([col, val]) => `${col} in [${(Array.isArray(val) ? val : [val]).join(', ')}]`)
        .join(' and ');
      return `belongsTo(${quote(r.column)}, ${r.through.table}${where ? ` where ${where}` : ''})`;
    }
    case 'shares_tenant': {
      const r = rule as SharesTenantRule;
      return `sharesTenant(${quote(r.column)}, ${r.membership.table})`;
    }
    case 'matches_field': {
      const r = rule as MatchesFieldRule;
      return `matchesField(${quote(r.fieldA)}, ${quote(r.fieldB)})`;
    }
    case 'custom': {
      const sql = (rule as CustomRule).expression.replace(/\s+/g, ' ').trim();
      return `custom("${sql.length > 90 ? `${sql.slice(0, 87)}...` : sql}")`;
    }
    case 'any':
      return 'any';
    case 'all':
      return 'all';
    case 'with_check':
      return 'withCheck';
    default:
      return rule.kind;
  }
}

function leaf(rule: PolicyRule, value: Truth, why: string | undefined, unknowns: string[]): TraceNode {
  const result = tri(value);
  const node: TraceNode = { rule: describeRule(rule), result };
  const text = result === 'unknown' ? [...new Set(unknowns)].join('; ') || 'cannot be decided without a database' : why;
  if (text) node.why = text;
  return node;
}

/** Does a membership row match `conditions` (all of them)? */
function rowMatches(conditions: Array<[Operand, Operand]>, unknowns: string[]): Truth {
  return and3(conditions.map(([a, b]) => sqlEquals(a, b, unknowns)));
}

function evaluateOwner(rule: OwnerRule, ctx: RuleContext): TraceNode {
  if (ctx.uid === null) return leaf(rule, false, NOT_SIGNED_IN, []);
  const unknowns: string[] = [];
  const value = columnOperand(ctx.row, rule.column, columnsOf(ctx.schema, ctx.table), unknowns);
  const result = sqlEquals({ v: ctx.uid, t: 'uuid' }, { v: value.v, t: value.t ?? 'uuid' }, unknowns);
  return leaf(rule, result, `${rule.column} is ${show(value.v)}, auth.uid() is ${ctx.uid}`, unknowns);
}

function evaluateRole(rule: RoleRule, ctx: RuleContext): TraceNode {
  const meta = ctx.claims.app_metadata;
  const role = meta !== null && typeof meta === 'object' ? (meta as Record<string, unknown>).role : undefined;
  const actual = typeof role === 'string' || typeof role === 'number' || typeof role === 'boolean' ? String(role) : null;
  return leaf(rule, actual === null ? null : actual === rule.role, `app_metadata.role is ${actual === null ? 'not set' : quote(actual)}`, []);
}

function evaluateBelongsTo(rule: BelongsToRule, ctx: RuleContext): TraceNode {
  if (ctx.uid === null) return leaf(rule, false, NOT_SIGNED_IN, []);
  const unknowns: string[] = [];
  const uid: Operand = { v: ctx.uid, t: 'uuid' };
  const value = columnOperand(ctx.row, rule.column, columnsOf(ctx.schema, ctx.table), unknowns);
  // Without `through`: the caller's profiles row carries the same group id.
  const lookup = rule.through
    ? { table: rule.through.table, group: rule.through.foreignKey, user: rule.through.localKey, where: rule.through.where ?? {} }
    : { table: 'profiles', group: rule.column, user: 'id', where: {} as Record<string, string | string[]> };
  const members = ctx.rows[bareTable(lookup.table)] ?? [];
  const columns = columnsOf(ctx.schema, lookup.table);
  const where = `${bareTable(lookup.table)} row`;
  const result = or3(
    members.map((m) => {
      const mine = sqlEquals(columnOperand(m, lookup.user, columns, unknowns, `a ${where}`), uid, unknowns);
      // A row of someone else never matches, whatever its other columns hold.
      if (mine === false || mine === null) return false;
      const filters = Object.entries(lookup.where).map(([col, val]) =>
        or3((Array.isArray(val) ? val : [val]).map((v) => sqlEquals(columnOperand(m, col, columns, unknowns, `a ${where}`), { v }, unknowns))));
      return and3([mine, rowMatches([[columnOperand(m, lookup.group, columns, unknowns, `a ${where}`), value]], unknowns), ...filters]);
    }),
  );
  const filterText = Object.entries(lookup.where)
    .map(([col, val]) => ` and ${col} in [${(Array.isArray(val) ? val : [val]).join(', ')}]`)
    .join('');
  const why = result === true
    ? `${where} found for the user`
    : members.length === 0
      ? `no rows given for ${bareTable(lookup.table)}`
      : `no ${where} with ${lookup.user} = ${ctx.uid} and ${lookup.group} = ${show(value.v)}${filterText}`;
  return leaf(rule, result, why, unknowns);
}

function evaluateSharesTenant(rule: SharesTenantRule, ctx: RuleContext): TraceNode {
  if (ctx.uid === null) return leaf(rule, false, NOT_SIGNED_IN, []);
  const unknowns: string[] = [];
  const m = rule.membership;
  const uid: Operand = { v: ctx.uid, t: 'uuid' };
  const value = columnOperand(ctx.row, rule.column, columnsOf(ctx.schema, ctx.table), unknowns);
  const members = ctx.rows[bareTable(m.table)] ?? [];
  const columns = columnsOf(ctx.schema, m.table);
  const where = `a ${bareTable(m.table)} row`;
  const col = (row: Row, name: string) => columnOperand(row, name, columns, unknowns, where);
  const pairs: Truth[] = [];
  for (const me of members) {
    const mine = sqlEquals(col(me, m.userColumn), uid, unknowns);
    if (mine === false || mine === null) continue;
    for (const them of members) {
      pairs.push(and3([mine, sqlEquals(col(them, m.userColumn), value, unknowns), sqlEquals(col(them, m.tenantColumn), col(me, m.tenantColumn), unknowns)]));
    }
  }
  const result = or3(pairs);
  const why = result === true
    ? `${show(value.v)} and the user share a ${m.tenantColumn}`
    : members.length === 0
      ? `no rows given for ${bareTable(m.table)}`
      : `${show(value.v)} and ${ctx.uid} share no ${m.tenantColumn} in ${bareTable(m.table)}`;
  return leaf(rule, result, why, unknowns);
}

function evaluateSqlRule(rule: PolicyRule, sql: string, ctx: RuleContext): TraceNode {
  const { value, unknowns } = evaluateSql(sql, scopeOf(ctx));
  return leaf(rule, value, value === null ? 'the expression is NULL' : undefined, unknowns);
}

function combine(rule: string, kind: 'any' | 'all', children: TraceNode[]): TraceNode {
  let result: Tri;
  if (children.length === 0) result = 'unknown';
  else if (kind === 'any') result = children.some((c) => c.result === true) ? true : children.some((c) => c.result === 'unknown') ? 'unknown' : false;
  else result = children.some((c) => c.result === false) ? false : children.some((c) => c.result === 'unknown') ? 'unknown' : true;
  const node: TraceNode = { rule, result, children };
  if (children.length === 0) node.why = `${kind}([]) has no rules`;
  return node;
}

/**
 * Evaluate `rule` as a USING clause (`side: 'using'`, which existing rows are visible or targeted)
 * or as a WITH CHECK clause (`side: 'check'`, what may be written).
 */
export function evaluateRule(rule: PolicyRule, side: 'using' | 'check', ctx: RuleContext): TraceNode {
  switch (rule.kind) {
    case 'authenticated':
      return leaf(rule, ctx.uid !== null, ctx.uid === null ? NOT_SIGNED_IN : undefined, []);
    case 'public':
      return leaf(rule, true, undefined, []);
    case 'none':
      return leaf(rule, false, 'nobody through the API', []);
    case 'owner':
      return evaluateOwner(rule as OwnerRule, ctx);
    case 'role':
      return evaluateRole(rule as RoleRule, ctx);
    case 'belongs_to':
      return evaluateBelongsTo(rule as BelongsToRule, ctx);
    case 'shares_tenant':
      return evaluateSharesTenant(rule as SharesTenantRule, ctx);
    case 'matches_field': {
      const r = rule as MatchesFieldRule;
      return evaluateSqlRule(rule, `(${r.fieldA}) = (${r.fieldB})`, ctx);
    }
    case 'custom':
      return evaluateSqlRule(rule, (rule as CustomRule).expression, ctx);
    case 'any':
    case 'all': {
      const rules = ((rule as { rules?: PolicyRule[] }).rules ?? []) as PolicyRule[];
      return combine(rule.kind, rule.kind, rules.map((sub) => evaluateRule(sub, side, ctx)));
    }
    case 'with_check': {
      const r = rule as WithCheckRule;
      if (side === 'using') return evaluateRule(r.using, 'using', ctx);
      if (r.mode === 'replace') return evaluateRule(r.check, 'check', ctx);
      return combine('withCheck (using AND check)', 'all', [evaluateRule(r.using, 'check', ctx), evaluateRule(r.check, 'check', ctx)]);
    }
    default:
      return { rule: rule.kind, result: 'unknown', why: `rule kind "${rule.kind}" is not simulated` };
  }
}

/** The rule (and reason) that decided a trace: the first failing branch of an AND, every branch of a failed OR. */
export function blame(node: TraceNode): string {
  if (!node.children || node.children.length === 0) return node.why ? `${node.rule}: ${node.why}` : node.rule;
  const decisive = node.children.filter((c) => c.result === node.result);
  const isAll = node.rule !== 'any';
  // all → false / unknown and any → true are decided by one branch; any → false needs every branch.
  if ((isAll && node.result !== true) || (!isAll && node.result === true)) return blame(decisive[0] ?? node.children[0]!);
  const parts = (node.result === 'unknown' ? decisive : node.children).map(blame);
  const shown = parts.slice(0, 3).join('; ');
  return parts.length > 3 ? `${shown}; and ${parts.length - 3} more` : shown;
}

const MARK: Record<string, string> = { true: 'true', false: 'false', unknown: 'unknown' };

/** Indented text lines for a trace. */
export function renderTrace(node: TraceNode, depth = 0): string[] {
  const line = `${'  '.repeat(depth)}${node.rule} → ${MARK[String(node.result)]}${node.why ? ` (${node.why})` : ''}`;
  return [line, ...(node.children ?? []).flatMap((child) => renderTrace(child, depth + 1))];
}
