/**
 * `accessnexus audit`: read-only access audit of a live Supabase database.
 * Needs no schema file. Mode A reads through the Management API (token + project
 * ref), mode B through a Postgres connection string. Exit 0 when clean, 1 when
 * any critical exposure is found (the JSON report is still emitted).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CliError, log, paint } from '../output.js';
import { buildSnapshot, diffSnapshots, parseSnapshot, renderDiffText, serializeSnapshot, SNAPSHOT_VERSION, type AccessSnapshot } from './diff.js';
import { buildReport, renderText, toJson } from './render.js';
import { fetchSnapshot, redactUrl, type SourceOptions } from './source.js';
import { recordAudit, type TelemetryDeps } from '../telemetry.js';
import type { AuditReport } from './types.js';
import { mergeBlackbox, parseBlackboxOptions, runBlackbox, type BlackboxDeps, type BlackboxResult, type BlackboxFlags } from './blackbox.js';

export interface AuditFlags extends BlackboxFlags {
  url?: string;
  'db-url'?: string;
  'project-ref'?: string;
  /** Write the access snapshot (versioned JSON) to this file. */
  out?: string;
  /** Audit Supabase-managed schemas (auth, storage, realtime, ...) too. */
  'include-system-schemas'?: boolean;
}

export type AuditSourceChoice =
  | { mode: 'db'; dbUrl: string }
  | { mode: 'api'; projectRef: string };

export interface AuditEnv {
  [key: string]: string | undefined;
}

/**
 * Pick the transport. Explicit flags win over the environment:
 * --project-ref -> A, --db-url/--url -> B; otherwise A when both
 * SUPABASE_ACCESS_TOKEN and a project ref are present, else B from the DB URL envs.
 */
export function selectAuditSource(flags: AuditFlags, env: AuditEnv): AuditSourceChoice {
  const flagUrl = flags.url;
  const aliasUrl = flags['db-url'];
  if (flagUrl !== undefined && aliasUrl !== undefined && flagUrl !== aliasUrl) {
    throw new CliError('INVALID_FLAG_VALUE', '--url and --db-url were both passed with different values', {
      hint: '--db-url is an alias of --url: pass only one of them.',
    });
  }
  const flagDb = flagUrl ?? aliasUrl;
  const flagRef = flags['project-ref'];
  if (flagDb !== undefined && flagRef !== undefined) {
    throw new CliError('INVALID_FLAG_VALUE', '--db-url and --project-ref select different audit modes; pass only one', {
      hint: 'Use --project-ref with SUPABASE_ACCESS_TOKEN (no database password) or --db-url (read-only role), not both.',
    });
  }
  if (flagRef !== undefined) return { mode: 'api', projectRef: flagRef };
  if (flagDb !== undefined && flagDb !== '') return { mode: 'db', dbUrl: flagDb };

  const token = (env.SUPABASE_ACCESS_TOKEN ?? '').trim();
  const envRef = (env.SUPABASE_PROJECT_REF ?? '').trim();
  if (token && envRef) return { mode: 'api', projectRef: envRef };

  const dbUrl = env.ACCESSNEXUS_DB_URL || env.SUPABASE_DB_URL || env.DATABASE_URL;
  if (dbUrl) return { mode: 'db', dbUrl };

  throw new CliError('AUDIT_SOURCE_MISSING', 'audit needs a way to read the database, and none was found', {
    hint:
      'Mode A (no database password): set SUPABASE_ACCESS_TOKEN and pass --project-ref <ref> (or SUPABASE_PROJECT_REF). '
      + 'Mode B: pass --db-url <postgres-url> or set ACCESSNEXUS_DB_URL / SUPABASE_DB_URL / DATABASE_URL, ideally with a read-only role.',
  });
}

export interface RunAuditDeps {
  env?: AuditEnv;
  /** Test seam: replaces the real collector. */
  fetchSnapshot?: typeof fetchSnapshot;
  /** Test seam for mode C (fetch, sleep, clock). */
  blackbox?: BlackboxDeps;
  /** Test seam for the opt-in telemetry sender. */
  telemetry?: TelemetryDeps;
}

export async function runAudit(flags: AuditFlags, deps: RunAuditDeps = {}): Promise<Record<string, unknown>> {
  const env = deps.env ?? process.env;
  const blackboxFlagUsed = ['anon-key', 'i-own-this', 'tables', 'rate', 'request-timeout', 'max-requests'].some((k) => flags[k as keyof BlackboxFlags] !== undefined);
  if (flags['project-url'] === undefined && blackboxFlagUsed) {
    throw new CliError('INVALID_FLAG_VALUE', 'Black-box flags (--anon-key, --i-own-this, --tables, --rate, ...) need --project-url', {
      hint: 'Example: `ACCESSNEXUS_ANON_KEY=... accessnexus audit --project-url https://<ref>.supabase.co --i-own-this`.',
    });
  }
  // Validate mode C before touching any database.
  const bbOptions = flags['project-url'] !== undefined ? parseBlackboxOptions(flags, env) : null;
  const explicitSource = flags.url !== undefined || flags['db-url'] !== undefined || flags['project-ref'] !== undefined;

  const reportOptions = { includeSystemSchemas: flags['include-system-schemas'] === true };
  let report: AuditReport;
  let telemetryMode = 'C';
  let source: Record<string, unknown>;
  if (bbOptions && !explicitSource) {
    // Black-box only: no privileged source was asked for.
    source = { mode: 'blackbox', host: new URL(bbOptions.baseUrl).host };
    log(`\n${paint.bold('AccessNexus audit')} (black-box, ${bbOptions.baseUrl})\n`);
    report = buildReport({ tables: [] }, reportOptions);
  } else {
    const choice = selectAuditSource(flags, env);
    const options: SourceOptions = choice.mode === 'db' ? { mode: 'db', dbUrl: choice.dbUrl } : { mode: 'api', projectRef: choice.projectRef };
    telemetryMode = choice.mode === 'api' ? 'A' : 'B';
    source = choice.mode === 'db' ? { mode: 'db' as const, database: redactUrl(choice.dbUrl) } : { mode: 'api' as const, projectRef: choice.projectRef };
    log(`\n${paint.bold('AccessNexus audit')} (${choice.mode === 'api' ? `Management API, project ${choice.projectRef}` : `database ${redactUrl(choice.dbUrl)}`})\n`);
    report = buildReport(await (deps.fetchSnapshot ?? fetchSnapshot)(options), reportOptions);
  }
  // The snapshot (--out) holds catalog facts only; black-box findings are live probes.
  const catalogReport = report;
  let blackbox: BlackboxResult | undefined;
  if (bbOptions) {
    if (telemetryMode !== 'C') telemetryMode += '+C';
    blackbox = await runBlackbox(bbOptions, deps.blackbox);
    report = mergeBlackbox(report, blackbox);
  }
  const result: Record<string, unknown> = { source, ...toJson(report) };
  if (blackbox) result.blackbox = blackbox;

  if (flags.out !== undefined) {
    const path = resolve(flags.out);
    try {
      writeFileSync(path, serializeSnapshot(buildSnapshot(catalogReport)));
    } catch (err) {
      throw new CliError('AUDIT_OUT_WRITE_FAILED', `Could not write the snapshot to ${flags.out}: ${(err as Error).message}`, {
        hint: 'Check that the directory exists and is writable.',
      });
    }
    result.snapshot = { path: flags.out, formatVersion: SNAPSHOT_VERSION };
    log(`Snapshot written to ${flags.out}`);
  }

  log(renderText(report));
  await recordAudit(telemetryMode, report.findings, deps.telemetry ?? {});
  const critical = report.summary.bySeverity.critical;
  if (critical > 0) {
    throw new CliError('AUDIT_CRITICAL_FINDINGS', `${critical} critical exposure(s) found`, {
      hint: 'Apply the fix printed with each critical finding, then re-run the audit. For tables and policies: `accessnexus init --db-url`, edit, `accessnexus generate`, `accessnexus push`.',
      data: result,
    });
  }
  return result;
}

export interface AuditDiffFlags {
  base?: string;
  head?: string;
  'allow-widening'?: boolean;
}

function loadSnapshot(file: string): AccessSnapshot {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    throw new CliError('AUDIT_SNAPSHOT_INVALID', `Cannot read snapshot ${file}: ${(err as Error).message}`, {
      hint: 'Create it with `accessnexus audit --out <file>`.',
    });
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new CliError('AUDIT_SNAPSHOT_INVALID', `Snapshot ${file} is not valid JSON`, { hint: 'Create it with `accessnexus audit --out <file>`.' });
  }
  const parsed = parseSnapshot(json);
  if (typeof parsed === 'string') {
    throw new CliError('AUDIT_SNAPSHOT_INVALID', `Snapshot ${file} is invalid: ${parsed}`, { hint: 'Create it with `accessnexus audit --out <file>`.' });
  }
  return parsed;
}

/** `audit diff <base.json> <head.json>`: compare two snapshots offline (no database). */
export function runAuditDiff(flags: AuditDiffFlags): Record<string, unknown> {
  if (!flags.base || !flags.head) {
    throw new CliError('MISSING_ARGUMENT', 'audit diff needs two snapshot files', {
      hint: 'Example: `npx accessnexus audit diff base.json head.json`.',
    });
  }
  const diff = diffSnapshots(loadSnapshot(flags.base), loadSnapshot(flags.head), { allowWidening: flags['allow-widening'] === true });
  const result: Record<string, unknown> = { base: flags.base, head: flags.head, ...diff };
  log(renderDiffText(diff));
  if (diff.failed) {
    throw new CliError('AUDIT_ACCESS_WIDENED', 'Access was widened or a new critical finding appeared', {
      hint: 'Review the changes in the diff; pass --allow-widening if the widening is intended.',
      data: result,
    });
  }
  return result;
}
