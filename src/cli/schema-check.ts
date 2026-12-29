// ============================================
// AccessNexus CLI - Schema checks
// Static checks run by `validate`, `generate`, `diff` and `push` before any SQL
// is produced. Catches the mistakes that would otherwise only surface as a
// Postgres error at push time (or worse, as an open table in production).
// ============================================

import { withExpandedPolicies } from '../core/policy/expand.js';
import { triggerSuffixes } from '../core/triggers/names.js';
import { closest } from './args.js';
import type { SchemaIssue } from './output.js';

const POLICY_OPERATIONS = ['select', 'insert', 'update', 'delete'] as const;

/** Options accepted by table() / Database-mode table configs. */
const TABLE_KEYS = [
  'columns', 'primaryKey', 'compositePrimaryKey', 'references', 'onDelete', 'policies', 'triggers', 'enableRLS', 'indexes', 'softDelete',
  'realtime',
] as const;

/** Rule kinds that make sense on realtime.messages (no row of a user table there). */
const CHANNEL_RULE_KINDS = new Set(['authenticated', 'public', 'none', 'role', 'custom', 'any', 'all']);
const CHANNEL_KEYS = ['topic', 'table', 'broadcast', 'presence'];
const CHANNEL_ACCESS_KEYS = ['receive', 'send'];
/** Fixed topic, or a prefix plus one trailing {param}. */
const CHANNEL_TOPIC = /^[A-Za-z0-9:_.-]+$|^[A-Za-z0-9:_.-]*\{[a-z][a-z0-9_]*\}$/;

const SCALAR_TYPES = new Set([
  'uuid', 'text', 'varchar', 'int', 'smallint', 'bigint', 'serial', 'float', 'decimal', 'numeric',
  'boolean', 'json', 'jsonb', 'date', 'timestamp', 'timestamptz', 'time',
  'text[]', 'int[]', 'uuid[]',
]);

const TRIGGER_EVENTS = new Set([
  'before_insert', 'after_insert', 'before_update', 'after_update', 'before_delete', 'after_delete',
]);

// One optional leading underscore (`_pix_crc16`, `_internal`): still a valid
// unquoted Postgres identifier, and common for helper functions.
const IDENTIFIER = /^_?[a-z][a-z0-9_]*$/;

const FK_ACTIONS = new Set(['cascade', 'set null', 'restrict', 'no action']);

/** Bare words that are valid SQL default expressions on their own. */
const DEFAULT_KEYWORDS = new Set([
  'true', 'false', 'null', 'current_timestamp', 'current_date', 'current_time', 'localtime',
  'localtimestamp', 'current_user', 'session_user', 'current_role',
]);

/**
 * Postgres reserved keywords (reserved + "can be function or type name"):
 * not usable as unquoted table/column names. AccessNexus emits identifiers
 * unquoted, so these must be renamed.
 */
const RESERVED_WORDS = new Set([
  'all', 'analyse', 'analyze', 'and', 'any', 'array', 'as', 'asc', 'asymmetric', 'authorization',
  'binary', 'both', 'case', 'cast', 'check', 'collate', 'collation', 'column', 'concurrently',
  'constraint', 'create', 'cross', 'current_catalog', 'current_date', 'current_role',
  'current_schema', 'current_time', 'current_timestamp', 'current_user', 'default', 'deferrable',
  'desc', 'distinct', 'do', 'else', 'end', 'except', 'false', 'fetch', 'for', 'foreign', 'freeze',
  'from', 'full', 'grant', 'group', 'having', 'ilike', 'in', 'initially', 'inner', 'intersect',
  'into', 'is', 'isnull', 'join', 'lateral', 'leading', 'left', 'like', 'limit', 'localtime',
  'localtimestamp', 'natural', 'not', 'notnull', 'null', 'offset', 'on', 'only', 'or', 'order',
  'outer', 'overlaps', 'placing', 'primary', 'references', 'returning', 'right', 'select',
  'session_user', 'similar', 'some', 'symmetric', 'system_user', 'table', 'tablesample', 'then',
  'to', 'trailing', 'true', 'union', 'unique', 'user', 'using', 'variadic', 'verbose', 'when',
  'where', 'window', 'with',
]);

/** Suggest a non-reserved replacement for a reserved identifier. */
function reservedHint(name: string, kind: 'table' | 'column'): string {
  const suggestion = kind === 'table' ? `${name}s` : `${name}_value`;
  const example = name === 'order' ? 'orders' : name === 'user' ? (kind === 'table' ? 'users' : 'user_id') : suggestion;
  return `"${name}" is a reserved SQL keyword. Rename it, e.g. "${example}".`;
}
const PLAIN_COLUMN = /^[a-z_][a-z0-9_]*$/i;

/** Common type names agents reach for, mapped to the AccessNexus spelling. */
const TYPE_SUGGESTIONS: Readonly<Record<string, string>> = {
  string: 'text',
  integer: 'int',
  int4: 'int',
  int8: 'bigint',
  number: 'float',
  numeric: 'decimal',
  bool: 'boolean',
  datetime: 'timestamptz',
  timestamp_with_time_zone: 'timestamptz',
  'timestamp with time zone': 'timestamptz',
  object: 'jsonb',
};

export interface SchemaSummary {
  mode: 'manual' | 'database';
  tables: Array<{
    name: string;
    columns: number;
    primaryKey: string | null;
    rls: boolean;
    policies: string[];
    /** `name` is the trigger's explicit name, or null when the generator derives it. */
    triggers: Array<{ kind: string; name: string | null }>;
    /** Realtime publication: true/false as declared, null when the table leaves it unmanaged. */
    realtime: boolean | null;
  }>;
  rpcs: string[];
  /** Channel names declared in defineSchema(..., { channels }). */
  channels: string[];
  /** Edge Function names declared in defineSchema(..., { functions }). */
  functions: string[];
}

interface Ctx {
  schema: Record<string, any>;
  manual: boolean;
  /** Prefix of the generated names (`naming.policyPrefix`). */
  policyPrefix: string;
  issues: SchemaIssue[];
  /** Dedupe keys for issues that would otherwise repeat once per rule. */
  reported: Set<string>;
}

/** Columns declared for a table (empty in Database mode). */
function columnsOf(def: any): Record<string, unknown> {
  return def && typeof def.columns === 'object' && def.columns !== null ? def.columns : {};
}

function hasColumns(def: any): boolean {
  return Object.keys(columnsOf(def)).length > 0;
}

function columnType(input: unknown): string | undefined {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object' && typeof (input as any).type === 'string') return (input as any).type;
  return undefined;
}

function baseOf(type: string): string {
  return type.endsWith('?') ? type.slice(0, -1) : type;
}

function isValidType(type: string): boolean {
  const base = baseOf(type);
  return SCALAR_TYPES.has(base) || /^enum\(.+\)$/.test(base) || /^numeric\(\d+(,\d+)?\)$/.test(base)
    || /^enum:[a-z_][a-z0-9_]*$/.test(base);
}

/** Shared enums declared with defineSchema(..., { enums }). */
let declaredEnums: Record<string, readonly string[]> = {};

/** `enum:<name>` must name an enum of `defineSchema(..., { enums })`. */
function checkNamedEnum(ctx: Ctx, path: string, type: unknown): void {
  if (typeof type !== 'string') return;
  const m = /^enum:([a-z_][a-z0-9_]*)$/.exec(baseOf(type));
  if (!m || m[1] in declaredEnums) return;
  push(ctx, {
    severity: 'error',
    code: 'UNKNOWN_ENUM',
    path,
    message: `"${type}" names enum "${m[1]}", which is not declared`,
    hint: `Declare it: const ${m[1]} = defineEnum('${m[1]}', [...]) and defineSchema(tables, { enums: [${m[1]}] }).`
      + (Object.keys(declaredEnums).length > 0 ? ` Declared: ${Object.keys(declaredEnums).join(', ')}.` : ''),
  });
}

/** An RPC type may also be `'table.column'` (that column's type, enums included). */
function isRpcType(ctx: Ctx, type: string): boolean {
  if (isValidType(type)) return true;
  const m = /^([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)$/.exec(baseOf(type));
  return !!m && hasColumns(ctx.schema[m[1]]) && m[2] in columnsOf(ctx.schema[m[1]]);
}

/** Values of an `enum('a','b')` column type, or undefined for other types. */
function enumValuesOf(type: string | undefined): string[] | undefined {
  const named = type === undefined ? undefined : /^enum:([a-z_][a-z0-9_]*)$/.exec(baseOf(type))?.[1];
  if (named) return declaredEnums[named] ? [...declaredEnums[named]] : undefined;
  return type === undefined ? undefined : /^enum\((.*)\)$/.exec(baseOf(type))?.[1]
    .split(',')
    .map((v) => v.trim().replace(/^['"]|['"]$/g, ''));
}

/** Describe the schema for `validate` output. */
export function summarizeSchema(schema: Record<string, any>): SchemaSummary {
  const entries = Object.entries(schema);
  const manual = entries.length === 0 || entries.some(([, def]) => hasColumns(def));
  return {
    mode: manual ? 'manual' : 'database',
    tables: entries.map(([name, def]) => ({
      name,
      columns: Object.keys(columnsOf(def)).length,
      primaryKey: typeof def?.primaryKey === 'string' ? def.primaryKey : null,
      rls: def?.enableRLS !== false,
      policies: def?.policies ? POLICY_OPERATIONS.filter((op) => def.policies[op]) : [],
      triggers: Array.isArray(def?.triggers)
        ? def.triggers.map((t: any) => ({ kind: String(t?.kind ?? 'unknown'), name: typeof t?.name === 'string' ? t.name : null }))
        : [],
      realtime: def?.realtime === undefined ? null : !!def.realtime,
    })),
    rpcs: Object.keys(((schema as any).__rpcs as Record<string, unknown> | undefined) ?? {}),
    channels: Object.keys(((schema as any).__channels as Record<string, unknown> | undefined) ?? {}),
    functions: Object.keys(((schema as any).__functions as Record<string, unknown> | undefined) ?? {}),
  };
}

/**
 * Check a loaded schema and return every problem found (errors first).
 * Errors mean the generated SQL would be wrong or fail to apply; warnings flag
 * risky-but-valid choices (e.g. a table with RLS disabled).
 */
export function checkSchema(schema: unknown, options: { policyPrefix?: string } = {}): SchemaIssue[] {
  const issues: SchemaIssue[] = [];

  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    issues.push({
      severity: 'error',
      code: 'SCHEMA_NOT_AN_OBJECT',
      path: '(default export)',
      message: 'The schema file must `export default defineSchema({ ... })`',
      hint: 'Wrap your tables in defineSchema() and export it as the default export.',
    });
    return issues;
  }

  // `policies.all` is expanded by table()/defineSchema; expand it here too for
  // a schema object built by hand, so every check sees one rule per operation.
  const record = Object.fromEntries(
    Object.entries(schema as Record<string, any>).map(([name, def]) => [name, withExpandedPolicies(def)]),
  ) as Record<string, any>;
  const rawRpcs = (schema as any).__rpcs;
  if (rawRpcs) Object.defineProperty(record, '__rpcs', { value: rawRpcs, enumerable: false });
  const rawChannels = (schema as any).__channels;
  if (rawChannels) Object.defineProperty(record, '__channels', { value: rawChannels, enumerable: false });
  declaredEnums = ((schema as any).__enums as Record<string, readonly string[]> | undefined) ?? {};
  const rawFunctions = (schema as any).__functions;
  if (rawFunctions) Object.defineProperty(record, '__functions', { value: rawFunctions, enumerable: false });
  const entries = Object.entries(record);
  if (entries.length === 0) {
    issues.push({
      severity: 'warning',
      code: 'SCHEMA_EMPTY',
      path: '(schema)',
      message: 'The schema defines no tables',
      hint: 'Add tables with table({ columns, primaryKey, policies }).',
    });
    return issues;
  }

  const ctx: Ctx = {
    schema: record,
    manual: entries.some(([, def]) => hasColumns(def)),
    policyPrefix: options.policyPrefix ?? 'accessnexus',
    issues,
    reported: new Set(),
  };

  for (const [tableName, def] of entries) {
    checkTable(ctx, tableName, def);
  }

  const rpcs = (record as any).__rpcs as Record<string, any> | undefined;
  for (const [name, def] of Object.entries(rpcs ?? {})) {
    checkRpc(ctx, name, def);
  }

  const channels = (record as any).__channels as Record<string, any> | undefined;
  if (channels !== undefined && (typeof channels !== 'object' || channels === null || Array.isArray(channels))) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_CHANNEL',
      path: 'channels',
      message: 'channels must be an object of channel() definitions',
      hint: "defineSchema(tables, { channels: { room: channel({ topic: 'room:{id}', table: 'rooms', broadcast: { receive: true } }) } })",
    });
  } else {
    for (const [name, def] of Object.entries(channels ?? {})) {
      checkChannel(ctx, name, def);
    }
  }

  const functions = (record as any).__functions as Record<string, any> | undefined;
  if (functions !== undefined && (typeof functions !== 'object' || functions === null || Array.isArray(functions))) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_EDGE_FUNCTION',
      path: 'functions',
      message: 'functions must be an object of edgeFunction() definitions',
      hint: "defineSchema(tables, { functions: { 'invite-member': edgeFunction({ auth: 'user', input: { email: 'text' } }) } })",
    });
  } else if (functions !== undefined) {
    checkEdgeFunctions(ctx, functions);
  }

  // The SDK exposes channels / functions next to the tables: a table with the same name would be shadowed.
  for (const [key, used] of [['channels', channels !== undefined], ['functions', functions !== undefined]] as const) {
    if (used && key in record) {
      push(ctx, {
        severity: 'error',
        code: 'TABLE_NAME_CLASH',
        path: key,
        message: `Table "${key}" clashes with client.${key} (the schema declares ${key})`,
        hint: `Rename the table (e.g. app_${key}).`,
      });
    }
  }

  return issues.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
}

function push(ctx: Ctx, issue: SchemaIssue): void {
  ctx.issues.push(issue);
}

function unknownColumn(ctx: Ctx, path: string, table: string, column: string, what: string): void {
  const available = Object.keys(columnsOf(ctx.schema[table]));
  push(ctx, {
    severity: 'error',
    code: 'UNKNOWN_COLUMN',
    path,
    message: `${what} "${column}" is not a column of "${table}"`,
    hint: available.length > 0
      ? `Use one of: ${available.join(', ')} — or add "${column}" to ${table}.columns.`
      : `Add "${column}" to ${table}.columns.`,
  });
}

/**
 * Unknown table options are ignored by the generator, so a typo such as
 * `polices:` silently drops the rules (deny-all). The CLI loads schemas with
 * esbuild, which strips types, so tsc never sees the mistake: report it here.
 */
function checkTableKeys(ctx: Ctx, tableName: string, def: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(def)) {
    if ((TABLE_KEYS as readonly string[]).includes(key)) continue;
    // defineSchema({ tables: { notes: table(...) } }) makes "tables" a table whose keys are tables
    const looksLikeTable = !!value && typeof value === 'object' && ('columns' in value || 'policies' in value);
    const suggestion = closest(key, TABLE_KEYS);
    push(ctx, {
      severity: 'error',
      code: 'UNKNOWN_TABLE_KEY',
      path: `${tableName}.${key}`,
      message: `Unknown option "${key}" in table "${tableName}"; it would be ignored`,
      hint: looksLikeTable
        ? `Tables go directly in defineSchema: defineSchema({ ${key}: table({ ... }) }), not inside "${tableName}".`
        : suggestion
          ? `Did you mean "${suggestion}"? Table options: ${TABLE_KEYS.join(', ')}.`
          : `Table options: ${TABLE_KEYS.join(', ')}.`,
    });
  }
}

function checkTable(ctx: Ctx, tableName: string, def: any): void {
  const path = tableName;

  if (!def || typeof def !== 'object') {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_TABLE',
      path,
      message: `Table "${tableName}" must be an object created with table({ ... })`,
      hint: `Write ${tableName}: table({ columns: { ... }, primaryKey: 'id', policies: { ... } }).`,
    });
    return;
  }

  if (def._rpc === true) {
    push(ctx, {
      severity: 'error',
      code: 'RPC_IN_TABLES',
      path,
      message: `"${tableName}" is an rpc() but was placed among the tables`,
      hint: `Pass RPCs in the second argument: defineSchema({ ...tables }, { rpcs: { ${tableName}: rpc({...}) } }).`,
    });
    return;
  }

  checkTableKeys(ctx, tableName, def);

  if (!IDENTIFIER.test(tableName)) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_IDENTIFIER',
      path,
      message: `Table name "${tableName}" is not lowercase snake_case`,
      hint: 'Rename it, e.g. "user_profiles".',
    });
  } else if (RESERVED_WORDS.has(tableName)) {
    push(ctx, {
      severity: 'error',
      code: 'RESERVED_IDENTIFIER',
      path,
      message: `Table name "${tableName}" is a reserved SQL keyword; the generated SQL would not parse`,
      hint: reservedHint(tableName, 'table'),
    });
  }

  const columns = columnsOf(def);
  const tableHasColumns = Object.keys(columns).length > 0;

  if (ctx.manual && !tableHasColumns) {
    push(ctx, {
      severity: 'error',
      code: 'MISSING_COLUMNS',
      path: `${path}.columns`,
      message: `Table "${tableName}" has no columns, but other tables do (manual mode)`,
      hint: 'Either declare columns on every table (manual mode) or on none (Database mode, columns come from your Supabase Database type).',
    });
  }

  for (const [columnName, input] of Object.entries(columns)) {
    const colPath = `${path}.columns.${columnName}`;
    if (!IDENTIFIER.test(columnName)) {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_IDENTIFIER',
        path: colPath,
        message: `Column name "${columnName}" is not lowercase snake_case`,
        hint: 'Rename it, e.g. "created_at".',
      });
    } else if (RESERVED_WORDS.has(columnName)) {
      push(ctx, {
        severity: 'error',
        code: 'RESERVED_IDENTIFIER',
        path: colPath,
        message: `Column name "${columnName}" is a reserved SQL keyword; the generated SQL would not parse`,
        hint: reservedHint(columnName, 'column'),
      });
    }
    const type = columnType(input);
    if (!type) {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_COLUMN',
        path: colPath,
        message: `Column "${columnName}" must be a type string ('text') or { type: 'text', ... }`,
        hint: "Example: email: 'text' or email: { type: 'text', unique: true }.",
      });
      continue;
    }
    if (input && typeof input === 'object') {
      checkColumnDefault(ctx, colPath, columnName, type, (input as any).default);
      checkColumnOnDelete(ctx, colPath, type, (input as any).onDelete, Boolean((input as any).references ?? def.references?.[columnName]));
    }
    checkNamedEnum(ctx, colPath, type);
    if (!isValidType(type)) {
      const suggestion = TYPE_SUGGESTIONS[baseOf(type).toLowerCase()];
      push(ctx, {
        severity: 'error',
        code: 'UNKNOWN_COLUMN_TYPE',
        path: colPath,
        message: `Unknown column type "${type}"`,
        hint: suggestion
          ? `Use '${suggestion}${type.endsWith('?') ? '?' : ''}'.`
          : `Use one of: ${[...SCALAR_TYPES].join(', ')}, "enum('a','b')"; append '?' for nullable.`,
      });
    }
  }

  // Primary key
  if (tableHasColumns) {
    if (def.compositePrimaryKey !== undefined) {
      const composite = def.compositePrimaryKey;
      if (def.primaryKey !== undefined || !Array.isArray(composite) || composite.length < 2) {
        push(ctx, {
          severity: 'error',
          code: 'INVALID_PRIMARY_KEY',
          path: `${path}.compositePrimaryKey`,
          message: def.primaryKey !== undefined
            ? `Table "${tableName}" sets both primaryKey and compositePrimaryKey`
            : `compositePrimaryKey of "${tableName}" must list at least two columns`,
          hint: "Use primaryKey: 'id' for a single column, or compositePrimaryKey: ['a', 'b'] (not both).",
        });
      }
      for (const column of Array.isArray(composite) ? composite : []) {
        if (!(column in columns)) unknownColumn(ctx, `${path}.compositePrimaryKey`, tableName, String(column), 'compositePrimaryKey');
      }
      if (def.softDelete !== undefined) {
        push(ctx, {
          severity: 'error',
          code: 'INVALID_PRIMARY_KEY',
          path: `${path}.softDelete`,
          message: `softDelete on "${tableName}" needs a single-column primaryKey (the soft-delete trigger updates the row by its key)`,
          hint: 'Add a single id primary key, or drop softDelete on this table.',
        });
      }
    } else if (def.primaryKey === undefined) {
      push(ctx, {
        severity: 'warning',
        code: 'NO_PRIMARY_KEY',
        path: `${path}.primaryKey`,
        message: `Table "${tableName}" has no primaryKey`,
        hint: "Add primaryKey: 'id' (findById, update/delete by id and soft delete need it).",
      });
    } else if (!(def.primaryKey in columns)) {
      unknownColumn(ctx, `${path}.primaryKey`, tableName, String(def.primaryKey), 'primaryKey');
    }
  }

  // References
  for (const [column, ref] of Object.entries((def.references ?? {}) as Record<string, unknown>)) {
    if (!ref) continue;
    const refPath = `${path}.references.${column}`;
    if (tableHasColumns && !(column in columns)) {
      unknownColumn(ctx, refPath, tableName, column, 'Reference column');
    }
    const parts = String(ref).split('.');
    if (parts.length < 2 || parts.length > 3) {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_REFERENCE',
        path: refPath,
        message: `Reference "${String(ref)}" must be "table.column" or "schema.table.column"`,
        hint: "Example: author_id: 'profiles.id' or id: 'auth.users.id'.",
      });
      continue;
    }
    if (parts.length === 3) continue; // external schema (auth.users.id) — not ours to check
    const [refTable, refColumn] = parts;
    if (!(refTable in ctx.schema)) {
      push(ctx, {
        severity: ctx.manual ? 'error' : 'warning',
        code: 'UNKNOWN_TABLE',
        path: refPath,
        message: `Reference "${String(ref)}" points to table "${refTable}", which is not in the schema`,
        hint: `Define "${refTable}" in defineSchema, fix the spelling, or use "schema.table.column" for tables outside public.`,
      });
    } else if (hasColumns(ctx.schema[refTable]) && !(refColumn in columnsOf(ctx.schema[refTable]))) {
      unknownColumn(ctx, refPath, refTable, refColumn, 'Referenced column');
    }
  }

  // Table-level onDelete map
  for (const [column, action] of Object.entries((def.onDelete ?? {}) as Record<string, unknown>)) {
    const onDeletePath = `${path}.onDelete.${column}`;
    if (tableHasColumns && !(column in columns)) {
      unknownColumn(ctx, onDeletePath, tableName, column, 'onDelete column');
      continue;
    }
    const columnRef = columns[column] && typeof columns[column] === 'object' ? (columns[column] as any).references : undefined;
    checkColumnOnDelete(ctx, onDeletePath, columnType(columns[column]) ?? '', action, Boolean(columnRef ?? def.references?.[column]));
  }

  // A cascaded DELETE into a soft-delete table is turned into an UPDATE by the
  // soft-delete trigger, so the parent disappears and the child keeps pointing
  // at it (Postgres does not complain).
  const softDeletes = def.softDelete !== undefined
    || (Array.isArray(def.triggers) && def.triggers.some((t: any) => t?.kind === 'soft_delete'));
  if (softDeletes) {
    const cascading = new Set<string>();
    for (const [column, input] of Object.entries(columns)) {
      if (input && typeof input === 'object' && (input as any).onDelete === 'cascade') cascading.add(column);
    }
    for (const [column, action] of Object.entries((def.onDelete ?? {}) as Record<string, unknown>)) {
      if (action === 'cascade') cascading.add(column);
    }
    for (const column of cascading) {
      push(ctx, {
        severity: 'error',
        code: 'CASCADE_INTO_SOFT_DELETE',
        path: `${path}.onDelete.${column}`,
        message: `"${tableName}" uses soft delete, so ON DELETE CASCADE on ${column} would keep its rows pointing at a deleted parent`,
        hint: "Use onDelete: 'restrict' (soft-delete the children first) or 'set null' on a nullable column, or drop softDelete on this table.",
      });
    }
  }

  // Policies / RLS
  if (def.enableRLS === false) {
    push(ctx, {
      severity: def.policies ? 'error' : 'warning',
      code: def.policies ? 'RLS_DISABLED_WITH_POLICIES' : 'RLS_DISABLED',
      path: `${path}.enableRLS`,
      message: def.policies
        ? `Table "${tableName}" sets enableRLS: false but declares policies — policies only work with RLS on`
        : `Table "${tableName}" sets enableRLS: false, so RLS is not enabled — anyone with your anon key can read and write it`,
      hint: def.policies
        ? 'Remove enableRLS: false (RLS is on whenever policies exist).'
        : 'Remove enableRLS: false and add policies (or leave policies out: the table is then deny-all, service role only).',
    });
  }
  if (def.policies === undefined || def.policies === null) {
    if (def.enableRLS !== false) {
      push(ctx, {
        severity: 'warning',
        code: 'NO_POLICIES',
        path: `${path}.policies`,
        message: `Table "${tableName}" has no policies: RLS is on, so anon and signed-in users can neither read nor write it (service role only)`,
        hint: 'Add policies for select/insert/update/delete if the app should use this table from the client; '
          + 'keep it as is for server-only tables (or use policy.none() per operation to make that explicit).',
      });
    }
  } else if (typeof def.policies !== 'object') {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_POLICIES',
      path: `${path}.policies`,
      message: 'policies must be an object like { select: policy.isAuthenticated() }',
      hint: 'Use one key per operation (select, insert, update, delete), or all for every operation.',
    });
  } else {
    for (const [op, rule] of Object.entries(def.policies as Record<string, unknown>)) {
      const opPath = `${path}.policies.${op}`;
      if (!(POLICY_OPERATIONS as readonly string[]).includes(op)) {
        const mapped: Record<string, string> = { read: 'select', create: 'insert', write: 'update' };
        push(ctx, {
          severity: 'error',
          code: 'UNKNOWN_POLICY_OPERATION',
          path: opPath,
          message: `"${op}" is not a policy operation`,
          hint: mapped[op]
            ? `Use "${mapped[op]}" (read/create/update/delete are only used inside definePermissions resources).`
            : 'Valid keys: select, insert, update, delete, and all (one rule for every operation).',
        });
        continue;
      }
      if (rule === undefined) continue;
      checkRule(ctx, tableName, opPath, rule);
    }
    checkGlobalRoleInTenantTable(ctx, tableName, def.policies as Record<string, unknown>);
    checkPublicWrites(ctx, tableName, def.policies as Record<string, unknown>);
    checkUserRowInsert(ctx, tableName, def);
    checkTenantParents(ctx, tableName, def);
  }

  if (def.realtime !== undefined) checkTableRealtime(ctx, tableName, def);

  // Soft delete
  if (def.softDelete !== undefined && tableHasColumns && !(def.softDelete in columns)) {
    unknownColumn(ctx, `${path}.softDelete`, tableName, String(def.softDelete), 'softDelete column');
  }

  // Triggers
  if (def.triggers !== undefined) {
    if (!Array.isArray(def.triggers)) {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_TRIGGERS',
        path: `${path}.triggers`,
        message: 'triggers must be an array, e.g. [trigger.updatedAt(\'updated_at\')]',
      });
    } else {
      def.triggers.forEach((t: any, index: number) => checkTrigger(ctx, tableName, `${path}.triggers[${index}]`, t));
      checkDuplicateTriggers(ctx, tableName, def.triggers);
    }
  }

  // Indexes
  if (Array.isArray(def.indexes) && tableHasColumns) {
    def.indexes.forEach((index: any, i: number) => {
      for (const column of Array.isArray(index?.columns) ? index.columns : []) {
        if (!(column in columns)) unknownColumn(ctx, `${path}.indexes[${i}]`, tableName, String(column), 'Index column');
      }
    });
  }
}

/**
 * `default` is emitted verbatim as SQL. A bare word such as `default: 'todo'`
 * becomes `DEFAULT todo`, which Postgres reads as a column name and rejects at
 * push time — catch it here.
 */
function checkColumnDefault(ctx: Ctx, path: string, columnName: string, type: string, value: unknown): void {
  if (value === undefined || typeof value !== 'string') return;
  const expr = value.trim();
  const enumValues = /^enum\((.*)\)$/.exec(baseOf(type))?.[1]
    .split(',')
    .map((v) => v.trim().replace(/^['"]|['"]$/g, ''));

  if (enumValues) {
    const quoted = /^'((?:[^']|'')*)'(?:::[\w.]+)?$/.exec(expr);
    if (quoted && enumValues.includes(quoted[1].replaceAll("''", "'"))) return;
    if (quoted || enumValues.includes(expr)) {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_DEFAULT',
        path: `${path}.default`,
        message: quoted
          ? `Default ${expr} for "${columnName}" is not one of its enum values (${enumValues.join(', ')})`
          : `Default "${expr}" for "${columnName}" is a bare word; Postgres would read it as a column name`,
        hint: `default is raw SQL: quote the enum value inside the string, e.g. default: "'${enumValues.includes(expr) ? expr : enumValues[0]}'".`,
      });
      return;
    }
  }

  if (/^[a-z_][a-z0-9_]*$/i.test(expr) && !DEFAULT_KEYWORDS.has(expr.toLowerCase())) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_DEFAULT',
      path: `${path}.default`,
      message: `Default "${expr}" for "${columnName}" is a bare word; Postgres would read it as a column name`,
      hint: `default is raw SQL: write a string literal with inner quotes (default: "'${expr}'") or a function call (default: 'now()').`,
    });
  }
}

/** `onDelete` needs a foreign key, a known action, and `set null` a nullable column. */
function checkColumnOnDelete(ctx: Ctx, path: string, type: string, action: unknown, hasReference: boolean): void {
  if (action === undefined) return;
  if (typeof action !== 'string' || !FK_ACTIONS.has(action)) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_ON_DELETE',
      path,
      message: `onDelete must be one of ${[...FK_ACTIONS].map((a) => `'${a}'`).join(', ')}, got ${JSON.stringify(action)}`,
    });
    return;
  }
  if (!hasReference) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_ON_DELETE',
      path,
      message: 'onDelete is set on a column that has no foreign key (`references`)',
      hint: "Add references: 'table.column' to the column (or the table's references map), or remove onDelete.",
    });
    return;
  }
  if (action === 'set null' && type && !type.endsWith('?')) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_ON_DELETE',
      path,
      message: "onDelete: 'set null' needs a nullable column, but the column is NOT NULL",
      hint: `Make the column nullable ('${type}?') or use onDelete: 'cascade'.`,
    });
  }
}

const RULE_KINDS = new Set([
  'authenticated', 'public', 'none', 'owner', 'role', 'belongs_to', 'matches_field',
  'custom', 'any', 'all', 'with_check', 'shares_tenant',
]);

function checkRule(ctx: Ctx, tableName: string, path: string, rule: any): void {
  if (!rule || typeof rule !== 'object' || typeof rule.kind !== 'string') {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_POLICY_RULE',
      path,
      message: `Policy must be built with policy.*(), got ${JSON.stringify(rule)}`,
      hint: "Example: select: policy.public() — not select: 'public'.",
    });
    return;
  }

  if (!RULE_KINDS.has(rule.kind)) {
    push(ctx, {
      severity: 'error',
      code: 'UNKNOWN_POLICY_KIND',
      path,
      message: `Unknown policy kind "${rule.kind}"`,
      hint: 'Build rules with the policy.* helpers.',
    });
    return;
  }

  const def = ctx.schema[tableName];
  const tableHasColumns = hasColumns(def);
  const columns = columnsOf(def);

  switch (rule.kind) {
    case 'owner': {
      if (!tableHasColumns) break;
      if (!(rule.column in columns)) {
        unknownColumn(ctx, path, tableName, String(rule.column), 'policy.isOwner column');
        break;
      }
      const type = columnType(columns[rule.column]);
      if (type && baseOf(type) !== 'uuid') {
        push(ctx, {
          severity: 'error',
          code: 'OWNER_COLUMN_NOT_UUID',
          path,
          message: `policy.isOwner('${rule.column}') compares it to auth.uid() (uuid), but the column is '${type}'`,
          hint: `Make ${tableName}.${rule.column} a 'uuid' column (usually referencing auth.users.id or profiles.id).`,
        });
      }
      break;
    }
    case 'role':
      if (typeof rule.role !== 'string' || rule.role.length === 0) {
        push(ctx, { severity: 'error', code: 'INVALID_POLICY_RULE', path, message: 'policy.hasRole() needs a role name' });
      }
      break;
    case 'belongs_to':
      checkBelongsTo(ctx, tableName, path, rule);
      break;
    case 'matches_field':
      for (const field of [rule.fieldA, rule.fieldB]) {
        if (typeof field !== 'string') continue;
        if (tableHasColumns && PLAIN_COLUMN.test(field) && !(field in columns)) {
          unknownColumn(ctx, path, tableName, field, 'policy.matchesField column');
        }
      }
      break;
    case 'custom':
      checkCustomExpression(ctx, path, rule.expression);
      break;
    case 'shares_tenant': {
      if (tableHasColumns && !(rule.column in columns)) unknownColumn(ctx, path, tableName, String(rule.column), 'policy.sharesTenant column');
      const m = rule.membership;
      const membership = m && ctx.schema[m.table];
      if (!m || typeof m.table !== 'string' || !membership) {
        push(ctx, {
          severity: ctx.manual ? 'error' : 'warning',
          code: 'UNKNOWN_TABLE',
          path,
          message: `policy.sharesTenant membership table "${String(m?.table)}" is not in the schema`,
        });
      } else if (hasColumns(membership)) {
        for (const c of [m.userColumn, m.tenantColumn]) {
          if (!(c in columnsOf(membership))) unknownColumn(ctx, path, m.table, String(c), 'policy.sharesTenant membership column');
        }
      }
      break;
    }
    case 'any':
    case 'all':
      if (!Array.isArray(rule.rules) || rule.rules.length === 0) {
        push(ctx, {
          severity: 'error',
          code: 'EMPTY_COMBINATOR',
          path,
          message: `policy.${rule.kind}([]) needs at least one rule`,
          hint: 'Pass one or more policy.* rules, or use policy.none() to block access.',
        });
        break;
      }
      rule.rules.forEach((sub: unknown, i: number) => checkRule(ctx, tableName, `${path}.${rule.kind}[${i}]`, sub));
      break;
    case 'with_check':
      checkRule(ctx, tableName, `${path}.using`, rule.using);
      checkRule(ctx, tableName, `${path}.check`, rule.check);
      break;
    default:
      break;
  }
}

function ruleKinds(rule: any, out: Set<string> = new Set()): Set<string> {
  if (!rule || typeof rule !== 'object') return out;
  out.add(rule.kind);
  if (Array.isArray(rule.rules)) for (const sub of rule.rules) ruleKinds(sub, out);
  if (rule.kind === 'with_check') {
    ruleKinds(rule.using, out);
    ruleKinds(rule.check, out);
  }
  return out;
}

/**
 * hasRole / definePermissions role arrays check the GLOBAL app role
 * (app_metadata.role). Mixed with tenant membership checks on the same table,
 * that is almost always meant to be a role inside the tenant.
 */
function checkGlobalRoleInTenantTable(ctx: Ctx, tableName: string, policies: Record<string, unknown>): void {
  const kinds = new Set<string>();
  for (const rule of Object.values(policies)) ruleKinds(rule, kinds);
  if (!kinds.has('role') || !kinds.has('belongs_to')) return;
  const ops = Object.entries(policies).filter(([, rule]) => ruleKinds(rule).has('role')).map(([op]) => op);
  push(ctx, {
    severity: 'warning',
    code: 'GLOBAL_ROLE_IN_TENANT_TABLE',
    path: `${tableName}.policies.${ops[0]}`,
    message: `"${tableName}" checks tenant membership, but ${ops.join('/')} uses a global app role (policy.hasRole / a role array in definePermissions), `
      + 'which reads the JWT app_metadata.role — not the role a user has inside the org/team',
    hint: "For org/team roles use { scope: 'tenant', roles: ['admin'] } in definePermissions (or policy.belongsTo(..., { where: { role: ['admin'] } })). "
      + 'Keep the global role only for platform-wide staff set via app_metadata.',
  });
}

/** Same rule the generator uses to grant a write policy `TO public`. */
function anonCanWrite(rule: any): boolean {
  if (!rule || typeof rule !== 'object') return false;
  switch (rule.kind) {
    case 'public':
      return true;
    case 'any':
      return Array.isArray(rule.rules) && rule.rules.some(anonCanWrite);
    case 'all':
      return Array.isArray(rule.rules) && rule.rules.some(anonCanWrite) && rule.rules.every(anonCanPass);
    case 'with_check':
      return anonCanWrite(rule.using) && anonCanPass(rule.check);
    default:
      return false;
  }
}

/** Can the rule be true without a signed-in user? (custom SQL: assume yes) */
function anonCanPass(rule: any): boolean {
  if (!rule || typeof rule !== 'object') return false;
  switch (rule.kind) {
    case 'public':
    case 'custom':
      return true;
    case 'matches_field':
      return !/\bauth\./i.test(String(rule.fieldA)) && !/\bauth\./i.test(String(rule.fieldB));
    case 'any':
      return Array.isArray(rule.rules) && rule.rules.some(anonCanPass);
    case 'all':
      return Array.isArray(rule.rules) && rule.rules.every(anonCanPass);
    case 'with_check':
      return anonCanPass(rule.using);
    default:
      return false;
  }
}

/** policy.public() on insert/update/delete lets anyone with the anon key write. */
function checkPublicWrites(ctx: Ctx, tableName: string, policies: Record<string, unknown>): void {
  for (const op of ['insert', 'update', 'delete'] as const) {
    if (!anonCanWrite(policies[op])) continue;
    push(ctx, {
      severity: 'warning',
      code: 'PUBLIC_WRITE',
      path: `${tableName}.policies.${op}`,
      message: `Anyone, including anonymous visitors with your public anon key, can ${op} rows of "${tableName}" (policy.public())`,
      hint: op === 'insert'
        ? 'Use policy.isAuthenticated() or policy.isOwner(col) — or keep policy.public() only for a deliberate anonymous form, '
          + 'combined with a check, e.g. policy.all([policy.public(), policy.custom(\'length(body) < 2000\')]).'
        : `Restrict ${op} (policy.isOwner(col), a tenant role, or policy.none() for server-only changes).`,
    });
  }
}

/**
 * A table keyed by the auth user id (profiles.id → auth.users.id) must only let
 * a user insert THEIR row; isAuthenticated() lets anyone create other users'
 * rows (impersonation, squatting a unique email).
 */
function checkUserRowInsert(ctx: Ctx, tableName: string, def: any): void {
  const pk = def.primaryKey;
  if (typeof pk !== 'string') return;
  const pkInput = columnsOf(def)[pk];
  const ref = (pkInput && typeof pkInput === 'object' ? (pkInput as any).references : undefined) ?? def.references?.[pk];
  if (ref !== 'auth.users.id') return;
  const insert = def.policies?.insert;
  if (!insert || (insert.kind !== 'authenticated' && insert.kind !== 'public')) return;
  push(ctx, {
    severity: 'warning',
    code: 'USER_ROW_INSERT_OPEN',
    path: `${tableName}.policies.insert`,
    message: `"${tableName}.${pk}" is the auth user id, but any ${insert.kind === 'public' ? 'visitor' : 'signed-in user'} may insert — `
      + 'they can create the row of another user (impersonation)',
    hint: `Use insert: policy.isOwner('${pk}') so each user can only create their own row.`,
  });
}

/** Columns of every belongsTo rule in a table's policies (its tenant columns). */
function tenantColumnsOf(def: any): Set<string> {
  const out = new Set<string>();
  const visit = (rule: any): void => {
    if (!rule || typeof rule !== 'object') return;
    if (rule.kind === 'belongs_to' && typeof rule.column === 'string') out.add(rule.column);
    if (Array.isArray(rule.rules)) rule.rules.forEach(visit);
    if (rule.kind === 'with_check') {
      visit(rule.using);
      visit(rule.check);
    }
  };
  for (const rule of Object.values((def?.policies ?? {}) as Record<string, unknown>)) visit(rule);
  return out;
}

/** column → referenced "table.column" (table map and per-column `references`). */
function referencesOf(def: any): Array<[string, string]> {
  const refs = new Map<string, string>();
  for (const [column, ref] of Object.entries((def.references ?? {}) as Record<string, unknown>)) {
    if (typeof ref === 'string') refs.set(column, ref);
  }
  for (const [column, input] of Object.entries(columnsOf(def))) {
    const ref = input && typeof input === 'object' ? (input as any).references : undefined;
    if (typeof ref === 'string') refs.set(column, ref);
  }
  return [...refs];
}

/**
 * A tenant-scoped row (tasks.org_id) pointing at another tenant-scoped row
 * (tasks.project_id → projects, scoped by projects.org_id): RLS only checks the
 * row's own tenant column and foreign keys ignore RLS, so without a guard a
 * member of org A can attach rows to org B's projects.
 */
function checkTenantParents(ctx: Ctx, tableName: string, def: any): void {
  const ownTenant = tenantColumnsOf(def);
  if (ownTenant.size === 0) return;
  const triggers = Array.isArray(def.triggers) ? def.triggers : [];
  for (const [column, ref] of referencesOf(def)) {
    if (ownTenant.has(column)) continue; // the tenant reference itself
    const parts = ref.split('.');
    if (parts.length !== 2) continue;
    const [parentName] = parts;
    if (parentName === tableName) continue;
    const parentTenant = [...tenantColumnsOf(ctx.schema[parentName])].filter((c) => c !== 'id');
    if (parentTenant.length === 0) continue;
    const mentions = new RegExp(`\\b${parentName}\\b`, 'i');
    const guarded = triggers.some((t: any) => (t?.kind === 'custom'
      && mentions.test(`${t.functionBody ?? ''} ${t.when ?? ''}`))
      || (t?.kind === 'same_tenant' && t.column === column));
    if (guarded) continue;
    const own = [...ownTenant][0];
    const theirs = parentTenant[0];
    push(ctx, {
      severity: 'warning',
      code: 'TENANT_PARENT_UNCHECKED',
      path: `${tableName}.references.${column}`,
      message: `"${tableName}.${column}" points to "${parentName}", which is tenant-scoped (${theirs}), but nothing checks that `
        + `the ${parentName} row is in the same tenant as the ${tableName} row (${own}) — foreign keys ignore RLS, so a member of one `
        + `tenant can attach ${tableName} rows to another tenant's ${parentName}`,
      hint: `Add trigger.sameTenant({ column: '${column}', references: '${parentName}', tenantColumn: '${own}'`
        + `${theirs !== own ? `, referencesTenantColumn: '${theirs}'` : ''} }) and `
        + `trigger.lockColumns({ columns: ['${own}'] }) (see the "Child of a tenant resource" recipe in node_modules/accessnexus/llms/multi-tenant.md).`,
    });
  }
}

function checkBelongsTo(ctx: Ctx, tableName: string, path: string, rule: any): void {
  const def = ctx.schema[tableName];
  if (hasColumns(def) && !(rule.column in columnsOf(def))) {
    unknownColumn(ctx, path, tableName, String(rule.column), 'policy.belongsTo column');
  }

  const through = rule.through;
  if (!through) {
    // Without `through`, the generator checks `profiles.<column>` for the current user.
    const profiles = ctx.schema.profiles;
    if (!profiles) {
      push(ctx, {
        severity: ctx.manual ? 'error' : 'warning',
        code: 'UNKNOWN_TABLE',
        path,
        message: `policy.belongsTo('${rule.column}') without "through" looks up profiles.${rule.column}, but there is no "profiles" table`,
        hint: "Pass the membership table: policy.belongsTo('org_id', { table: 'org_members', foreignKey: 'org_id', localKey: 'user_id' }).",
      });
    } else if (hasColumns(profiles) && !(rule.column in columnsOf(profiles))) {
      unknownColumn(ctx, path, 'profiles', String(rule.column), 'policy.belongsTo (default lookup) column');
    } else {
      checkProfileColumnWritable(ctx, path, String(rule.column), profiles);
    }
    return;
  }

  const joinTable = ctx.schema[through.table];
  if (!joinTable) {
    push(ctx, {
      severity: ctx.manual ? 'error' : 'warning',
      code: 'UNKNOWN_TABLE',
      path,
      message: `policy.belongsTo through table "${through.table}" is not in the schema`,
      hint: `Define "${through.table}" in defineSchema or fix the spelling. Existing tables: ${Object.keys(ctx.schema).join(', ')}.`,
    });
    return;
  }
  if (!hasColumns(joinTable)) return;

  const joinColumns = columnsOf(joinTable);
  for (const [key, column] of [['foreignKey', through.foreignKey], ['localKey', through.localKey]] as const) {
    if (!(column in joinColumns)) {
      unknownColumn(ctx, path, through.table, String(column), `policy.belongsTo through.${key}`);
    }
  }
  for (const [column, expected] of Object.entries(through.where ?? {})) {
    if (!(column in joinColumns)) {
      unknownColumn(ctx, path, through.table, column, 'policy.belongsTo through.where column');
      continue;
    }
    // A typo in a role list would compile to a rule that never matches
    const allowed = enumValuesOf(columnType(joinColumns[column]));
    if (!allowed) continue;
    for (const value of Array.isArray(expected) ? expected : [expected]) {
      if (allowed.includes(String(value))) continue;
      const suggestion = closest(String(value), allowed);
      push(ctx, {
        severity: 'error',
        code: 'INVALID_ENUM_VALUE',
        path,
        message: `policy.belongsTo through.where ${column} "${String(value)}" is not a value of ${through.table}.${column}`,
        hint: `${suggestion ? `Did you mean "${suggestion}"? ` : ''}Allowed values: ${allowed.join(', ')}.`,
      });
    }
  }
}

/** Does trigger.lockColumns on the table freeze `column` for API users on UPDATE? */
function isColumnLocked(def: any, column: string): boolean {
  const triggers = Array.isArray(def?.triggers) ? def.triggers : [];
  return triggers.some((t: any) => t?.kind === 'lock_columns' && (
    (Array.isArray(t.columns) && t.columns.includes(column))
    || (Array.isArray(t.except) && !t.except.includes(column))
  ));
}

/** A policy slot a signed-in user can use (anything but missing / policy.none()). */
function opAllowsUsers(rule: any): boolean {
  return Boolean(rule) && typeof rule === 'object' && rule.kind !== 'none';
}

/**
 * belongsTo(column) without `through` trusts profiles.<column> of the current
 * user (inside a SECURITY DEFINER helper). If users can write that column on
 * their own profile, they can put any tenant id there and join that tenant.
 */
function checkProfileColumnWritable(ctx: Ctx, path: string, column: string, profiles: any): void {
  const key = `BELONGS_TO_PROFILE_WRITABLE:${column}`;
  if (ctx.reported.has(key)) return;

  const rlsOff = profiles.enableRLS === false;
  const policies = (profiles.policies ?? {}) as Record<string, unknown>;
  const insertOpen = rlsOff || opAllowsUsers(policies.insert);
  const updateOpen = rlsOff || (opAllowsUsers(policies.update) && !isColumnLocked(profiles, column));
  if (!insertOpen && !updateOpen) return;

  ctx.reported.add(key);
  const how = rlsOff
    ? 'profiles has RLS turned off (enableRLS: false)'
    : [insertOpen ? 'profiles.policies.insert lets users create their profile row' : '',
      updateOpen ? `profiles.policies.update lets users change their row and no trigger.lockColumns covers "${column}"` : '']
      .filter(Boolean).join(' and ');
  push(ctx, {
    severity: 'error',
    code: 'BELONGS_TO_PROFILE_WRITABLE',
    path,
    message: `policy.belongsTo('${column}') without "through" trusts profiles.${column} of the current user, but ${how} — `
      + `a user can set profiles.${column} to any tenant id and read/write that tenant's rows`,
    hint: `Prefer a membership table: policy.belongsTo('${column}', { table: 'org_members', foreignKey: '${column}', localKey: 'user_id' }). `
      + `To keep the profiles lookup, make profiles.${column} server-written only: insert: policy.none() (create profiles from an auth trigger or the service role) `
      + `and triggers: [trigger.lockColumns({ columns: ['${column}'] })] on profiles.`,
  });
}

function checkCustomExpression(ctx: Ctx, path: string, expression: unknown): void {
  if (typeof expression !== 'string' || expression.trim().length === 0) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_POLICY_RULE',
      path,
      message: 'policy.custom() needs a non-empty SQL expression',
    });
    return;
  }
  checkSqlAuthCalls(ctx, path, expression, 'policy.custom()');
}

/**
 * Warn about a bare `auth.uid()` / `auth.jwt()` / `auth.role()` call: in a
 * policy it is re-evaluated for every row instead of once per query (initPlan).
 */
function checkSqlAuthCalls(ctx: Ctx, path: string, sql: string, where: string): void {
  const bare = /(^|[^\w.])auth\.(uid|jwt|role)\(\)/gi;
  let match: RegExpExecArray | null;
  while ((match = bare.exec(sql)) !== null) {
    const before = sql.slice(0, match.index + match[1].length);
    if (/\(\s*select\s+$/i.test(before)) continue;
    push(ctx, {
      severity: 'warning',
      code: 'UNWRAPPED_AUTH_CALL',
      path,
      message: `${where} calls auth.${match[2]}() directly — it is re-evaluated for every row`,
      hint: `Write (SELECT auth.${match[2]}()) so Postgres evaluates it once per query.`,
    });
    return;
  }
}

/** Two triggers with the same generated name would silently replace each other. */
/** Trigger kinds whose generated name can be set with `name`. */
const NAMED_TRIGGERS = new Set([
  'lock_columns', 'custom', 'keep_at_least_one', 'same_tenant', 'member_of_tenant', 'on_auth_user_created',
]);

/**
 * Two triggers whose generated names Postgres reads as the same one: the second
 * replaces the first and its guard is silently lost. Compares the function name
 * (the longest one generated) as Postgres stores it: lower case, cut at 63 bytes.
 */
function checkDuplicateTriggers(ctx: Ctx, tableName: string, triggers: any[]): void {
  const seen = new Map<string, { index: number; suffix: string; kind: string }>();
  triggers.forEach((t: any, index: number) => {
    if (!t || typeof t !== 'object' || typeof t.kind !== 'string') return;
    for (const suffix of triggerSuffixes(t)) {
      const stored = `${ctx.policyPrefix}_${tableName}_${suffix}_fn`.toLowerCase().slice(0, 63);
      const first = seen.get(stored);
      if (first === undefined) {
        seen.set(stored, { index, suffix, kind: t.kind });
        continue;
      }
      const cut = first.suffix.toLowerCase() !== suffix.toLowerCase();
      push(ctx, {
        severity: 'error',
        code: 'DUPLICATE_TRIGGER',
        path: `${tableName}.triggers[${index}]`,
        message: cut
          ? `Triggers "${first.suffix}" (triggers[${first.index}]) and "${suffix}" on "${tableName}" get the same function name once Postgres cuts it to 63 bytes ("${stored}"); the second would replace the first`
          : `Trigger "${suffix}" on "${tableName}" is defined twice (also triggers[${first.index}]); the second would replace the first`,
        hint: cut
          ? 'Give each one a short, distinct `name`.'
          : NAMED_TRIGGERS.has(t.kind) || NAMED_TRIGGERS.has(first.kind)
            ? 'Give each one a distinct `name`.'
            : 'Remove the duplicate (softDelete on the table already adds trigger.softDelete).',
      });
      return;
    }
  });
}

function checkTrigger(ctx: Ctx, tableName: string, path: string, t: any): void {
  if (!t || typeof t !== 'object' || typeof t.kind !== 'string') {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_TRIGGER',
      path,
      message: 'Triggers must be built with trigger.*()',
      hint: "Example: triggers: [trigger.updatedAt('updated_at')].",
    });
    return;
  }

  const def = ctx.schema[tableName];
  const columns = columnsOf(def);
  const tableHasColumns = hasColumns(def);

  switch (t.kind) {
    case 'updated_at':
    case 'soft_delete':
      if (tableHasColumns && !(t.column in columns)) {
        unknownColumn(ctx, path, tableName, String(t.column), `trigger.${t.kind === 'updated_at' ? 'updatedAt' : 'softDelete'} column`);
      }
      break;
    case 'audit_log': {
      const target = ctx.schema[t.table];
      if (!target) {
        push(ctx, {
          severity: ctx.manual ? 'error' : 'warning',
          code: 'UNKNOWN_TABLE',
          path,
          message: `trigger.auditLog target table "${t.table}" is not in the schema`,
          hint: 'Add an audit table (see the "audit log" recipe in node_modules/accessnexus/llms/triggers-rpcs.md) or fix the name.',
        });
      } else {
        checkAuditTarget(ctx, tableName, path, String(t.table), target);
      }
      for (const column of Array.isArray(t.columns) ? t.columns : []) {
        if (tableHasColumns && !(column in columns)) {
          unknownColumn(ctx, path, tableName, String(column), 'trigger.auditLog column');
        }
      }
      break;
    }
    case 'lock_columns': {
      const hasColumnsList = Array.isArray(t.columns) && t.columns.length > 0;
      const hasExcept = Array.isArray(t.except) && t.except.length > 0;
      if (hasColumnsList === hasExcept) {
        push(ctx, {
          severity: 'error',
          code: 'INVALID_TRIGGER',
          path,
          message: 'trigger.lockColumns needs exactly one of `columns` (lock these) or `except` (lock all but these)',
          hint: "Example: trigger.lockColumns({ columns: ['owner_id'] }) or trigger.lockColumns({ except: ['status'] }).",
        });
      }
      for (const column of [...(Array.isArray(t.columns) ? t.columns : []), ...(Array.isArray(t.except) ? t.except : [])]) {
        if (tableHasColumns && !(column in columns)) {
          unknownColumn(ctx, path, tableName, String(column), 'trigger.lockColumns column');
        }
      }
      if (t.name !== undefined && (typeof t.name !== 'string' || !IDENTIFIER.test(t.name))) {
        push(ctx, {
          severity: 'error',
          code: 'INVALID_IDENTIFIER',
          path,
          message: `trigger.lockColumns name "${String(t.name)}" must be lowercase snake_case`,
        });
      }
      if (t.unless !== undefined) checkSqlAuthCalls(ctx, path, String(t.unless), 'trigger.lockColumns unless');
      break;
    }
    case 'custom':
      if (t.security !== undefined && t.security !== 'invoker' && t.security !== 'definer') {
        push(ctx, {
          severity: 'error',
          code: 'INVALID_TRIGGER',
          path,
          message: `trigger.custom security must be 'invoker' or 'definer', got ${JSON.stringify(t.security)}`,
        });
      }
      if (typeof t.name !== 'string' || !IDENTIFIER.test(t.name)) {
        push(ctx, {
          severity: 'error',
          code: 'INVALID_IDENTIFIER',
          path,
          message: `trigger.custom name "${String(t.name)}" must be lowercase snake_case`,
        });
      }
      if (!Array.isArray(t.events) || t.events.length === 0) {
        push(ctx, {
          severity: 'error',
          code: 'INVALID_TRIGGER',
          path,
          message: 'trigger.custom needs at least one event',
          hint: "Example: events: ['before_update'].",
        });
      } else {
        for (const event of t.events) {
          if (!TRIGGER_EVENTS.has(event)) {
            push(ctx, {
              severity: 'error',
              code: 'INVALID_TRIGGER',
              path,
              message: `Unknown trigger event "${String(event)}"`,
              hint: `Use one of: ${[...TRIGGER_EVENTS].join(', ')}.`,
            });
          }
        }
      }
      if (typeof t.functionBody !== 'string' || t.functionBody.trim().length === 0) {
        push(ctx, {
          severity: 'error',
          code: 'INVALID_TRIGGER',
          path,
          message: 'trigger.custom needs a functionBody (PL/pgSQL, ending with RETURN NEW/OLD/NULL)',
        });
      }
      checkFunctionSet(ctx, `${path}.set`, t.set, `trigger.custom ${String(t.name)}`);
      if (t.writes !== undefined) {
        if (!Array.isArray(t.writes)) {
          push(ctx, { severity: 'error', code: 'INVALID_TRIGGER', path: `${path}.writes`, message: "writes must be an array of table names, e.g. ['org_members']" });
        } else {
          for (const w of t.writes) {
            if (!ctx.schema[w]) {
              push(ctx, { severity: ctx.manual ? 'error' : 'warning', code: 'UNKNOWN_TABLE', path: `${path}.writes`, message: `trigger.custom writes "${String(w)}", which is not in the schema` });
            }
          }
        }
      }
      break;
    case 'keep_at_least_one': {
      for (const [key, label] of [['column', 'column'], ['scope', 'scope']] as const) {
        if (typeof t[key] !== 'string') {
          push(ctx, { severity: 'error', code: 'INVALID_TRIGGER', path, message: `trigger.keepAtLeastOne needs ${label}` });
        } else if (tableHasColumns && !(t[key] in columns)) {
          unknownColumn(ctx, path, tableName, t[key], `trigger.keepAtLeastOne ${label}`);
        }
      }
      if (typeof t.value !== 'string' || t.value === '') {
        push(ctx, { severity: 'error', code: 'INVALID_TRIGGER', path, message: 'trigger.keepAtLeastOne needs a value (e.g. \'owner\')' });
      }
      if (typeof def.primaryKey !== 'string' && Array.isArray(def.compositePrimaryKey)) {
        push(ctx, { severity: 'error', code: 'INVALID_TRIGGER', path, message: 'trigger.keepAtLeastOne needs a single primaryKey on the table' });
      }
      if (t.parent !== undefined) checkTableColumnRef(ctx, path, String(t.parent), 'trigger.keepAtLeastOne parent');
      break;
    }
    case 'same_tenant': {
      for (const key of ['column', 'tenantColumn'] as const) {
        if (typeof t[key] !== 'string') {
          push(ctx, { severity: 'error', code: 'INVALID_TRIGGER', path, message: `trigger.sameTenant needs ${key}` });
        } else if (tableHasColumns && !(t[key] in columns)) {
          unknownColumn(ctx, path, tableName, t[key], `trigger.sameTenant ${key}`);
        }
      }
      const ref = ctx.schema[t.references];
      if (typeof t.references !== 'string' || !ref) {
        push(ctx, { severity: ctx.manual ? 'error' : 'warning', code: 'UNKNOWN_TABLE', path, message: `trigger.sameTenant references "${String(t.references)}", which is not in the schema` });
      } else {
        const theirs = t.referencesTenantColumn ?? t.tenantColumn;
        if (hasColumns(ref) && !(theirs in columnsOf(ref))) unknownColumn(ctx, path, t.references, theirs, 'trigger.sameTenant tenant column');
      }
      break;
    }
    case 'member_of_tenant': {
      if (typeof t.column !== 'string') {
        push(ctx, { severity: 'error', code: 'INVALID_TRIGGER', path, message: 'trigger.memberOfTenant needs column' });
      } else if (tableHasColumns && !(t.column in columns)) {
        unknownColumn(ctx, path, tableName, t.column, 'trigger.memberOfTenant column');
      }
      const tenant = t.tenant;
      if (!tenant || typeof tenant !== 'object' || typeof tenant.table !== 'string') {
        push(ctx, { severity: 'error', code: 'INVALID_TRIGGER', path, message: "trigger.memberOfTenant needs tenant: { table, userColumn, tenantColumn }" });
        break;
      }
      const membership = ctx.schema[tenant.table];
      if (!membership) {
        push(ctx, { severity: ctx.manual ? 'error' : 'warning', code: 'UNKNOWN_TABLE', path, message: `trigger.memberOfTenant tenant table "${tenant.table}" is not in the schema` });
      } else if (hasColumns(membership)) {
        for (const c of [tenant.userColumn, tenant.tenantColumn]) {
          if (!(c in columnsOf(membership))) unknownColumn(ctx, path, tenant.table, String(c), 'trigger.memberOfTenant tenant column');
        }
      }
      const own = t.tenantColumn ?? tenant.tenantColumn;
      if (tableHasColumns && !(own in columns)) unknownColumn(ctx, path, tableName, String(own), 'trigger.memberOfTenant tenantColumn');
      break;
    }
    case 'on_auth_user_created': {
      if (!t.columns || typeof t.columns !== 'object' || Object.keys(t.columns).length === 0) {
        push(ctx, { severity: 'error', code: 'INVALID_TRIGGER', path, message: "trigger.onAuthUserCreated needs columns, e.g. { id: 'NEW.id' }" });
        break;
      }
      for (const [c, expr] of Object.entries(t.columns)) {
        if (tableHasColumns && !(c in columns)) unknownColumn(ctx, path, tableName, c, 'trigger.onAuthUserCreated column');
        if (typeof expr !== 'string' || expr.trim() === '') {
          push(ctx, { severity: 'error', code: 'INVALID_TRIGGER', path, message: `trigger.onAuthUserCreated: the expression for ${c} must be non-empty SQL (e.g. 'NEW.id')` });
        }
      }
      break;
    }
    default:
      push(ctx, {
        severity: 'error',
        code: 'INVALID_TRIGGER',
        path,
        message: `Unknown trigger kind "${t.kind}"`,
        hint: 'Use trigger.updatedAt, softDelete, auditLog, lockColumns, custom, keepAtLeastOne, sameTenant, memberOfTenant or onAuthUserCreated.',
      });
  }
}

/** `'table.column'` names a table of the schema and one of its columns. */
function checkTableColumnRef(ctx: Ctx, path: string, ref: string, what: string): void {
  const [table, column] = ref.split('.');
  if (!table || !column || ref.split('.').length !== 2) {
    push(ctx, { severity: 'error', code: 'INVALID_TRIGGER', path, message: `${what} must be 'table.column', got "${ref}"` });
    return;
  }
  const def = ctx.schema[table];
  if (!def) {
    push(ctx, { severity: ctx.manual ? 'error' : 'warning', code: 'UNKNOWN_TABLE', path, message: `${what} table "${table}" is not in the schema` });
  } else if (hasColumns(def) && !(column in columnsOf(def))) {
    unknownColumn(ctx, path, table, column, what);
  }
}

/** Columns the generated audit trigger inserts into the audit table. */
const AUDIT_COLUMNS = ['table_name', 'operation', 'old_data', 'new_data', 'changed_at'];

function checkAuditTarget(ctx: Ctx, tableName: string, path: string, auditName: string, target: any): void {
  if (hasColumns(target)) {
    const columns = columnsOf(target);
    const missing = AUDIT_COLUMNS.filter((column) => !(column in columns));
    // NOT NULL columns the trigger never fills (and that have no default) make every insert fail.
    const unfilled = Object.entries(columns)
      .filter(([name, input]) => {
        if (AUDIT_COLUMNS.includes(name) || name === target.primaryKey) return false;
        const type = columnType(input) ?? '';
        const hasDefault = typeof input === 'object' && input !== null && (input as any).default !== undefined;
        return !type.endsWith('?') && !hasDefault;
      })
      .map(([name]) => name);
    if (missing.length > 0 || unfilled.length > 0) {
      const problems = [
        missing.length > 0 ? `is missing ${missing.join(', ')}` : '',
        unfilled.length > 0 ? `has required columns the trigger never sets (${unfilled.join(', ')})` : '',
      ].filter(Boolean).join(' and ');
      push(ctx, {
        severity: 'error',
        code: 'AUDIT_TABLE_MISMATCH',
        path,
        message: `trigger.auditLog inserts (${AUDIT_COLUMNS.join(', ')}) into "${auditName}", which ${problems} — every write to "${tableName}" would fail`,
        hint: `Give ${auditName} the columns table_name: 'text', operation: 'text', old_data: 'jsonb?', new_data: 'jsonb?', `
          + "changed_at: { type: 'timestamptz', default: 'now()' }; make any other column nullable or give it a default.",
      });
    }
  }

  // The trigger function is SECURITY DEFINER, so the audit table needs no
  // INSERT policy — and must not have one, or API users can forge entries.
  const insertRule = target?.policies?.insert;
  if (target?.policies && insertRule && insertRule.kind !== 'none') {
    push(ctx, {
      severity: 'warning',
      code: 'AUDIT_INSERT_OPEN',
      path: `${auditName}.policies.insert`,
      message: `"${auditName}" lets API users INSERT, so they can forge audit entries; the audit trigger does not need it (it runs as SECURITY DEFINER)`,
      hint: `Set ${auditName}.policies.insert to policy.none().`,
    });
  }
}

const RPC_VOLATILITIES = new Set(['volatile', 'stable', 'immutable']);
const GUC_NAME = /^[a-z_][a-z0-9_$]*(\.[a-z_][a-z0-9_$]*)?$/i;

/** Normalize a search_path value for comparison: `"$user", public` -> `$user,public`. */
export function normalizeSearchPath(value: string): string {
  return value.split(',').map((p) => p.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean).join(',');
}

/** `set` of an rpc()/trigger.custom(): GUC names, string values, search_path stays pinned. */
function checkFunctionSet(ctx: Ctx, path: string, set: unknown, owner: string): void {
  if (set === undefined) return;
  if (set === null || typeof set !== 'object' || Array.isArray(set)) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_FUNCTION_SET',
      path,
      message: `${owner}: set must be an object of { parameter: 'value' }`,
      hint: "Example: set: { row_security: 'off' }.",
    });
    return;
  }
  for (const [key, value] of Object.entries(set as Record<string, unknown>)) {
    if (!GUC_NAME.test(key)) {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_FUNCTION_SET',
        path: `${path}.${key}`,
        message: `${owner}: "${key}" is not a valid configuration parameter name`,
        hint: 'Use a GUC name such as row_security, work_mem or myapp.setting.',
      });
      continue;
    }
    if (typeof value !== 'string') {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_FUNCTION_SET',
        path: `${path}.${key}`,
        message: `${owner}: set.${key} must be a string (it is emitted as one quoted SQL literal)`,
      });
      continue;
    }
    if (key.toLowerCase() === 'search_path' && !['pg_catalog,public,pg_temp', 'pg_catalog,public'].includes(normalizeSearchPath(value))) {
      push(ctx, {
        severity: 'warning',
        code: 'SEARCH_PATH_PINNED',
        path: `${path}.${key}`,
        message: `${owner}: search_path '${value}' is ignored; generated functions always use SET search_path = pg_catalog, public, pg_temp`,
        hint: 'Remove set.search_path and schema-qualify anything outside public in the body.',
      });
    }
  }
}

const RETURNS_SHAPES = "a column type, 'void', { table: { col: 'type' } } or { setof: 'table_name' }";

/** `returns` of an rpc(): a column type, 'void', { table: {...} } or { setof: '...' }. */
function checkRpcReturns(ctx: Ctx, name: string, returns: unknown): void {
  if (returns === undefined) return;
  const path = `rpcs.${name}.returns`;
  const bad = (message: string, hint?: string) => push(ctx, { severity: 'error', code: 'INVALID_RPC_RETURNS', path, message: `rpc ${name}: ${message}`, ...(hint ? { hint } : {}) });
  if (typeof returns === 'string') {
    if (returns !== 'void' && !isRpcType(ctx, returns)) {
      bad(`unknown return type "${returns}"`, `Use ${RETURNS_SHAPES}.`);
    }
    checkNamedEnum(ctx, path, returns);
    return;
  }
  if (!returns || typeof returns !== 'object') {
    bad(`returns must be ${RETURNS_SHAPES}`);
    return;
  }
  const r = returns as Record<string, unknown>;
  if ('table' in r) {
    const cols = r.table;
    if (!cols || typeof cols !== 'object' || Object.keys(cols).length === 0) {
      bad('returns.table needs at least one column', "Example: returns: { table: { id: 'uuid', total: 'numeric' } }.");
      return;
    }
    for (const [col, type] of Object.entries(cols as Record<string, unknown>)) {
      if (!IDENTIFIER.test(col)) {
        push(ctx, { severity: 'error', code: 'INVALID_IDENTIFIER', path: `${path}.table.${col}`, message: `RPC result column "${col}" is not lowercase snake_case` });
      }
      if (typeof type !== 'string' || !isRpcType(ctx, type)) {
        push(ctx, { severity: 'error', code: 'UNKNOWN_COLUMN_TYPE', path: `${path}.table.${col}`, message: `Unknown result column type "${String(type)}"`, hint: `Use one of: ${[...SCALAR_TYPES].join(', ')}, 'enum:<name>', or 'table.column'.` });
      }
      checkNamedEnum(ctx, `${path}.table.${col}`, type);
    }
    return;
  }
  if ('setof' in r) {
    const target = r.setof;
    if (typeof target !== 'string' || target === '') {
      bad('returns.setof must be a table name or a column type');
      return;
    }
    if (!isValidType(target) && !Object.prototype.hasOwnProperty.call(ctx.schema, target)) {
      bad(`returns.setof "${target}" is neither a table of the schema nor a column type`, `Tables: ${Object.keys(ctx.schema).join(', ') || '(none)'}.`);
    }
    return;
  }
  bad(`returns must be ${RETURNS_SHAPES}`);
}

function checkRpc(ctx: Ctx, name: string, def: any): void {
  const path = `rpcs.${name}`;
  if (!IDENTIFIER.test(name)) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_IDENTIFIER',
      path,
      message: `RPC name "${name}" is not lowercase snake_case`,
    });
  }
  if (!def || def._rpc !== true) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_RPC',
      path,
      message: `"${name}" must be created with rpc({ ... })`,
    });
    return;
  }
  if (typeof def.body === 'string') {
    checkSqlAuthCalls(ctx, `${path}.body`, def.body, `rpc ${name}`);
  }
  const vol = def.volatility;
  if (vol !== undefined && !RPC_VOLATILITIES.has(vol)) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_RPC',
      path: `${path}.volatility`,
      message: `rpc ${name}: volatility must be 'volatile', 'stable' or 'immutable', got ${JSON.stringify(vol)}`,
    });
  } else if ((def.immutable === true && vol !== undefined && vol !== 'immutable')
    || (def.immutable === false && vol === 'immutable')) {
    push(ctx, {
      severity: 'error',
      code: 'RPC_VOLATILITY_CONFLICT',
      path: `${path}.volatility`,
      message: `rpc ${name}: immutable: ${def.immutable} conflicts with volatility: '${vol}'`,
      hint: "Drop `immutable` and keep only `volatility` (immutable: true is an alias of volatility: 'immutable').",
    });
  }
  checkFunctionSet(ctx, `${path}.set`, def.set, `rpc ${name}`);
  checkRpcReturns(ctx, name, def.returns);
  let sawDefault = false;
  for (const [arg, input] of Object.entries((def.args ?? {}) as Record<string, unknown>)) {
    const type = input && typeof input === 'object' ? (input as any).type : input;
    const dflt = input && typeof input === 'object' ? (input as any).default : undefined;
    if (!IDENTIFIER.test(arg)) {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_IDENTIFIER',
        path: `${path}.args.${arg}`,
        message: `RPC argument name "${arg}" is not lowercase snake_case`,
      });
    }
    if (dflt !== undefined && (typeof dflt !== 'string' || dflt.trim() === '')) {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_DEFAULT',
        path: `${path}.args.${arg}.default`,
        message: `Default of RPC argument "${arg}" must be a non-empty SQL expression string`,
        hint: "Example: { type: 'int', default: '20' } or { type: 'text', default: \"'pending'\" }.",
      });
    }
    if (dflt !== undefined) sawDefault = true;
    else if (sawDefault) {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_DEFAULT',
        path: `${path}.args.${arg}`,
        message: `RPC argument "${arg}" has no default but an earlier argument does (Postgres requires defaults on every following argument)`,
        hint: 'Give it a default, or move the arguments with defaults to the end.',
      });
    }
    if (typeof type !== 'string' || !isRpcType(ctx, type)) {
      push(ctx, {
        severity: 'error',
        code: 'UNKNOWN_COLUMN_TYPE',
        path: `${path}.args.${arg}`,
        message: `Unknown argument type "${String(type)}"`,
        hint: `Use one of: ${[...SCALAR_TYPES].join(', ')}, 'enum:<name>', or 'table.column'.`,
      });
    }
    checkNamedEnum(ctx, `${path}.args.${arg}`, type);
  }
}

// ---- Realtime ----

function isReadable(def: any): boolean {
  const select = def?.policies?.select;
  return !!select && !(typeof select === 'object' && select.kind === 'none');
}

function checkTableRealtime(ctx: Ctx, tableName: string, def: any): void {
  const path = `${tableName}.realtime`;
  const value = def.realtime;
  const validObject = !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every((k) => k === 'replicaIdentity')
    && (value.replicaIdentity === undefined || value.replicaIdentity === 'default' || value.replicaIdentity === 'full');
  if (typeof value !== 'boolean' && !validObject) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_REALTIME',
      path,
      message: `realtime must be true, false or { replicaIdentity: 'default' | 'full' }, got ${JSON.stringify(value)}`,
      hint: 'realtime: true publishes row changes to subscribers; false unpublishes the table.',
    });
    return;
  }
  if (!value) return;

  if (def.enableRLS === false) {
    push(ctx, {
      severity: 'warning',
      code: 'REALTIME_RLS_DISABLED',
      path,
      message: `Table "${tableName}" is published to Realtime with RLS disabled: every subscriber, anon included, receives every row change`,
      hint: 'Remove enableRLS: false and add a select policy, so subscribers only receive rows they may read.',
    });
    return;
  }
  if (!isReadable(def)) {
    push(ctx, {
      severity: 'warning',
      code: 'REALTIME_NOT_READABLE',
      path,
      message: `Table "${tableName}" is published to Realtime but has no select policy: no subscriber will receive its changes`,
      hint: 'Add policies.select (Realtime delivers a change only to users whose SELECT policy shows the row).',
    });
  }
  if (typeof value === 'object' && value.replicaIdentity === 'full') {
    push(ctx, {
      severity: 'warning',
      code: 'REALTIME_REPLICA_FULL_WITH_RLS',
      path: `${path}.replicaIdentity`,
      message: `replicaIdentity: 'full' on "${tableName}" has no effect for subscribers: with RLS on, Supabase sends only the primary key in old`,
      hint: "Drop replicaIdentity (it only grows the WAL); refetch the row by its key if you need the old values.",
    });
  }
}

function checkChannel(ctx: Ctx, name: string, def: any): void {
  const path = `channels.${name}`;
  if (!IDENTIFIER.test(name) || name.length > 40) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_IDENTIFIER',
      path,
      message: `Channel name "${name}" must be lowercase snake_case, at most 40 characters (it is part of policy names)`,
    });
  }
  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    push(ctx, { severity: 'error', code: 'INVALID_CHANNEL', path, message: 'Channels are built with channel({ topic, ... })' });
    return;
  }
  for (const key of Object.keys(def)) {
    if (CHANNEL_KEYS.includes(key)) continue;
    const suggestion = closest(key, CHANNEL_KEYS);
    push(ctx, {
      severity: 'error',
      code: 'INVALID_CHANNEL',
      path: `${path}.${key}`,
      message: `Unknown channel option "${key}"; it would be ignored`,
      hint: suggestion ? `Did you mean "${suggestion}"? Options: ${CHANNEL_KEYS.join(', ')}.` : `Options: ${CHANNEL_KEYS.join(', ')}.`,
    });
  }

  const topic = def.topic;
  const param = typeof topic === 'string' ? /\{([a-z][a-z0-9_]*)\}$/.exec(topic)?.[1] : undefined;
  if (typeof topic !== 'string' || !CHANNEL_TOPIC.test(topic)) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_CHANNEL',
      path: `${path}.topic`,
      message: `Invalid topic ${JSON.stringify(topic)}`,
      hint: "Use a fixed topic ('lobby') or a prefix plus one trailing parameter ('project:{id}'); letters, digits and :_.- only.",
    });
  } else if (param && topic === `{${param}}`) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_CHANNEL',
      path: `${path}.topic`,
      message: `Topic "${topic}" has no prefix: it would match every channel`,
      hint: `Add a prefix, e.g. '${name}:{${param}}'.`,
    });
  }

  if (def.table !== undefined) {
    const target = ctx.schema[def.table];
    if (typeof def.table !== 'string' || !target) {
      push(ctx, {
        severity: 'error',
        code: 'UNKNOWN_TABLE',
        path: `${path}.table`,
        message: `Channel table "${String(def.table)}" is not defined in the schema`,
        hint: `Tables: ${Object.keys(ctx.schema).join(', ')}.`,
      });
    } else {
      if (!param) {
        push(ctx, {
          severity: 'error',
          code: 'INVALID_CHANNEL',
          path: `${path}.topic`,
          message: `Channel "${name}" names a table but its topic has no {parameter} for the row's key`,
          hint: `Use topic: '${name}:{id}' — the parameter is ${def.table}'s primary key.`,
        });
      }
      if (typeof target.primaryKey !== 'string' && Array.isArray(target.compositePrimaryKey)) {
        push(ctx, {
          severity: 'error',
          code: 'INVALID_CHANNEL',
          path: `${path}.table`,
          message: `Table "${def.table}" has a composite primary key; a channel topic can carry only one key`,
          hint: 'Point the channel at a table with a single primaryKey, or drop table and write the check with policy.custom().',
        });
      }
      if (!isReadable(target)) {
        push(ctx, {
          severity: 'warning',
          code: 'CHANNEL_TABLE_NOT_READABLE',
          path: `${path}.table`,
          message: `Table "${def.table}" has no select policy, so nobody can join channel "${name}"`,
          hint: `Add ${def.table}.policies.select: the channel is open to users who can read the row its topic names.`,
        });
      }
    }
  }

  let anyRule = false;
  for (const extension of ['broadcast', 'presence']) {
    const access = def[extension];
    if (access === undefined) continue;
    const accessPath = `${path}.${extension}`;
    if (!access || typeof access !== 'object' || Array.isArray(access)) {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_CHANNEL',
        path: accessPath,
        message: `${extension} must be { receive?, send? }`,
      });
      continue;
    }
    for (const [key, rule] of Object.entries(access)) {
      const rulePath = `${accessPath}.${key}`;
      if (!CHANNEL_ACCESS_KEYS.includes(key)) {
        push(ctx, {
          severity: 'error',
          code: 'INVALID_CHANNEL',
          path: rulePath,
          message: `Unknown ${extension} option "${key}"`,
          hint: 'Use receive (SELECT on realtime.messages) and send (INSERT).',
        });
        continue;
      }
      if (rule === undefined || rule === false) continue;
      anyRule = true;
      if (rule === true) continue;
      checkChannelRule(ctx, rulePath, rule, param);
      if (key === 'send' && anonCanWrite(rule)) {
        push(ctx, {
          severity: 'warning',
          code: 'CHANNEL_PUBLIC_SEND',
          path: rulePath,
          message: `Anyone with your anon key can send on channel "${name}" (${extension})`,
          hint: 'Use true (signed-in users) or a narrower rule unless anonymous senders are intended.',
        });
      }
    }
  }
  if (!anyRule) {
    push(ctx, {
      severity: 'warning',
      code: 'CHANNEL_CLOSED',
      path,
      message: `Channel "${name}" grants nothing: no broadcast/presence receive or send rule`,
      hint: 'Add e.g. broadcast: { receive: true, send: true }, or remove the channel.',
    });
  }
}

function checkChannelRule(ctx: Ctx, path: string, rule: any, param: string | undefined): void {
  if (!rule || typeof rule !== 'object' || typeof rule.kind !== 'string') {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_POLICY_RULE',
      path,
      message: `Channel rule must be true, false or a policy.*() rule, got ${JSON.stringify(rule)}`,
    });
    return;
  }
  if (!CHANNEL_RULE_KINDS.has(rule.kind)) {
    push(ctx, {
      severity: 'error',
      code: 'CHANNEL_RULE_NOT_SUPPORTED',
      path,
      message: `policy rule "${rule.kind}" reads columns of a table row; channel policies run on realtime.messages`,
      hint: 'Use true / isAuthenticated / public / none / hasRole / custom (with {param} for the topic parameter), any / all; '
        + 'set the channel table to require that the user can read the row.',
    });
    return;
  }
  switch (rule.kind) {
    case 'role':
      if (typeof rule.role !== 'string' || rule.role.length === 0) {
        push(ctx, { severity: 'error', code: 'INVALID_POLICY_RULE', path, message: 'policy.hasRole() needs a role name' });
      }
      break;
    case 'custom': {
      checkCustomExpression(ctx, path, rule.expression);
      if (typeof rule.expression !== 'string') break;
      for (const match of rule.expression.matchAll(/\{([a-z][a-z0-9_]*)\}/g)) {
        if (match[1] === param) continue;
        push(ctx, {
          severity: 'error',
          code: 'INVALID_CHANNEL',
          path,
          message: `policy.custom() uses {${match[1]}}, but the topic ${param ? `parameter is {${param}}` : 'has no parameter'}`,
        });
      }
      break;
    }
    case 'any':
    case 'all':
      if (!Array.isArray(rule.rules) || rule.rules.length === 0) {
        push(ctx, { severity: 'error', code: 'EMPTY_COMBINATOR', path, message: `policy.${rule.kind}([]) needs at least one rule` });
        break;
      }
      rule.rules.forEach((sub: unknown, i: number) => checkChannelRule(ctx, `${path}.${rule.kind}[${i}]`, sub, param));
      break;
    default:
      break;
  }
}

// ---- Edge Functions ----

const EDGE_FUNCTION_NAME = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;
const EDGE_FUNCTION_KEYS = ['auth', 'input', 'output'];
const EDGE_AUTH_MODES = new Set(['user', 'publishable', 'secret', 'none']);

function checkEdgeFunctions(ctx: Ctx, functions: Record<string, any>): void {
  const identifiers = new Map<string, string>();
  for (const [name, def] of Object.entries(functions)) {
    const path = `functions.${name}`;
    if (!EDGE_FUNCTION_NAME.test(name) || name.length > 63) {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_EDGE_FUNCTION',
        path,
        message: `Edge Function name "${name}" must be lowercase letters and digits joined by - or _ (at most 63 characters)`,
        hint: "Supabase recommends hyphens: 'invite-member'.",
      });
    } else {
      const camel = name.replace(/[-_]+([a-z0-9])/g, (_, c: string) => c.toUpperCase());
      const other = identifiers.get(camel);
      if (other) {
        push(ctx, {
          severity: 'error',
          code: 'INVALID_EDGE_FUNCTION',
          path,
          message: `Edge Functions "${other}" and "${name}" both become client.functions.${camel}`,
          hint: 'Rename one of them.',
        });
      }
      identifiers.set(camel, name);
    }
    if (!def || typeof def !== 'object' || Array.isArray(def)) {
      push(ctx, { severity: 'error', code: 'INVALID_EDGE_FUNCTION', path, message: 'Edge Functions are built with edgeFunction({ auth, input, output })' });
      continue;
    }
    for (const key of Object.keys(def)) {
      if (EDGE_FUNCTION_KEYS.includes(key)) continue;
      const suggestion = closest(key, EDGE_FUNCTION_KEYS);
      push(ctx, {
        severity: 'error',
        code: 'INVALID_EDGE_FUNCTION',
        path: `${path}.${key}`,
        message: `Unknown Edge Function option "${key}"; it would be ignored`,
        hint: suggestion ? `Did you mean "${suggestion}"? Options: ${EDGE_FUNCTION_KEYS.join(', ')}.` : `Options: ${EDGE_FUNCTION_KEYS.join(', ')}.`,
      });
    }

    const auth = def.auth === undefined ? ['user'] : typeof def.auth === 'string' ? [def.auth] : def.auth;
    const authOk = Array.isArray(auth) && auth.length > 0
      && auth.every((a: unknown) => typeof a === 'string' && EDGE_AUTH_MODES.has(a))
      && new Set(auth).size === auth.length
      && (!auth.includes('none') || auth[auth.length - 1] === 'none');
    if (!authOk) {
      push(ctx, {
        severity: 'error',
        code: 'INVALID_EDGE_FUNCTION',
        path: `${path}.auth`,
        message: `auth must be 'user', 'publishable', 'secret', 'none' or a non-empty array of them ('none' last), got ${JSON.stringify(def.auth)}`,
      });
    } else if (auth.includes('none')) {
      push(ctx, {
        severity: 'warning',
        code: 'EDGE_FUNCTION_PUBLIC',
        path: `${path}.auth`,
        message: `Edge Function "${name}" accepts calls without any credential (verify_jwt = false)`,
        hint: "Keep auth: 'none' for webhooks that verify their own signature; otherwise use 'user' or 'secret'.",
      });
    }

    checkEdgeFields(ctx, `${path}.input`, def.input, false);
    if (typeof def.output === 'string') {
      if (def.output !== 'void' && !isValidType(def.output)) {
        push(ctx, { severity: 'error', code: 'UNKNOWN_COLUMN_TYPE', path: `${path}.output`, message: `Unknown output type "${def.output}"`, hint: "Use a column type ('jsonb', 'uuid', ...), 'void', or an object of fields." });
      }
    } else {
      checkEdgeFields(ctx, `${path}.output`, def.output, true);
    }
  }
}

function checkEdgeFields(ctx: Ctx, path: string, fields: unknown, isOutput: boolean): void {
  if (fields === undefined) return;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    push(ctx, {
      severity: 'error',
      code: 'INVALID_EDGE_FUNCTION',
      path,
      message: `${isOutput ? 'output' : 'input'} must be an object of field → column type${isOutput ? ", a column type or 'void'" : ''}`,
      hint: "input: { email: 'text', role: \"enum('admin','member')\", note: 'text?' }",
    });
    return;
  }
  for (const [field, type] of Object.entries(fields as Record<string, unknown>)) {
    if (!IDENTIFIER.test(field)) {
      push(ctx, { severity: 'error', code: 'INVALID_IDENTIFIER', path: `${path}.${field}`, message: `Field "${field}" is not lowercase snake_case` });
    }
    checkNamedEnum(ctx, `${path}.${field}`, type);
    if (typeof type !== 'string' || !(isValidType(type) || /^varchar\(\d+\)$/.test(baseOf(type)))) {
      push(ctx, {
        severity: 'error',
        code: 'UNKNOWN_COLUMN_TYPE',
        path: `${path}.${field}`,
        message: `Unknown field type ${JSON.stringify(type)}`,
        hint: `Use one of: ${[...SCALAR_TYPES].join(', ')}, "enum('a','b')", varchar(n), numeric(p,s); add ? for optional.`,
      });
    }
  }
}
