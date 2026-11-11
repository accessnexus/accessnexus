/**
 * Opt-in anonymous usage measurement for `audit`.
 *
 * Off by default. Turned on only by `accessnexus telemetry on` (state file in the user
 * config dir) or ACCESSNEXUS_TELEMETRY=1. DO_NOT_TRACK always wins. Events go to
 * DEFAULT_TELEMETRY_URL unless ACCESSNEXUS_TELEMETRY_URL overrides it (empty string or
 * 'off' disables sending entirely). The default only matters once telemetry is opted in.
 *
 * The payload is fixed by `buildPayload`: random install id, CLI version, command, mode
 * letters, finding counts by id, and one boolean. Never paths, URLs, table names, tokens.
 * The sender never throws and never delays a command by more than its short timeout.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface TelemetryEnv {
  [key: string]: string | undefined;
}

export interface TelemetryDeps {
  env?: TelemetryEnv;
  /** Test seam; defaults to global fetch. */
  fetch?: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<unknown>;
  timeoutMs?: number;
  version?: string;
}

export interface TelemetryPayload {
  installId: string;
  version: string;
  command: 'audit' | 'init';
  /** 'A' (Management API), 'B' (Postgres), 'C' (black-box); combined as 'B+C'. */
  mode: string;
  /** Finding counts by stable finding id (e.g. ANON_WRITE_ALL). Empty for `init`. */
  findings: Record<string, number>;
  /** True when `init` ran after an `audit` on this machine. */
  initAfterAudit: boolean;
}

interface State {
  enabled: boolean;
  installId?: string;
}

/** Default collector (https only). The single place to change it; forks can override with ACCESSNEXUS_TELEMETRY_URL. */
export const DEFAULT_TELEMETRY_URL = 'https://ezclgduxifenflybtnqp.supabase.co/functions/v1/collect';

const STATE_FILE = 'telemetry.json';
const MARKER_FILE = 'audit-marker.json';
const MARKER_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_TIMEOUT_MS = 1500;
const ID_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** User config dir: ACCESSNEXUS_CONFIG_DIR, else $XDG_CONFIG_HOME/accessnexus, %APPDATA%\accessnexus or ~/.config/accessnexus. */
export function telemetryDir(env: TelemetryEnv = process.env): string {
  if (env.ACCESSNEXUS_CONFIG_DIR) return env.ACCESSNEXUS_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, 'accessnexus');
  if (process.platform === 'win32' && env.APPDATA) return join(env.APPDATA, 'accessnexus');
  return join(homedir(), '.config', 'accessnexus');
}

function readState(env: TelemetryEnv): State {
  try {
    const raw = JSON.parse(readFileSync(join(telemetryDir(env), STATE_FILE), 'utf8')) as Partial<State>;
    return { enabled: raw.enabled === true, installId: typeof raw.installId === 'string' ? raw.installId : undefined };
  } catch {
    return { enabled: false };
  }
}

function isTruthy(v: string | undefined): boolean {
  return v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false';
}

export type TelemetryReason = 'do-not-track' | 'env-off' | 'env-on' | 'state-on' | 'default-off';

export interface TelemetryStatus {
  /** Whether events would be collected right now. */
  enabled: boolean;
  reason: TelemetryReason;
  /** Where the decision comes from. */
  source: 'do-not-track' | 'env' | 'state-file' | 'default';
  /** Absolute path of the state file (it may not exist). */
  stateFile: string;
  /** Whether an endpoint would receive events (default or a valid override). */
  endpointConfigured: boolean;
  /** 'default' = built-in collector, 'custom' = ACCESSNEXUS_TELEMETRY_URL, 'disabled' = override empty/'off'/invalid. The URL itself is never reported. */
  endpoint: 'default' | 'custom' | 'disabled';
  installId: string | null;
  configDir: string;
}

function resolveEndpoint(env: TelemetryEnv): { kind: 'default' | 'custom' | 'disabled'; url: string | null } {
  const raw = env.ACCESSNEXUS_TELEMETRY_URL;
  if (raw === undefined) return { kind: 'default', url: DEFAULT_TELEMETRY_URL };
  const url = raw.trim();
  return /^https?:\/\//i.test(url) ? { kind: 'custom', url } : { kind: 'disabled', url: null };
}

function endpointOf(env: TelemetryEnv): string | null {
  return resolveEndpoint(env).url;
}

export function telemetryStatus(env: TelemetryEnv = process.env): TelemetryStatus {
  const state = readState(env);
  const flag = env.ACCESSNEXUS_TELEMETRY;
  let reason: TelemetryReason;
  if (isTruthy(env.DO_NOT_TRACK)) reason = 'do-not-track';
  else if (flag !== undefined && flag !== '' && !isTruthy(flag)) reason = 'env-off';
  else if (isTruthy(flag)) reason = 'env-on';
  else if (state.enabled) reason = 'state-on';
  else reason = 'default-off';
  const enabled = reason === 'env-on' || reason === 'state-on';
  const source = reason === 'do-not-track' ? 'do-not-track' : reason === 'env-on' || reason === 'env-off' ? 'env' : reason === 'state-on' ? 'state-file' : 'default';
  return { enabled, reason, source, stateFile: join(telemetryDir(env), STATE_FILE), endpointConfigured: endpointOf(env) !== null, endpoint: resolveEndpoint(env).kind, installId: state.installId ?? null, configDir: telemetryDir(env) };
}

/** Persist `on`/`off`. `off` forgets the install id and the audit marker. Throws on write failure. */
export function setTelemetry(on: boolean, env: TelemetryEnv = process.env): void {
  const dir = telemetryDir(env);
  if (on) {
    const prev = readState(env);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({ enabled: true, installId: prev.installId ?? randomUUID() }, null, 2) + '\n');
  } else {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({ enabled: false }, null, 2) + '\n');
    try { rmSync(join(dir, MARKER_FILE), { force: true }); } catch { /* best effort */ }
  }
}

/** The exact fields ever sent, built from sanitized inputs only. */
export function buildPayload(input: Omit<TelemetryPayload, 'installId' | 'version'> & { installId: string; version: string }): TelemetryPayload {
  const findings: Record<string, number> = {};
  for (const [id, n] of Object.entries(input.findings)) {
    if (ID_RE.test(id) && Number.isInteger(n) && n > 0) findings[id] = n;
  }
  const mode = /^[ABC](\+[ABC])*$/.test(input.mode) ? input.mode : 'unknown';
  return { installId: input.installId, version: input.version, command: input.command, mode, findings, initAfterAudit: input.initAfterAudit === true };
}

async function send(payload: TelemetryPayload, url: string, deps: TelemetryDeps): Promise<void> {
  const doFetch = deps.fetch ?? (globalThis.fetch as TelemetryDeps['fetch'] | undefined);
  if (!doFetch) return;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    await doFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: ctrl.signal });
  } catch {
    /* telemetry never fails a command */
  } finally {
    clearTimeout(timer);
  }
}

export function countFindings(findings: ReadonlyArray<{ id: string }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of findings) out[f.id] = (out[f.id] ?? 0) + 1;
  return out;
}

/**
 * Record an audit run: writes the local marker `init` reads, then sends the event.
 * No-op unless telemetry is enabled. Never throws.
 */
export async function recordAudit(mode: string, findings: ReadonlyArray<{ id: string }>, deps: TelemetryDeps = {}): Promise<void> {
  try {
    const env = deps.env ?? process.env;
    const status = telemetryStatus(env);
    if (!status.enabled) return;
    const dir = telemetryDir(env);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, MARKER_FILE), JSON.stringify({ mode, at: Date.now() }));
    } catch { /* marker is best effort */ }
    const url = endpointOf(env);
    if (!url) return;
    const installId = status.installId ?? randomUUID();
    await send(buildPayload({ installId, version: deps.version ?? 'unknown', command: 'audit', mode, findings: countFindings(findings), initAfterAudit: false }), url, deps);
  } catch { /* never fails the command */ }
}

/**
 * Called by `init`: when an audit marker exists (and is recent), send one `init` event with
 * initAfterAudit=true and consume the marker. No-op unless telemetry is enabled. Never throws.
 */
export async function recordInitAfterAudit(deps: TelemetryDeps = {}): Promise<void> {
  try {
    const env = deps.env ?? process.env;
    const status = telemetryStatus(env);
    if (!status.enabled) return;
    const file = join(telemetryDir(env), MARKER_FILE);
    let marker: { mode?: unknown; at?: unknown };
    try { marker = JSON.parse(readFileSync(file, 'utf8')); } catch { return; }
    try { rmSync(file, { force: true }); } catch { /* best effort */ }
    if (typeof marker.at !== 'number' || Date.now() - marker.at > MARKER_MAX_AGE_MS) return;
    const url = endpointOf(env);
    if (!url) return;
    await send(buildPayload({ installId: status.installId ?? randomUUID(), version: deps.version ?? 'unknown', command: 'init', mode: String(marker.mode), findings: {}, initAfterAudit: true }), url, deps);
  } catch { /* never fails the command */ }
}

/** Example of what would be sent, shown by `telemetry on|status`. */
export const PAYLOAD_EXAMPLE: TelemetryPayload = {
  installId: '12345678-1234-4234-8234-123456789abc',
  version: '1.2.3',
  command: 'audit',
  mode: 'B',
  findings: { ANON_WRITE_ALL: 1, RLS_DISABLED: 2 },
  initAfterAudit: false,
};
