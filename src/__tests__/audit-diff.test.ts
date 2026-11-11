import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../cli/audit/source.js', async (orig) => {
  const real = await orig<typeof import('../cli/audit/source.js')>();
  return { ...real, fetchSnapshot: vi.fn() };
});

import { runCli } from '../cli/run.js';
import { fetchSnapshot } from '../cli/audit/source.js';
import { buildReport } from '../cli/audit/render.js';
import { buildSnapshot, diffSnapshots, parseSnapshot, serializeSnapshot, type AccessSnapshot } from '../cli/audit/diff.js';
import { policy, table, UID } from './audit-fixtures.js';

const own = policy({ name: 'own', roles: ['authenticated'], using: `(user_id = ${UID})`, withCheck: `(user_id = ${UID})` });
const snap = (tables: ReturnType<typeof table>[]): AccessSnapshot => buildSnapshot(buildReport({ tables }));
const open = { select: true, insert: true, update: true, delete: true };

describe('snapshot', () => {
  it('is stable, sorted and round-trips through parseSnapshot', () => {
    const a = snap([table({ name: 'b', policies: [own] }), table({ name: 'a', policies: [own] })]);
    const b = snap([table({ name: 'a', policies: [own] }), table({ name: 'b', policies: [own] })]);
    expect(serializeSnapshot(a)).toBe(serializeSnapshot(b));
    expect(a.matrix.map((r) => r.table)).toEqual(['public.a', 'public.b']);
    expect(a).toMatchObject({ format: 'accessnexus-audit-snapshot', formatVersion: 1 });
    expect(parseSnapshot(JSON.parse(serializeSnapshot(a)))).toEqual(a);
  });
  it('rejects foreign formats and versions', () => {
    expect(typeof parseSnapshot({})).toBe('string');
    expect(parseSnapshot({ format: 'accessnexus-audit-snapshot', formatVersion: 99, matrix: [], findings: [] })).toMatch(/formatVersion/);
    expect(parseSnapshot({ format: 'accessnexus-audit-snapshot', formatVersion: 1, matrix: [{ table: 't' }], findings: [] })).toMatch(/malformed/);
  });
});

describe('diffSnapshots', () => {
  const base = snap([table({ name: 'notes', policies: [own] }), table({ name: 'gone', policies: [own] })]);

  it('reports no change as clean', () => {
    const d = diffSnapshots(base, base);
    expect(d.failed).toBe(false);
    expect(d.scopeChanges).toEqual([]);
  });

  it('flags a widened scope and a narrowed one', () => {
    const wide = snap([table({ name: 'notes', policies: [policy({ name: 'p', roles: ['authenticated'], using: 'true', withCheck: 'true' })] }), table({ name: 'gone', policies: [] })]);
    const d = diffSnapshots(base, wide);
    expect(d.widened).toBe(true);
    expect(d.failed).toBe(true);
    expect(d.scopeChanges).toContainEqual({ table: 'public.notes', role: 'authenticated', operation: 'read', from: 'own', to: 'all', change: 'widened' });
    expect(d.scopeChanges.some((c) => c.table === 'public.gone' && c.change === 'narrowed')).toBe(true);
    expect(diffSnapshots(base, wide, { allowWidening: true }).failed).toBe(false);
  });

  it('flags RLS turned off, new critical findings, added and removed tables', () => {
    const head = snap([table({ name: 'notes', rlsEnabled: false, grants: { anon: open, authenticated: open } }), table({ name: 'fresh', policies: [own] })]);
    const d = diffSnapshots(base, head);
    expect(d.rlsDisabled).toEqual(['public.notes']);
    expect(d.newCritical).toBeGreaterThan(0);
    expect(d.tablesAdded).toEqual([{ table: 'public.fresh', exposed: false }]);
    expect(d.tablesRemoved).toEqual(['public.gone']);
    expect(d.failed).toBe(true);
  });

  it('does not fail for a new table scoped to own rows, but does for an exposed one', () => {
    const ok = diffSnapshots(base, snap([...[table({ name: 'notes', policies: [own] }), table({ name: 'gone', policies: [own] }), table({ name: 'n2', policies: [own] })]]));
    expect(ok.failed).toBe(false);
    const bad = diffSnapshots(base, snap([table({ name: 'notes', policies: [own] }), table({ name: 'gone', policies: [own] }), table({ name: 'n2', policies: [policy({ name: 'x', using: 'true' })] })]));
    expect(bad.failed).toBe(true);
  });
});

describe('audit --out / audit diff (CLI)', () => {
  const mocked = vi.mocked(fetchSnapshot);
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'an-audit-')); mocked.mockReset(); });
  afterEach(() => vi.restoreAllMocks());

  async function cli(...argv: string[]): Promise<{ code: number; json: any }> {
    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { stdout += String(c); return true; }) as any);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = await runCli([...argv, '--json']);
    vi.restoreAllMocks();
    return { code, json: JSON.parse(stdout) };
  }

  it('writes the snapshot even when a critical finding makes the audit fail', async () => {
    mocked.mockResolvedValue({ tables: [table({ name: 'invoices', rlsEnabled: false, grants: { anon: open, authenticated: open } })] });
    const out = join(dir, 'head.json');
    const r = await cli('audit', '--db-url', 'postgres://u:p@h/db', '--out', out);
    expect(r.json.error.code).toBe('AUDIT_CRITICAL_FINDINGS');
    expect(r.json.snapshot).toEqual({ path: out, formatVersion: 1 });
    expect(JSON.parse(readFileSync(out, 'utf8')).matrix[0].table).toBe('public.invoices');
  });

  it('reports AUDIT_OUT_WRITE_FAILED for an unwritable path', async () => {
    mocked.mockResolvedValue({ tables: [table({ name: 'notes', policies: [own] })] });
    const r = await cli('audit', '--db-url', 'postgres://h/db', '--out', join(dir, 'no', 'such', 'f.json'));
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe('AUDIT_OUT_WRITE_FAILED');
  });

  it('diff: exit 0 when unchanged, 1 with AUDIT_ACCESS_WIDENED and data, 0 with --allow-widening', async () => {
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    writeFileSync(a, serializeSnapshot(snap([table({ name: 'notes', policies: [own] })])));
    writeFileSync(b, serializeSnapshot(snap([table({ name: 'notes', policies: [policy({ name: 'p', roles: ['authenticated'], using: 'true', withCheck: 'true' })] })])));
    const same = await cli('audit', 'diff', a, a);
    expect(same.code).toBe(0);
    expect(same.json).toMatchObject({ ok: true, command: 'audit', failed: false });
    const wide = await cli('audit', 'diff', a, b);
    expect(wide.code).toBe(1);
    expect(wide.json).toMatchObject({ ok: false, error: { code: 'AUDIT_ACCESS_WIDENED' }, widened: true });
    expect(wide.json.scopeChanges.length).toBeGreaterThan(0);
    const allowed = await cli('audit', 'diff', a, b, '--allow-widening');
    expect(allowed.code).toBe(0);
    expect(allowed.json).toMatchObject({ ok: true, widened: true, failed: false });
  });

  it('diff: missing args and invalid files', async () => {
    expect((await cli('audit', 'diff')).json.error.code).toBe('MISSING_ARGUMENT');
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{"x":1}');
    expect((await cli('audit', 'diff', bad, bad)).json.error.code).toBe('AUDIT_SNAPSHOT_INVALID');
    expect((await cli('audit', 'diff', join(dir, 'nope.json'), bad)).json.error.code).toBe('AUDIT_SNAPSHOT_INVALID');
  });
});
