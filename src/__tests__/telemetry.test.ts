import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../cli/audit/source.js', async (orig) => {
  const real = await orig<typeof import('../cli/audit/source.js')>();
  return { ...real, fetchSnapshot: vi.fn() };
});

import { runCli } from '../cli/run.js';
import { runAudit } from '../cli/audit/run.js';
import { DEFAULT_TELEMETRY_URL, buildPayload, recordAudit, recordInitAfterAudit, setTelemetry, telemetryStatus } from '../cli/telemetry.js';
import { runTelemetry } from '../cli/telemetry-command.js';
import { table } from './audit-fixtures.js';

let dir: string;
let env: Record<string, string | undefined>;
const sent: Array<{ url: string; body: any }> = [];
const fakeFetch = async (url: string, init: { body: string }) => { sent.push({ url, body: JSON.parse(init.body) }); };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'an-telemetry-'));
  env = { ACCESSNEXUS_CONFIG_DIR: dir, ACCESSNEXUS_TELEMETRY_URL: 'https://t.example/e' };
  sent.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('telemetry state', () => {
  it('is off by default, also in CI', () => {
    expect(telemetryStatus(env)).toMatchObject({ enabled: false, reason: 'default-off', installId: null });
    expect(telemetryStatus({ ...env, CI: 'true' }).enabled).toBe(false);
  });
  it('on creates a random install id kept across on/on, off forgets it', () => {
    setTelemetry(true, env);
    const a = telemetryStatus(env);
    expect(a).toMatchObject({ enabled: true, reason: 'state-on' });
    expect(a.installId).toMatch(/^[0-9a-f-]{36}$/);
    setTelemetry(true, env);
    expect(telemetryStatus(env).installId).toBe(a.installId);
    setTelemetry(false, env);
    expect(telemetryStatus(env)).toMatchObject({ enabled: false, installId: null });
  });
  it('DO_NOT_TRACK wins over state and env', () => {
    setTelemetry(true, env);
    expect(telemetryStatus({ ...env, DO_NOT_TRACK: '1' })).toMatchObject({ enabled: false, reason: 'do-not-track' });
    expect(telemetryStatus({ ...env, DO_NOT_TRACK: '1', ACCESSNEXUS_TELEMETRY: '1' }).enabled).toBe(false);
  });
  it('ACCESSNEXUS_TELEMETRY=1 turns it on explicitly, =0 off', () => {
    expect(telemetryStatus({ ...env, ACCESSNEXUS_TELEMETRY: '1' }).enabled).toBe(true);
    setTelemetry(true, env);
    expect(telemetryStatus({ ...env, ACCESSNEXUS_TELEMETRY: '0' })).toMatchObject({ enabled: false, reason: 'env-off' });
  });
  it('reports whether an endpoint is configured', () => {
    expect(telemetryStatus(env)).toMatchObject({ endpointConfigured: true, endpoint: 'custom' });
    expect(telemetryStatus({ ACCESSNEXUS_CONFIG_DIR: dir })).toMatchObject({ endpointConfigured: true, endpoint: 'default' });
    for (const v of ['', 'off', 'javascript:x']) {
      expect(telemetryStatus({ ACCESSNEXUS_CONFIG_DIR: dir, ACCESSNEXUS_TELEMETRY_URL: v })).toMatchObject({ endpointConfigured: false, endpoint: 'disabled' });
    }
    expect(DEFAULT_TELEMETRY_URL).toMatch(/^https:\/\//);
  });
});

describe('payload', () => {
  it('keeps only the allowed fields and drops anything that is not a finding id', () => {
    const p = buildPayload({
      installId: 'id', version: '1.0.0', command: 'audit', mode: 'B+C', initAfterAudit: false,
      findings: { ANON_WRITE_ALL: 2, 'public.users': 1, RLS_DISABLED: 0 },
    });
    expect(p).toEqual({ installId: 'id', version: '1.0.0', command: 'audit', mode: 'B+C', findings: { ANON_WRITE_ALL: 2 }, initAfterAudit: false });
    expect(buildPayload({ ...p, mode: 'postgres://u:p@h/db' }).mode).toBe('unknown');
  });
});

describe('recordAudit / recordInitAfterAudit', () => {
  it('sends nothing and writes no marker when off', async () => {
    await recordAudit('B', [{ id: 'RLS_DISABLED' }], { env, fetch: fakeFetch });
    expect(sent).toEqual([]);
    expect(existsSync(join(dir, 'audit-marker.json'))).toBe(false);
  });
  it('sends to the default endpoint when on and no override is set', async () => {
    setTelemetry(true, env);
    delete env.ACCESSNEXUS_TELEMETRY_URL;
    await recordAudit('B', [], { env, fetch: fakeFetch });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(DEFAULT_TELEMETRY_URL);
  });
  it('sends nothing when off even though a default endpoint exists', async () => {
    delete env.ACCESSNEXUS_TELEMETRY_URL;
    await recordAudit('B', [{ id: 'RLS_DISABLED' }], { env, fetch: fakeFetch });
    await recordAudit('B', [], { env: { ...env, CI: 'true' }, fetch: fakeFetch });
    await recordInitAfterAudit({ env, fetch: fakeFetch });
    expect(sent).toEqual([]);
  });
  it('sends nothing with DO_NOT_TRACK even when opted in', async () => {
    setTelemetry(true, env);
    delete env.ACCESSNEXUS_TELEMETRY_URL;
    await recordAudit('B', [], { env: { ...env, DO_NOT_TRACK: '1' }, fetch: fakeFetch });
    expect(sent).toEqual([]);
  });
  it('is a no-op for sending when the URL override is empty or "off"', async () => {
    setTelemetry(true, env);
    for (const v of ['', 'off']) {
      env.ACCESSNEXUS_TELEMETRY_URL = v;
      await recordAudit('B', [], { env, fetch: fakeFetch });
    }
    expect(sent).toEqual([]);
  });
  it('sends counts by id, then init-after-audit once and consumes the marker', async () => {
    setTelemetry(true, env);
    await recordAudit('A', [{ id: 'ANON_WRITE_ALL' }, { id: 'ANON_WRITE_ALL' }, { id: 'RLS_DISABLED' }], { env, fetch: fakeFetch, version: '9.9.9' });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://t.example/e');
    expect(sent[0].body).toMatchObject({ version: '9.9.9', command: 'audit', mode: 'A', findings: { ANON_WRITE_ALL: 2, RLS_DISABLED: 1 }, initAfterAudit: false });
    expect(Object.keys(sent[0].body).sort()).toEqual(['command', 'findings', 'initAfterAudit', 'installId', 'mode', 'version']);

    await recordInitAfterAudit({ env, fetch: fakeFetch });
    expect(sent[1].body).toMatchObject({ command: 'init', mode: 'A', initAfterAudit: true, installId: sent[0].body.installId });
    await recordInitAfterAudit({ env, fetch: fakeFetch });
    expect(sent).toHaveLength(2);
  });
  it('init sends nothing without a prior audit or when off', async () => {
    setTelemetry(true, env);
    await recordInitAfterAudit({ env, fetch: fakeFetch });
    expect(sent).toEqual([]);
  });
  it('never throws on a failing or hanging endpoint', async () => {
    setTelemetry(true, env);
    await expect(recordAudit('B', [], { env, fetch: async () => { throw new Error('boom'); } })).resolves.toBeUndefined();
    const hang = (_u: string, init: { signal: AbortSignal }) => new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
    await expect(recordAudit('B', [], { env, fetch: hang, timeoutMs: 20 })).resolves.toBeUndefined();
  });
});

describe('runAudit integration', () => {
  it('reports mode and counts through the telemetry seam, never table names', async () => {
    setTelemetry(true, env);
    const leaky = { tables: [table({ name: 'secret_invoices', rlsEnabled: false, grants: { anon: { select: true, insert: true, update: true, delete: true }, authenticated: { select: true, insert: true, update: true, delete: true } } })] };
    await expect(runAudit({ 'db-url': 'postgres://user:pw@host/db' }, { env, fetchSnapshot: async () => leaky, telemetry: { env, fetch: fakeFetch } })).rejects.toMatchObject({ code: 'AUDIT_CRITICAL_FINDINGS' });
    expect(sent).toHaveLength(1);
    expect(sent[0].body.mode).toBe('B');
    expect(Object.keys(sent[0].body.findings).length).toBeGreaterThan(0);
    const text = JSON.stringify(sent[0].body);
    expect(text).not.toMatch(/secret_invoices|postgres|pw|host/);
  });
});

describe('telemetry command', () => {
  it('on / status / off and errors', () => {
    const on = runTelemetry('on', env);
    expect(on).toMatchObject({ action: 'on', enabled: true, source: 'state-file' });
    expect(on).not.toHaveProperty('payloadExample');
    const st = runTelemetry('status', env);
    expect(st).toMatchObject({ enabled: true, endpointConfigured: true, source: 'state-file', payloadExampleNote: expect.stringContaining('Illustrative') });
    expect(st).toHaveProperty('payloadExample');
    expect(runTelemetry('off', env)).toMatchObject({ enabled: false });
    expect(() => runTelemetry('', env)).toThrow(/needs an action/);
    expect(() => runTelemetry('maybe', env)).toThrow(/Unknown telemetry action/);
    expect(readFileSync(join(dir, 'telemetry.json'), 'utf8')).toContain('"enabled": false');
  });
  it('human output: `on` confirms without the example, `status` labels it once', () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { lines.push(String(m ?? '')); });
    try {
      runTelemetry('on', env);
      const onText = lines.join('\n');
      expect(onText).toContain('Telemetry turned ON');
      expect(onText).toContain(join(dir, 'telemetry.json'));
      expect(onText).toContain('telemetry off');
      expect(onText).not.toMatch(/ANON_WRITE_ALL|Example payload/);
      lines.length = 0;
      runTelemetry('status', env);
      const text = lines.join('\n');
      expect(text).toContain('Telemetry is ON');
      expect(text).toContain('Source: state file');
      expect(text).toContain('Endpoint: custom');
      expect(text.match(/Example payload \(illustrative values, not your data\)/g)).toHaveLength(1);
      expect(text).not.toContain(env.ACCESSNEXUS_TELEMETRY_URL as string);
      lines.length = 0;
      delete env.ACCESSNEXUS_TELEMETRY_URL;
      runTelemetry('status', env);
      const def = lines.join('\n');
      expect(def).toContain('Endpoint: default endpoint');
      expect(def).not.toContain(DEFAULT_TELEMETRY_URL);
      expect(def).not.toContain('supabase.co');
      lines.length = 0;
      env.ACCESSNEXUS_TELEMETRY_URL = 'off';
      runTelemetry('status', env);
      expect(lines.join('\n')).toContain('Endpoint: disabled');
    } finally {
      spy.mockRestore();
    }
  });
  it('works through the CLI with --json', async () => {
    const saved = process.env.ACCESSNEXUS_CONFIG_DIR;
    process.env.ACCESSNEXUS_CONFIG_DIR = dir;
    let out = '';
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { out += String(c); return true; }) as any);
    try {
      expect(await runCli(['telemetry', 'status', '--json'])).toBe(0);
    } finally {
      spy.mockRestore();
      if (saved === undefined) delete process.env.ACCESSNEXUS_CONFIG_DIR; else process.env.ACCESSNEXUS_CONFIG_DIR = saved;
    }
    expect(JSON.parse(out)).toMatchObject({ ok: true, command: 'telemetry', action: 'status', reason: expect.any(String) });
  });
});
