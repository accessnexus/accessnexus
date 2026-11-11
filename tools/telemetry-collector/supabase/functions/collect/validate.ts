/**
 * Pure validation of the telemetry payload (no Deno-only imports, so vitest can import it).
 * Mirrors `buildPayload` in src/cli/telemetry.ts: strict allowlist, unknown fields rejected.
 */
export const MAX_BODY_BYTES = 4096;
export const MAX_FINDING_TYPES = 64;
export const MAX_FINDING_COUNT = 1_000_000;

export interface CollectedEvent {
  installId: string;
  version: string;
  command: 'audit' | 'init';
  mode: string;
  findings: Record<string, number>;
  initAfterAudit: boolean;
}

export type ValidationResult = { ok: true; event: CollectedEvent } | { ok: false; error: string };

const KEYS = ['installId', 'version', 'command', 'mode', 'findings', 'initAfterAudit'] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,31}$/;
const MODE_RE = /^(unknown|[ABC](\+[ABC])*)$/;
const FINDING_ID_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

const fail = (error: string): ValidationResult => ({ ok: false, error });

export function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** Validate an already-parsed JSON value. */
export function validatePayload(input: unknown): ValidationResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('body must be an object');
  const o = input as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!(KEYS as readonly string[]).includes(k)) return fail(`unknown field: ${k.slice(0, 32)}`);
  for (const k of KEYS) if (!(k in o)) return fail(`missing field: ${k}`);

  if (typeof o.installId !== 'string' || !UUID_RE.test(o.installId)) return fail('installId must be a UUID');
  if (typeof o.version !== 'string' || !VERSION_RE.test(o.version)) return fail('invalid version');
  if (o.command !== 'audit' && o.command !== 'init') return fail('invalid command');
  if (typeof o.mode !== 'string' || !MODE_RE.test(o.mode)) return fail('invalid mode');
  if (typeof o.initAfterAudit !== 'boolean') return fail('initAfterAudit must be boolean');

  const f = o.findings;
  if (typeof f !== 'object' || f === null || Array.isArray(f)) return fail('findings must be an object');
  const entries = Object.entries(f as Record<string, unknown>);
  if (entries.length > MAX_FINDING_TYPES) return fail('too many finding types');
  const findings: Record<string, number> = {};
  for (const [id, n] of entries) {
    if (!FINDING_ID_RE.test(id)) return fail('invalid finding id');
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_FINDING_COUNT) return fail('invalid finding count');
    findings[id] = n;
  }

  return { ok: true, event: { installId: o.installId.toLowerCase(), version: o.version, command: o.command, mode: o.mode, findings, initAfterAudit: o.initAfterAudit } };
}

/** Validate a raw request body: size cap, JSON parse, then the allowlist. */
export function validateBody(raw: string): ValidationResult {
  if (byteLength(raw) > MAX_BODY_BYTES) return fail('body too large');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return fail('invalid JSON'); }
  return validatePayload(parsed);
}
