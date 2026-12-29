// ============================================
// AccessNexus - Access tests
// A declarative list of "this user can / cannot do this", checked against the
// schema by the access simulator (no database). `accessnexus simulate` runs the
// file as a CI gate; `runAccessTests` is the same thing as a function.
// ============================================

import { expandAllPolicy } from '../core/policy/expand.js';
import type { PolicyOperation } from '../core/types/policy.js';
import type { SchemaDef, TableDef } from '../core/types/schema.js';
import type { AccessUser } from './claims.js';
import { renderChecks, simulateAccess } from './simulate.js';
import type { Row } from './sql.js';

export type AccessExpectation = 'allow' | 'deny';

/** One expectation: as this user, this request is allowed or denied. */
export interface AccessTestCase<Table extends string = string, R = Row, U extends string = string> {
  /** Shown in the report (default: `<as> can|cannot <op> <table>`). */
  name?: string;
  /** A key of `users`, or `'anon'` for a visitor who is not signed in. An array runs the test once per user. */
  as: U | 'anon' | Array<U | 'anon'>;
  op: PolicyOperation;
  table: Table;
  /**
   * `select` / `update` / `delete`: the existing row the request targets; `insert`: the row inserted.
   * Set every column the policy reads (`null` for SQL NULL): a column left out makes the test undecided.
   */
  row?: R;
  /** `update` only: the columns the request sets. */
  changes?: R;
  /** `insert` only: the request reads the row back (`.insert().select()`, the SDK's `create`), so the SELECT policy applies too. */
  returning?: boolean;
  expect: AccessExpectation;
}

/** The default export of `accessnexus.access.ts`. */
export interface AccessTestsDef {
  /** The people making requests, by name. */
  users?: Record<string, AccessUser>;
  /** Rows that exist, per table: memberships, profiles... whatever `belongsTo` / `sharesTenant` look up. */
  rows?: Record<string, Row[]>;
  tests: AccessTestCase[];
}

type NoInfer_<T> = [T][T extends unknown ? 0 : never];
type RowFor<T> = T extends TableDef<infer C> ? Partial<Record<keyof C & string, unknown>> : Row;

/**
 * `AccessTestsDef` typed by a schema: user names are checked, and table / column names when the
 * schema's type carries them (`defineSchema` usually returns the loose `SchemaDef`; `checkAccessTests`
 * validates them at run time either way).
 */
export interface AccessTestsInput<S extends SchemaDef, U extends string> {
  users?: Record<U, AccessUser>;
  rows?: { [T in keyof S & string]?: Array<RowFor<S[T]>> };
  tests: Array<{ [T in keyof S & string]: AccessTestCase<T, RowFor<S[T]>, NoInfer_<U>> }[keyof S & string]>;
}

/**
 * Define access tests: who can and cannot do what, proven against the schema
 * without a database. Default-export it from `accessnexus.access.ts`;
 * `accessnexus simulate` runs it and exits 1 when an expectation fails.
 *
 * @example
 * ```ts
 * import { defineAccessTests } from 'accessnexus';
 * import schema from './accessnexus.schema';
 *
 * const ALICE = '00000000-0000-4000-8000-000000000001';
 * const BOB = '00000000-0000-4000-8000-000000000002';
 *
 * export default defineAccessTests(schema, {
 *   users: { alice: { id: ALICE }, bob: { id: BOB } },
 *   tests: [
 *     { as: 'alice', op: 'select', table: 'notes', row: { owner_id: ALICE }, expect: 'allow' },
 *     { as: ['bob', 'anon'], op: 'select', table: 'notes', row: { owner_id: ALICE }, expect: 'deny' },
 *     { as: 'bob', op: 'insert', table: 'notes', row: { owner_id: ALICE }, expect: 'deny' },
 *   ],
 * });
 * ```
 */
export function defineAccessTests<S extends SchemaDef, U extends string = never>(schema: S, tests: AccessTestsInput<S, U>): AccessTestsDef;
/** Untyped form (Database mode, or tests built at runtime). */
export function defineAccessTests(tests: AccessTestsDef): AccessTestsDef;
export function defineAccessTests(arg1: unknown, arg2?: unknown): AccessTestsDef {
  return (arg2 ?? arg1) as AccessTestsDef;
}

// ---- Validation ----

/** A problem in an access-tests definition (same shape as a schema issue). */
export interface AccessTestIssue {
  severity: 'error';
  code: 'ACCESS_TEST_INVALID' | 'ACCESS_UNKNOWN_TABLE' | 'ACCESS_UNKNOWN_COLUMN' | 'ACCESS_UNKNOWN_USER';
  /** Location in the definition, e.g. `tests[2].row.owner_id`. */
  path: string;
  message: string;
  hint?: string;
}

const OPERATIONS: readonly PolicyOperation[] = ['select', 'insert', 'update', 'delete'];
const TEST_KEYS = new Set(['name', 'as', 'op', 'table', 'row', 'changes', 'returning', 'expect']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Static checks of an access-tests definition against the schema. Empty when it can run. */
export function checkAccessTests(schema: SchemaDef, def: unknown): AccessTestIssue[] {
  const issues: AccessTestIssue[] = [];
  const add = (code: AccessTestIssue['code'], path: string, message: string, hint?: string) =>
    issues.push({ severity: 'error', code, path, message, ...(hint ? { hint } : {}) });
  const tables = Object.keys(schema);

  if (!isPlainObject(def)) {
    add('ACCESS_TEST_INVALID', '', 'the access tests file must export an object', 'Default-export defineAccessTests(schema, { users, rows, tests }).');
    return issues;
  }
  for (const key of Object.keys(def)) {
    if (key !== 'users' && key !== 'rows' && key !== 'tests') add('ACCESS_TEST_INVALID', key, `unknown key "${key}"`, 'Allowed keys: users, rows, tests.');
  }

  const users = def.users;
  if (users !== undefined && !isPlainObject(users)) add('ACCESS_TEST_INVALID', 'users', 'users must be an object of name → { id, ... }');
  const userNames = new Set<string>();
  if (isPlainObject(users)) {
    for (const [name, user] of Object.entries(users)) {
      userNames.add(name);
      if (name === 'anon') add('ACCESS_TEST_INVALID', 'users.anon', '"anon" is reserved for the visitor who is not signed in', 'Rename the user; use `as: \'anon\'` without declaring it.');
      if (!isPlainObject(user) || typeof user.id !== 'string' || !UUID_RE.test(user.id)) {
        add('ACCESS_TEST_INVALID', `users.${name}.id`, `user "${name}" needs an id that is a uuid`, "Example: { id: '00000000-0000-4000-8000-000000000001' }.");
      }
    }
  }

  const checkTable = (table: unknown, path: string): TableDef | undefined => {
    if (typeof table !== 'string' || !Object.prototype.hasOwnProperty.call(schema, table.replace(/^public\./, ''))) {
      add('ACCESS_UNKNOWN_TABLE', path, `table ${JSON.stringify(table)} is not in the schema`, `Tables: ${tables.join(', ')}.`);
      return undefined;
    }
    return schema[table.replace(/^public\./, '')];
  };
  const checkRow = (row: unknown, table: TableDef | undefined, tableName: string, path: string): void => {
    if (!isPlainObject(row)) {
      add('ACCESS_TEST_INVALID', path, 'a row must be an object of column → value');
      return;
    }
    const columns = table?.columns ? Object.keys(table.columns) : [];
    if (columns.length === 0) return; // Database mode: columns live in the database types
    for (const column of Object.keys(row)) {
      if (!columns.includes(column)) add('ACCESS_UNKNOWN_COLUMN', `${path}.${column}`, `"${column}" is not a column of ${tableName}`, `Columns: ${columns.join(', ')}.`);
    }
  };

  const rows = def.rows;
  if (rows !== undefined && !isPlainObject(rows)) add('ACCESS_TEST_INVALID', 'rows', 'rows must be an object of table → array of rows');
  if (isPlainObject(rows)) {
    for (const [table, list] of Object.entries(rows)) {
      const tableDef = checkTable(table, `rows.${table}`);
      if (!Array.isArray(list)) {
        add('ACCESS_TEST_INVALID', `rows.${table}`, 'must be an array of rows');
        continue;
      }
      list.forEach((row, i) => checkRow(row, tableDef, table, `rows.${table}[${i}]`));
    }
  }

  const tests = def.tests;
  if (!Array.isArray(tests) || tests.length === 0) {
    add('ACCESS_TEST_INVALID', 'tests', 'tests must be a non-empty array', "Example: { as: 'anon', op: 'select', table: 'notes', row: { owner_id: ALICE }, expect: 'deny' }.");
    return issues;
  }
  tests.forEach((test, i) => {
    const path = `tests[${i}]`;
    if (!isPlainObject(test)) {
      add('ACCESS_TEST_INVALID', path, 'a test must be an object');
      return;
    }
    for (const key of Object.keys(test)) {
      if (!TEST_KEYS.has(key)) add('ACCESS_TEST_INVALID', `${path}.${key}`, `unknown key "${key}"`, `Allowed keys: ${[...TEST_KEYS].join(', ')}.`);
    }
    const actors = Array.isArray(test.as) ? test.as : [test.as];
    if (actors.length === 0) add('ACCESS_TEST_INVALID', `${path}.as`, 'as needs at least one user');
    for (const actor of actors) {
      if (typeof actor !== 'string' || (actor !== 'anon' && !userNames.has(actor))) {
        add('ACCESS_UNKNOWN_USER', `${path}.as`, `user ${JSON.stringify(actor)} is not declared in users`, `Use 'anon' or one of: ${[...userNames].join(', ') || '(no users declared)'}.`);
      }
    }
    if (!OPERATIONS.includes(test.op as PolicyOperation)) add('ACCESS_TEST_INVALID', `${path}.op`, `op must be one of ${OPERATIONS.join(', ')}`);
    if (test.expect !== 'allow' && test.expect !== 'deny') add('ACCESS_TEST_INVALID', `${path}.expect`, "expect must be 'allow' or 'deny'");
    if (test.name !== undefined && typeof test.name !== 'string') add('ACCESS_TEST_INVALID', `${path}.name`, 'name must be a string');
    const tableDef = checkTable(test.table, `${path}.table`);
    const tableName = String(test.table);
    if (test.row !== undefined) checkRow(test.row, tableDef, tableName, `${path}.row`);
    if (test.changes !== undefined) {
      if (test.op !== 'update') add('ACCESS_TEST_INVALID', `${path}.changes`, 'changes only applies to op: \'update\'', 'For an insert, put the columns in row.');
      checkRow(test.changes, tableDef, tableName, `${path}.changes`);
    }
    if (test.returning !== undefined && (test.op !== 'insert' || typeof test.returning !== 'boolean')) {
      add('ACCESS_TEST_INVALID', `${path}.returning`, 'returning is a boolean and only applies to op: \'insert\'');
    }
  });
  return issues;
}

// ---- Running ----

export interface AccessTestResult {
  name: string;
  /** The user the request ran as (`anon` or a key of `users`). */
  as: string;
  op: PolicyOperation;
  table: string;
  expect: AccessExpectation;
  /** `undecided`: a rule needs a database to be evaluated. It fails the test: nothing was proven. */
  actual: 'allow' | 'deny' | 'undecided';
  pass: boolean;
  /** For a denial: `error` (42501) or `no_rows` (zero rows, no error). */
  denial?: 'error' | 'no_rows';
  /** What decided the outcome. */
  reason: string;
  /** Every clause evaluated, as indented text. */
  trace: string[];
  notes: string[];
}

export interface AccessTestReport {
  summary: { total: number; passed: number; failed: number; undecided: number };
  results: AccessTestResult[];
  /** `<table>.<op>` policies no test exercises. */
  untested: string[];
}

/**
 * Run access tests against the schema. No database: every answer comes from the
 * policy rules. Throws when the definition is invalid (see `checkAccessTests`).
 */
export function runAccessTests(schema: SchemaDef, def: AccessTestsDef): AccessTestReport {
  const issues = checkAccessTests(schema, def);
  if (issues.length > 0) {
    throw new Error(`[AccessNexus] invalid access tests:\n${issues.map((issue) => `  ${issue.path}: ${issue.message}`).join('\n')}`);
  }
  const users = def.users ?? {};
  const results: AccessTestResult[] = [];
  const covered = new Set<string>();
  for (const test of def.tests) {
    const table = test.table.replace(/^public\./, '');
    covered.add(`${table}.${test.op}`);
    for (const actor of Array.isArray(test.as) ? test.as : [test.as]) {
      const verdict = simulateAccess(
        schema,
        actor === 'anon' ? null : users[actor]!,
        { op: test.op, table, row: test.row, changes: test.changes, returning: test.returning },
        { rows: def.rows },
      );
      const fallback = `${actor} ${test.expect === 'allow' ? 'can' : 'cannot'} ${test.op} ${table}`;
      results.push({
        name: test.name ? (Array.isArray(test.as) && test.as.length > 1 ? `${test.name} (${actor})` : test.name) : fallback,
        as: actor,
        op: test.op,
        table,
        expect: test.expect,
        actual: verdict.outcome,
        pass: verdict.outcome === test.expect,
        ...(verdict.denial ? { denial: verdict.denial } : {}),
        reason: verdict.reason,
        trace: renderChecks(verdict),
        notes: verdict.notes,
      });
    }
  }
  const untested: string[] = [];
  for (const [table, tableDef] of Object.entries(schema)) {
    const policies = (expandAllPolicy(tableDef.policies ?? {}) ?? {}) as Record<string, unknown>;
    for (const op of OPERATIONS) {
      if (policies[op] && !covered.has(`${table}.${op}`)) untested.push(`${table}.${op}`);
    }
  }
  const undecided = results.filter((r) => r.actual === 'undecided').length;
  const passed = results.filter((r) => r.pass).length;
  return {
    summary: { total: results.length, passed, failed: results.length - passed - undecided, undecided },
    results,
    untested,
  };
}
