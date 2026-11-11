import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../cli/audit/source.js', async (orig) => {
  const real = await orig<typeof import('../cli/audit/source.js')>();
  return { ...real, fetchSnapshot: vi.fn() };
});

import { runCli } from '../cli/run.js';
import { selectAuditSource } from '../cli/audit/run.js';
import { fetchSnapshot } from '../cli/audit/source.js';
import { policy, table, UID } from './audit-fixtures.js';

const ENV = ['ACCESSNEXUS_DB_URL', 'SUPABASE_DB_URL', 'DATABASE_URL', 'SUPABASE_ACCESS_TOKEN', 'SUPABASE_PROJECT_REF'];
const saved: Record<string, string | undefined> = {};
const mocked = vi.mocked(fetchSnapshot);

async function cli(...argv: string[]): Promise<{ code: number; json: any }> {
  let stdout = '';
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { stdout += String(c); return true; }) as any),
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
  ];
  const code = await runCli([...argv, '--json']);
  spies.forEach((s) => s.mockRestore());
  return { code, json: JSON.parse(stdout) };
}

beforeEach(() => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  mocked.mockReset();
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const clean = { tables: [table({ name: 'notes', policies: [policy({ name: 'own', roles: ['authenticated'], using: `(user_id = ${UID})`, withCheck: `(user_id = ${UID})` })] })] };
const leaky = { tables: [table({ name: 'invoices', rlsEnabled: false, grants: { anon: { select: true, insert: true, update: true, delete: true }, authenticated: { select: true, insert: true, update: true, delete: true } } })] };

describe('selectAuditSource', () => {
  it('prefers explicit flags, then token+ref, then DB env', () => {
    expect(selectAuditSource({ 'db-url': 'postgres://x' }, { SUPABASE_ACCESS_TOKEN: 't', SUPABASE_PROJECT_REF: 'r' })).toEqual({ mode: 'db', dbUrl: 'postgres://x' });
    expect(selectAuditSource({ 'project-ref': 'abc' }, { DATABASE_URL: 'postgres://x' })).toEqual({ mode: 'api', projectRef: 'abc' });
    expect(selectAuditSource({}, { SUPABASE_ACCESS_TOKEN: 't', SUPABASE_PROJECT_REF: 'r', DATABASE_URL: 'postgres://x' })).toEqual({ mode: 'api', projectRef: 'r' });
    expect(selectAuditSource({}, { SUPABASE_DB_URL: 'postgres://y' })).toEqual({ mode: 'db', dbUrl: 'postgres://y' });
  });
  it('rejects conflicting flags and a missing source', () => {
    expect(() => selectAuditSource({ 'db-url': 'a', 'project-ref': 'b' }, {})).toThrow(/different audit modes/);
    expect(() => selectAuditSource({}, { SUPABASE_ACCESS_TOKEN: 't' })).toThrow(/none was found/);
  });
});

describe('accessnexus audit', () => {
  it('fails with AUDIT_SOURCE_MISSING and a hint when no source exists', async () => {
    const r = await cli('audit');
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ ok: false, command: 'audit', error: { code: 'AUDIT_SOURCE_MISSING' } });
    expect(r.json.error.hint).toContain('--project-ref');
    expect(mocked).not.toHaveBeenCalled();
  });

  it('exits 0 with one JSON object when clean (mode B)', async () => {
    mocked.mockResolvedValue(clean);
    const r = await cli('audit', '--db-url', 'postgres://u:secret@h/db');
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ ok: true, command: 'audit', precision: 'heuristic', source: { mode: 'db', database: 'postgres://u:***@h/db' } });
    expect(r.json.summary.bySeverity.critical).toBe(0);
    expect(r.json.remediation.steps.length).toBeGreaterThan(0);
    expect(JSON.stringify(r.json)).not.toContain('secret');
    expect(mocked).toHaveBeenCalledWith({ mode: 'db', dbUrl: 'postgres://u:secret@h/db' });
  });

  it('exits 1 on a critical exposure and still carries the report (mode A)', async () => {
    mocked.mockResolvedValue(leaky);
    process.env.SUPABASE_ACCESS_TOKEN = 'tok';
    const r = await cli('audit', '--project-ref', 'abcdefghijklmnopqrst');
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ ok: false, error: { code: 'AUDIT_CRITICAL_FINDINGS' }, source: { mode: 'api' } });
    expect(r.json.findings.some((f: any) => f.severity === 'critical')).toBe(true);
    expect(r.json.matrix[0].table).toBe('public.invoices');
    expect(mocked).toHaveBeenCalledWith({ mode: 'api', projectRef: 'abcdefghijklmnopqrst' });
  });

  it('treats an unclassified policy as a finding, never as a pass', async () => {
    mocked.mockResolvedValue({ tables: [table({ name: 'x', policies: [policy({ name: 'weird', using: 'my_fn(id)' })] })] });
    const r = await cli('audit', '--db-url', 'postgres://h/db');
    expect(r.json.findings.some((f: any) => f.id === 'UNCLASSIFIED_POLICY')).toBe(true);
  });

  it('maps unknown flags and lists audit in help', async () => {
    expect((await cli('audit', '--nope')).json.error.code).toBe('UNKNOWN_FLAG');
    const help = await cli('help');
    expect(JSON.stringify(help.json)).toContain('audit');
  });
});
