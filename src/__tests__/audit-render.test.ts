import { describe, expect, it } from 'vitest';
import { buildReport, renderText, toJson } from '../cli/audit/render.js';
import { FULL_GRANTS, NO_GRANTS, policy, table } from './audit-fixtures.js';

const snapshot = {
  tables: [
    table({
      name: 'invoices',
      grants: { anon: { ...NO_GRANTS, select: true }, authenticated: { ...FULL_GRANTS } },
      policies: [policy({ name: 'pub', cmd: 'SELECT', using: 'true' })],
    }),
    table({ name: 'audit_logs', rlsEnabled: false }),
  ],
};

describe('audit render', () => {
  it('summarises by severity', () => {
    const r = buildReport(snapshot);
    expect(r.summary.tables).toBe(2);
    expect(r.summary.bySeverity.critical).toBe(1);
    expect(r.summary.findings).toBe(r.findings.length);
    expect(r.precision).toBe('heuristic');
  });

  it('toJson is serialisable and carries the agent remediation steps in order', () => {
    const j = JSON.parse(JSON.stringify(toJson(buildReport(snapshot))));
    expect(j.remediation.steps.map((s: { command: string }) => s.command)).toEqual([
      'accessnexus init --db-url',
      'edit accessnexus.schema.ts',
      'accessnexus generate',
      'accessnexus push',
    ]);
    expect(j.matrix).toHaveLength(2);
    expect(j.findings[0].id).toBe('RLS_DISABLED');
  });

  it('renders a text matrix and findings', () => {
    const out = renderText(buildReport(snapshot));
    expect(out).toContain('public.invoices');
    expect(out).toContain('read: all');
    expect(out).toContain('RLS off');
    expect(out).toContain('[critical]');
    expect(out).toContain('never a pass');
  });

  it('renders a clean report', () => {
    const out = renderText(buildReport({ tables: [] }));
    expect(out).toContain('No findings.');
  });
});

describe('system schema exclusion', () => {
  const snap = {
    tables: [
      table({ name: 'tasks' }),
      table({ schema: 'auth', name: 'users', rlsEnabled: false }),
      table({ schema: 'storage', name: 'objects', rlsEnabled: false }),
      table({ schema: 'billing', name: 'plans' }),
    ],
  };
  it('excludes Supabase-managed schemas by default and reports them', () => {
    const r = buildReport(snap);
    expect(r.matrix.map((m) => m.table)).toEqual(['billing.plans', 'public.tasks']);
    // Storage policies are the app's own rules: storage.objects is the one system table still checked.
    expect(r.findings.filter((f) => /^(auth|storage)\./.test(f.table)).map((f) => `${f.id} ${f.table}`)).toEqual(['RLS_DISABLED storage.objects']);
    expect(r.schemas).toEqual({ includeSystemSchemas: false, excluded: ['auth', 'storage'] });
    expect(renderText(r)).toContain('Excluded system schemas: auth, storage');
  });
  it('includes them with includeSystemSchemas', () => {
    const r = buildReport(snap, { includeSystemSchemas: true });
    expect(r.matrix).toHaveLength(4);
    expect(r.schemas).toEqual({ includeSystemSchemas: true, excluded: [] });
  });
});
