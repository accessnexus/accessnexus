/**
 * Snapshot collectors for `accessnexus audit`. The only I/O of the audit
 * module. Two transports share one SQL set and one row mapper:
 *   - mode B: `pg` with a connection string (read-only transaction);
 *   - mode A: Supabase Management API `database/query/read-only`.
 * Catalog queries only (pg_class, pg_namespace, pg_policies, privilege
 * functions, and pg_proc for the functions unclassified policies call): no
 * table row is ever read, and nothing is written.
 */
import { CliError } from '../output.js';
import { dbConnectTimeoutMs } from '../db-timeout.js';
import { warn } from '../output.js';
import { unclassifiedFunctionNames } from './findings.js';
import type { AuditFunction, AuditPolicy, AuditRole, AuditSnapshot, AuditTable, PolicyCmd, RoleGrants } from './types.js';

const NON_SYSTEM_SCHEMAS = `n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`;

/** One row per ordinary/partitioned table, extension-owned tables excluded. */
export const TABLES_SQL = `
SELECT n.nspname AS schema_name, c.relname AS table_name,
       c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced,
       ${grantCols('anon')},
       ${grantCols('authenticated')}
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND ${NON_SYSTEM_SCHEMAS}
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                  WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
ORDER BY n.nspname, c.relname`;

/** has_table_privilege covers own grants, PUBLIC and role inheritance; a missing role means no access. */
function grantCols(role: AuditRole): string {
  return ['select', 'insert', 'update', 'delete']
    .map(
      (p) =>
        `(EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${role}') ` +
        `AND pg_catalog.has_table_privilege('${role}', c.oid, '${p.toUpperCase()}')) AS ${role}_${p}`,
    )
    .join(', ');
}

export const POLICIES_SQL = `
SELECT schemaname AS schema_name, tablename AS table_name, policyname AS policy_name,
       cmd, permissive, roles::text AS roles, qual, with_check,
       ('public' = ANY(roles) OR EXISTS (
         SELECT 1 FROM pg_catalog.pg_roles me JOIN pg_catalog.pg_roles r ON r.rolname = ANY(roles)
         WHERE me.rolname = 'anon' AND pg_catalog.pg_has_role(me.oid, r.oid, 'USAGE'))) AS applies_anon,
       ('public' = ANY(roles) OR EXISTS (
         SELECT 1 FROM pg_catalog.pg_roles me JOIN pg_catalog.pg_roles r ON r.rolname = ANY(roles)
         WHERE me.rolname = 'authenticated' AND pg_catalog.pg_has_role(me.oid, r.oid, 'USAGE'))) AS applies_authenticated
FROM pg_catalog.pg_policies
WHERE schemaname NOT LIKE 'pg\\_%' AND schemaname <> 'information_schema'
ORDER BY schemaname, tablename, policyname`;

/** At most this many function names are looked up, and at most this many rows kept. */
export const FUNCTION_CAP = 50;
const FUNCTION_BODY_CHARS = 300;
const SAFE_NAME = /^[a-z_][a-z0-9_]*$/i;

/**
 * Functions the unclassified policies call, by name (public + user schemas, extension-owned excluded).
 * Catalog only (pg_proc): names, flags and the first 300 characters of the body; no row data.
 * Returns null when there is nothing to look up. Names are validated identifiers and quoted as literals.
 */
export function functionsSql(names: string[]): string | null {
  const safe = [...new Set(names.map((n) => n.replace(/"/g, '').split('.').pop()!.toLowerCase()).filter((n) => SAFE_NAME.test(n)))].slice(0, FUNCTION_CAP);
  if (safe.length === 0) return null;
  const list = safe.map((n) => `'${n}'`).join(', ');
  return `
SELECT n.nspname AS schema_name, p.proname AS function_name,
       pg_catalog.pg_get_function_identity_arguments(p.oid) AS args,
       p.prosecdef AS security_definer,
       (p.prosrc ~* 'auth\\.(uid|jwt)\\s*\\(' OR p.prosrc ~* 'current_setting\\s*\\(\\s*''request\\.jwt') AS uses_auth,
       pg_catalog.left(p.prosrc, ${FUNCTION_BODY_CHARS}) AS body
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE p.prokind = 'f' AND p.proname IN (${list}) AND ${NON_SYSTEM_SCHEMAS}
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                  WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
ORDER BY n.nspname, p.proname, p.oid
LIMIT ${FUNCTION_CAP}`;
}

type Row = Record<string, unknown>;

function bool(v: unknown): boolean {
  return v === true || v === 't' || v === 'true';
}

/** pg returns name[] as "{a,b}" text (we cast to text); the API returns the same text. Accept arrays too. */
function parseRoles(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v !== 'string') return [];
  const inner = v.trim().replace(/^\{/, '').replace(/\}$/, '');
  if (inner === '') return [];
  return inner.split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
}

function grants(row: Row, role: AuditRole): RoleGrants {
  return {
    select: bool(row[`${role}_select`]),
    insert: bool(row[`${role}_insert`]),
    update: bool(row[`${role}_update`]),
    delete: bool(row[`${role}_delete`]),
  };
}

const CMDS: readonly string[] = ['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'];

function rowsToFunctions(rows: Row[]): AuditFunction[] {
  return rows.map((r) => ({
    schema: String(r.schema_name),
    name: String(r.function_name),
    args: typeof r.args === 'string' ? r.args : '',
    securityDefiner: bool(r.security_definer),
    usesAuthUid: bool(r.uses_auth),
    definition: String(r.body ?? '').replace(/\s+/g, ' ').trim().slice(0, FUNCTION_BODY_CHARS),
  }));
}

/** Warn when the function lookup hit its cap, so a missing entry is never mistaken for "not found". */
function noteFunctionCap(requested: number, got: number): void {
  if (requested > FUNCTION_CAP || got >= FUNCTION_CAP) {
    warn(`Function context is capped at ${FUNCTION_CAP}: some functions called by unclassified policies may be missing from the catalog notes.`);
  }
}

/**
 * Shared by both transports: rows from TABLES_SQL / POLICIES_SQL (and optionally FUNCTIONS) to an AuditSnapshot.
 * `functionRows` undefined means the function catalog was not queried.
 */
export function rowsToSnapshot(tableRows: Row[], policyRows: Row[], functionRows?: Row[]): AuditSnapshot {
  const tables = new Map<string, AuditTable>();
  for (const r of tableRows) {
    const schema = String(r.schema_name);
    const name = String(r.table_name);
    tables.set(`${schema}.${name}`, {
      schema,
      name,
      rlsEnabled: bool(r.rls_enabled),
      rlsForced: bool(r.rls_forced),
      grants: { anon: grants(r, 'anon'), authenticated: grants(r, 'authenticated') },
      policies: [],
    });
  }
  for (const r of policyRows) {
    const t = tables.get(`${String(r.schema_name)}.${String(r.table_name)}`);
    if (!t) continue; // policy on a view/foreign table: out of scope
    const cmd = String(r.cmd).toUpperCase();
    const policy: AuditPolicy = {
      name: String(r.policy_name),
      // An unknown command is widened to ALL: never narrower than reality (fail closed).
      cmd: (CMDS.includes(cmd) ? cmd : 'ALL') as PolicyCmd,
      roles: parseRoles(r.roles),
      ...(r.applies_anon !== undefined && r.applies_authenticated !== undefined
        ? { appliesTo: { anon: bool(r.applies_anon), authenticated: bool(r.applies_authenticated) } }
        : {}),
      permissive: r.permissive === undefined ? true : bool(r.permissive) || r.permissive === 'PERMISSIVE',
      using: typeof r.qual === 'string' ? r.qual : null,
      withCheck: typeof r.with_check === 'string' ? r.with_check : null,
    };
    t.policies.push(policy);
  }
  const snapshot: AuditSnapshot = { tables: [...tables.values()] };
  if (functionRows !== undefined) snapshot.functions = rowsToFunctions(functionRows);
  return snapshot;
}

/** Second phase shared by both transports: which functions to look up, given the already-fetched snapshot. */
function functionsQuery(base: AuditSnapshot): { sql: string; requested: number } | null {
  const names = unclassifiedFunctionNames(base.tables);
  const sql = functionsSql(names);
  return sql === null ? null : { sql, requested: names.length };
}

// ---------------------------------------------------------------- mode B (pg)

export interface PgLikeClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<{ rows: Row[] }>;
  end(): Promise<unknown>;
}

export interface DbSourceOptions {
  mode: 'db';
  dbUrl: string;
  /** Test seam: replaces the dynamic `pg` import. */
  createClient?: (dbUrl: string) => PgLikeClient | Promise<PgLikeClient>;
}

export function redactUrl(url: string): string {
  return url.replace(/(\/\/[^:/@]+:).*@/, '$1***@');
}

function shouldForceSsl(dbUrl: string): boolean {
  if (/\bsslmode=disable\b/i.test(dbUrl)) return false;
  if (/\bsslmode=(require|verify-ca|verify-full)\b/i.test(dbUrl)) return true;
  return /supabase\.(co|in)/i.test(dbUrl);
}

async function defaultClient(dbUrl: string): Promise<PgLikeClient> {
  let pg: any;
  try {
    const moduleName = 'pg';
    pg = await import(moduleName);
  } catch (cause) {
    throw new CliError('PG_DRIVER_MISSING', 'audit --db-url needs the "pg" Postgres driver, which is not installed', {
      hint: 'Install it: npm install -D pg (optional peer dependency), or use --project-ref with SUPABASE_ACCESS_TOKEN.',
      cause,
    });
  }
  const Ctor = pg.Client ?? pg.default?.Client;
  if (!Ctor) {
    throw new CliError('PG_DRIVER_MISSING', 'The installed "pg" package does not export Client', {
      hint: 'Reinstall it: npm install -D pg@8',
    });
  }
  const options: Record<string, unknown> = {
    connectionString: dbUrl,
    connectionTimeoutMillis: dbConnectTimeoutMs(),
    application_name: 'accessnexus-audit',
    statement_timeout: 30_000,
  };
  if (shouldForceSsl(dbUrl)) options.ssl = { rejectUnauthorized: false };
  return new Ctor(options);
}

async function fetchViaDb(opts: DbSourceOptions): Promise<AuditSnapshot> {
  const client = await (opts.createClient ?? defaultClient)(opts.dbUrl);
  try {
    try {
      await client.connect();
    } catch (error: any) {
      throw new CliError('DB_CONNECTION_FAILED', `Could not connect to the database (${redactUrl(opts.dbUrl)}): ${error?.message ?? error}`, {
        hint: 'Check the URL, password and network. For Supabase use the "Session pooler" connection string; append ?sslmode=disable only for a local database.',
        cause: error,
      });
    }
    try {
      await client.query('BEGIN READ ONLY');
      const tables = await client.query(TABLES_SQL);
      const policies = await client.query(POLICIES_SQL);
      const base = rowsToSnapshot(tables.rows, policies.rows);
      const fq = functionsQuery(base);
      if (fq === null) return base;
      const fns = await client.query(fq.sql);
      noteFunctionCap(fq.requested, fns.rows.length);
      return rowsToSnapshot(tables.rows, policies.rows, fns.rows);
    } catch (error: any) {
      if (error instanceof CliError) throw error;
      throw new CliError('AUDIT_QUERY_FAILED', `Catalog query failed: ${error?.message ?? error}`, {
        hint: 'The audit only reads pg_catalog. Check that the role may read it, or retry with the postgres role.',
        cause: error,
      });
    } finally {
      await client.query('ROLLBACK').catch(() => {});
    }
  } finally {
    await client.end().catch(() => {});
  }
}

// ---------------------------------------------------- mode A (Management API)

export const MANAGEMENT_API = 'https://api.supabase.com';
/** Documented Management API limit; reported in hints. */
export const API_RATE_LIMIT_PER_MIN = 120;

export interface ApiSourceOptions {
  mode: 'api';
  projectRef: string;
  /** Defaults to SUPABASE_ACCESS_TOKEN. */
  accessToken?: string;
  /** Test seam. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export type SourceOptions = DbSourceOptions | ApiSourceOptions;

async function apiQuery(o: ApiSourceOptions, token: string, sql: string): Promise<Row[]> {
  const doFetch = o.fetch ?? fetch;
  const url = `${MANAGEMENT_API}/v1/projects/${encodeURIComponent(o.projectRef)}/database/query/read-only`;
  let res: Response;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: sql }),
      signal: AbortSignal.timeout(o.timeoutMs ?? 30_000),
    });
  } catch (cause: any) {
    throw new CliError('AUDIT_API_UNREACHABLE', `Could not reach the Supabase Management API: ${cause?.message ?? cause}`, {
      hint: 'Check your network connection and retry, or use --db-url instead.',
      cause,
    });
  }
  if (!res.ok) throw await apiError(res, o.projectRef);
  let body: unknown;
  try {
    body = await res.json();
  } catch (cause) {
    throw new CliError('AUDIT_API_BAD_RESPONSE', 'The Management API returned a non-JSON response', { cause });
  }
  if (!Array.isArray(body)) {
    throw new CliError('AUDIT_API_BAD_RESPONSE', 'The Management API returned an unexpected response shape (expected an array of rows)');
  }
  return body as Row[];
}

async function apiError(res: Response, ref: string): Promise<CliError> {
  const detail = await res.text().then((t) => t.slice(0, 200)).catch(() => '');
  const suffix = detail ? `: ${detail}` : '';
  switch (res.status) {
    case 401:
      return new CliError('AUDIT_API_UNAUTHORIZED', 'The Management API rejected the access token (401)', {
        hint: 'Create a personal access token at supabase.com/dashboard/account/tokens and set SUPABASE_ACCESS_TOKEN.',
      });
    case 403:
      return new CliError('AUDIT_API_FORBIDDEN', `The token cannot read project "${ref}" (403)`, {
        hint: 'Use a token from an account that is a member of the project organization with database read access.',
      });
    case 404:
      return new CliError('AUDIT_API_NOT_FOUND', `Project "${ref}" was not found (404)`, {
        hint: 'Check --project-ref (the 20-character id in the dashboard URL).',
      });
    case 429: {
      const retry = res.headers.get('retry-after');
      return new CliError('AUDIT_API_RATE_LIMITED', 'Management API rate limit reached (429)', {
        hint: `The API allows about ${API_RATE_LIMIT_PER_MIN} requests/minute per token${retry ? `; retry in ${retry}s` : '; wait a minute and retry'}.`,
      });
    }
    default:
      return new CliError('AUDIT_API_ERROR', `Management API error ${res.status}${suffix}`, {
        hint: res.status >= 500 ? 'Supabase is having trouble; retry shortly or use --db-url.' : 'Check the project ref and token.',
      });
  }
}

async function fetchViaApi(o: ApiSourceOptions): Promise<AuditSnapshot> {
  if (!/^[A-Za-z0-9_-]+$/.test(o.projectRef)) {
    throw new CliError('INVALID_FLAG_VALUE', `Invalid project ref "${o.projectRef}"`, {
      hint: 'Use the 20-character project ref from the dashboard URL.',
    });
  }
  const token = (o.accessToken ?? process.env.SUPABASE_ACCESS_TOKEN ?? '').trim();
  if (!token) {
    throw new CliError('AUDIT_API_TOKEN_MISSING', 'SUPABASE_ACCESS_TOKEN is not set', {
      hint: 'Create a personal access token at supabase.com/dashboard/account/tokens and export SUPABASE_ACCESS_TOKEN, or use --db-url.',
    });
  }
  warn('The access token is sent only to api.supabase.com (read-only query endpoint); it is never stored or sent anywhere else.');
  // Sequential on purpose: two requests, well under the rate limit.
  const tables = await apiQuery(o, token, TABLES_SQL);
  const policies = await apiQuery(o, token, POLICIES_SQL);
  const base = rowsToSnapshot(tables, policies);
  const fq = functionsQuery(base);
  if (fq === null) return base;
  const fns = await apiQuery(o, token, fq.sql);
  noteFunctionCap(fq.requested, fns.length);
  return rowsToSnapshot(tables, policies, fns);
}

/** Collect an AuditSnapshot from a live database. Catalog-only, read-only. */
export async function fetchSnapshot(opts: SourceOptions): Promise<AuditSnapshot> {
  return opts.mode === 'db' ? fetchViaDb(opts) : fetchViaApi(opts);
}
