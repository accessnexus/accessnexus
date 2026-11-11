/**
 * Audit mode C (black-box): what can an anonymous visitor read through the public
 * PostgREST API? Lists tables from the OpenAPI root, then sends one HEAD request per
 * table with `Prefer: count=exact` and `limit=0`. HEAD responses have no body, so row
 * values are never received, stored or printed: only the row count (Content-Range) and
 * the column names (from the OpenAPI definitions) are kept.
 *
 * Safety: needs an explicit ownership flag, refuses service-role keys, is rate limited,
 * has a per-request timeout and a request cap, and never echoes the key.
 */
import { CliError } from '../output.js';
import { SEVERITY_ORDER } from './findings.js';
import { qualifiedName } from './matrix.js';
import type { AuditReport, Finding, MatrixRow, Severity } from './types.js';

export const DEFAULT_RATE = 5;
export const MAX_RATE = 20;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_REQUESTS = 300;

export interface BlackboxFlags {
  'project-url'?: string;
  'anon-key'?: string;
  'i-own-this'?: boolean;
  /** Comma-separated table names to probe when the OpenAPI root is not readable. */
  tables?: string;
  /** Max requests per second. */
  rate?: string;
  /** Per-request timeout in ms. */
  'request-timeout'?: string;
  'max-requests'?: string;
}

export interface BlackboxOptions {
  baseUrl: string;
  anonKey: string;
  tables: string[] | null;
  rate: number;
  timeoutMs: number;
  maxRequests: number;
}

export interface BlackboxDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface ExposedTable {
  table: string;
  /** Rows visible to the anonymous role; null when the server did not report a count. */
  rows: number | null;
  /** Column names from the OpenAPI definitions (empty when unknown). Names only. */
  columns: string[];
}

/** What one HEAD probe showed. `none_visible` is NOT a pass: RLS may hide rows, or the table is empty. */
export type ProbeStatus = 'visible' | 'none_visible' | 'denied' | 'error';

export interface ProbedTable {
  table: string;
  status: ProbeStatus;
  /** Rows visible to anon (from Content-Range); null when not reported or not readable. */
  rows: number | null;
}

export interface BlackboxResult {
  host: string;
  /** Tables probed (one HEAD request each). */
  probed: number;
  requests: number;
  /** Tables skipped because the request cap was reached. */
  skipped: number;
  /** Probed tables answered with 401/403/404 (no privilege, or not exposed by the API). */
  denied: number;
  /** Probed tables answered with any other non-2xx status (inconclusive). */
  errors: number;
  /** Every probed table with its outcome (feeds the anon column of the matrix). */
  tables: ProbedTable[];
  /** Tables where a visitor sees at least one row (or an unknown count): the only exposures. */
  exposed: ExposedTable[];
}

const TABLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

function intFlag(name: string, raw: string | undefined, def: number, min: number, max: number): number {
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CliError('INVALID_FLAG_VALUE', `--${name} must be an integer between ${min} and ${max}`, { hint: `Default: ${def}.` });
  }
  return n;
}

/** Strip anything that could echo the key from a message. */
export function redactKey(text: string, key: string): string {
  return key ? text.split(key).join('[redacted]') : text;
}

function jwtRole(key: string): string | null {
  const parts = key.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { role?: unknown };
    return typeof payload.role === 'string' ? payload.role : null;
  } catch {
    return null;
  }
}

/** Validate flags and environment before any request is made. */
export function parseBlackboxOptions(flags: BlackboxFlags, env: Record<string, string | undefined>): BlackboxOptions {
  if (flags['i-own-this'] !== true) {
    throw new CliError('AUDIT_OWNERSHIP_REQUIRED', 'Black-box mode sends requests to a live API; it needs proof that you own the project', {
      hint: 'Pass --i-own-this to confirm the project is yours (or that you have written permission to test it). Probing projects you do not own is not supported.',
    });
  }
  const raw = flags['project-url'] ?? '';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError('INVALID_FLAG_VALUE', '--project-url must be a URL like https://<ref>.supabase.co', {
      hint: 'This is the public project API URL, not the Postgres connection string (that is --db-url).',
    });
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new CliError('INVALID_FLAG_VALUE', '--project-url must use https (http only for localhost)', {
      hint: 'Example: --project-url https://abcdefghijklmnopqrst.supabase.co',
    });
  }
  if (url.username || url.password) {
    throw new CliError('INVALID_FLAG_VALUE', '--project-url must not contain credentials', { hint: 'Pass the key with --anon-key or ACCESSNEXUS_ANON_KEY.' });
  }
  const anonKey = (flags['anon-key'] ?? env.ACCESSNEXUS_ANON_KEY ?? '').trim();
  if (!anonKey) {
    throw new CliError('AUDIT_ANON_KEY_MISSING', 'Black-box mode needs the project anon (publishable) key', {
      hint: 'Set ACCESSNEXUS_ANON_KEY (preferred: flags end up in shell history) or pass --anon-key <key>.',
    });
  }
  if (anonKey.startsWith('sb_secret_') || jwtRole(anonKey) === 'service_role') {
    throw new CliError('AUDIT_ANON_KEY_INVALID', 'The key is a service-role/secret key; black-box mode only accepts the anon (publishable) key', {
      hint: 'A privileged key bypasses RLS and would report nothing true about visitors. Use the anon key, and rotate the secret key if it was exposed.',
    });
  }
  let tables: string[] | null = null;
  if (flags.tables !== undefined) {
    tables = [...new Set(flags.tables.split(',').map((t) => t.trim()).filter(Boolean))];
    const bad = tables.find((t) => !TABLE_NAME.test(t));
    if (tables.length === 0 || bad !== undefined) {
      throw new CliError('INVALID_FLAG_VALUE', `--tables must be a comma-separated list of snake_case table names${bad ? ` (got "${bad}")` : ''}`, {});
    }
  }
  return {
    baseUrl: url.origin,
    anonKey,
    tables,
    rate: intFlag('rate', flags.rate, DEFAULT_RATE, 1, MAX_RATE),
    timeoutMs: intFlag('request-timeout', flags['request-timeout'], DEFAULT_TIMEOUT_MS, 100, 120_000),
    maxRequests: intFlag('max-requests', flags['max-requests'], DEFAULT_MAX_REQUESTS, 2, 5000),
  };
}

interface OpenApi {
  paths?: Record<string, unknown>;
  definitions?: Record<string, { properties?: Record<string, unknown> } | undefined>;
}

/** Run the probe. Only `fetch` touches the network; the key never leaves a header. */
export async function runBlackbox(opts: BlackboxOptions, deps: BlackboxDeps = {}): Promise<BlackboxResult> {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const interval = Math.ceil(1000 / opts.rate);
  const headers: Record<string, string> = { apikey: opts.anonKey, Accept: 'application/json' };
  if (opts.anonKey.startsWith('eyJ')) headers.Authorization = `Bearer ${opts.anonKey}`;

  let requests = 0;
  let last = -Infinity;
  const send = async (path: string, method: 'GET' | 'HEAD', extra: Record<string, string> = {}): Promise<Response> => {
    const wait = last + interval - now();
    if (wait > 0) await sleep(wait);
    last = now();
    requests++;
    try {
      return await doFetch(`${opts.baseUrl}${path}`, {
        method,
        headers: { ...headers, ...extra },
        redirect: 'manual',
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
    } catch (err) {
      const msg = redactKey((err as Error).message ?? String(err), opts.anonKey);
      const timeout = (err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError';
      throw new CliError(timeout ? 'AUDIT_BLACKBOX_TIMEOUT' : 'AUDIT_BLACKBOX_UNREACHABLE', timeout ? `Request timed out after ${opts.timeoutMs} ms` : `Could not reach ${opts.baseUrl}: ${msg}`, {
        hint: 'Check --project-url and your network; raise --request-timeout if the API is slow.',
      });
    }
  };

  let names: string[];
  const columnsByTable = new Map<string, string[]>();
  if (opts.tables) {
    names = opts.tables;
  } else {
    const res = await send('/rest/v1/', 'GET');
    if (res.status === 401 || res.status === 403) {
      throw new CliError('AUDIT_BLACKBOX_NO_SCHEMA', 'The API root (OpenAPI) is not readable with the anon key, so tables cannot be listed', {
        hint: 'That is good hardening. To probe known tables anyway pass --tables a,b,c.',
      });
    }
    if (!res.ok) {
      throw new CliError('AUDIT_BLACKBOX_BAD_RESPONSE', `The API root answered HTTP ${res.status}; is --project-url a Supabase project URL?`, {});
    }
    let doc: OpenApi;
    try {
      doc = (await res.json()) as OpenApi;
    } catch {
      throw new CliError('AUDIT_BLACKBOX_BAD_RESPONSE', 'The API root did not return a JSON OpenAPI document', {});
    }
    names = Object.keys(doc.paths ?? {})
      .map((p) => p.replace(/^\//, ''))
      .filter((p) => p !== '' && !p.includes('/') && TABLE_NAME.test(p))
      .sort();
    for (const n of names) columnsByTable.set(n, Object.keys(doc.definitions?.[n]?.properties ?? {}).sort());
  }

  const result: BlackboxResult = { host: new URL(opts.baseUrl).host, probed: 0, requests: 0, skipped: 0, denied: 0, errors: 0, tables: [], exposed: [] };
  for (const name of names) {
    if (requests >= opts.maxRequests) {
      result.skipped++;
      continue;
    }
    // HEAD: no body can come back. limit=0 plus count=exact yields only Content-Range.
    const res = await send(`/rest/v1/${name}?select=*&limit=0`, 'HEAD', { Prefer: 'count=exact' });
    result.probed++;
    if (res.status >= 200 && res.status < 300) {
      const m = /\/(\d+|\*)\s*$/.exec(res.headers.get('content-range') ?? '');
      const rows = m && m[1] !== '*' ? Number(m[1]) : null;
      // PostgREST answers 200 with count 0 when RLS filters everything: that is not an exposure.
      if (rows === 0) {
        result.tables.push({ table: name, status: 'none_visible', rows: 0 });
      } else {
        result.tables.push({ table: name, status: 'visible', rows });
        result.exposed.push({ table: name, rows, columns: columnsByTable.get(name) ?? [] });
      }
    } else if (res.status === 401 || res.status === 403 || res.status === 404) {
      result.denied++;
      result.tables.push({ table: name, status: 'denied', rows: null });
    } else {
      result.errors++;
      result.tables.push({ table: name, status: 'error', rows: null });
    }
  }
  result.requests = requests;
  return result;
}

const SENSITIVE = /pass(word)?|secret|token|email|phone|ssn|card/i;

/** Turn verified exposures into findings. Only rows a visitor can actually see count. */
export function blackboxFindings(bb: BlackboxResult): Finding[] {
  return bb.exposed.map((e): Finding => {
    const severity: Severity = e.rows === null ? 'medium' : 'high';
    const count = e.rows === null ? 'an unknown number of rows' : `${e.rows} row(s)`;
    const cols = e.columns.length > 0 ? ` Exposed columns: ${e.columns.join(', ')}.` : '';
    const sensitive = e.columns.filter((c) => SENSITIVE.test(c));
    const warn = sensitive.length > 0 ? ` Sensitive-looking columns: ${sensitive.join(', ')}.` : '';
    return {
      id: 'EXPOSED_TO_VISITOR',
      severity,
      table: `public.${e.table}`,
      message: `Exposed to visitor (verified): an anonymous request to the public API can read ${count}.${cols}${warn}`,
      remediation: 'If this is not meant to be public, tighten the SELECT policy (policy.isAuthenticated / isOwner / belongsTo) or revoke anon SELECT, then re-run the audit.',
    };
  });
}

/** Text for the anon cell of the matrix. Never claims "safe": an empty result proves nothing. */
export function probeCell(p: ProbedTable): string {
  switch (p.status) {
    case 'visible': return p.rows === null ? 'read: visible (count unknown)' : `read: visible (${p.rows} rows)`;
    case 'none_visible': return 'read: none visible (0 rows; table may be empty)';
    case 'denied': return 'read: none (denied)';
    case 'error': return 'read: unknown (probe failed)';
  }
}

/** Fill the anon column of the matrix from the probes (new rows for black-box only, annotate existing ones). */
function probeMatrix(matrix: MatrixRow[], bb: BlackboxResult): MatrixRow[] {
  const rows = matrix.map((r) => ({ ...r }));
  for (const p of bb.tables) {
    const q = qualifiedName({ schema: 'public', name: p.table });
    const existing = rows.find((r) => r.table === q);
    if (existing) {
      existing.anonProbe = probeCell(p);
      if (p.status === 'visible') existing.anonExposed = true;
    } else {
      rows.push({
        table: q,
        anon: { read: 'none', write: 'none' },
        authenticated: { read: 'none', write: 'none' },
        notes: ['authenticated not probed'],
        anonProbe: probeCell(p),
        anonExposed: p.status === 'visible',
      });
    }
  }
  return rows.sort((a, b) => a.table.localeCompare(b.table));
}

/** Merge verified findings into a report and re-tally the summary. */
export function mergeBlackbox(report: AuditReport, bb: BlackboxResult): AuditReport {
  const findings = [...report.findings, ...blackboxFindings(bb)].sort(
    (a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || a.table.localeCompare(b.table) || a.id.localeCompare(b.id),
  );
  const bySeverity = Object.fromEntries(SEVERITY_ORDER.map((s) => [s, 0])) as Record<Severity, number>;
  for (const f of findings) bySeverity[f.severity]++;
  const matrix = probeMatrix(report.matrix, bb);
  return { ...report, summary: { ...report.summary, tables: matrix.length, findings: findings.length, bySeverity }, matrix, findings };
}
