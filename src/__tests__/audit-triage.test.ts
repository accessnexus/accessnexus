import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyExpression } from '../cli/audit/classify.js';
import { buildSnapshot, diffSnapshots } from '../cli/audit/diff.js';
import { calledFunctions, compactExpression, findHoles, SEVERITY_ORDER } from '../cli/audit/findings.js';
import { buildMatrixRow, commandScope, scopeWidth } from '../cli/audit/matrix.js';
import { buildReport, renderText, toJson } from '../cli/audit/render.js';
import { buildPayload, recordAudit } from '../cli/telemetry.js';
import { FULL_GRANTS, NO_GRANTS, UID, policy, table } from './audit-fixtures.js';

const kind = (s: string) => classifyExpression(s).kind;
const anonRead = { anon: { ...NO_GRANTS, select: true }, authenticated: { ...FULL_GRANTS } };

describe('column-predicate classification', () => {
  it.each([
    'is_active',
    '(is_active = true)',
    "(status = 'published'::text)",
    "((status)::text = 'published'::text)",
    '(deleted_at IS NULL)',
    '(archived IS NOT NULL)',
    '(is_active IS TRUE)',
    '(level >= 3)',
    "((status = 'published'::text) AND (deleted_at IS NULL))",
    "(is_active OR (status = 'public'::text))",
    "((status)::text = ANY ((ARRAY['confirmed'::character varying, 'pending'::character varying])::text[]))",
    "(status IN ('a', 'b'))",
    "((status)::text = ANY (ARRAY['a'::text]))",
  ])('%s is filtered', (e) => expect(kind(e)).toBe('filtered'));

  it.each([
    'custom_fn(id)',
    'is_active AND custom_fn(id)',
    "(status <> 'draft'::text)",
    '(NOT is_archived)',
    'a = b',
    'current_user = owner_name',
    "(lower(status) = 'published')",
    'current_user',
    "(status = ANY (ARRAY['a'::text, lower(x)]))",
    "(status = ANY (other_col))",
    "(status IN (SELECT s FROM t))",
  ])('%s stays unclassified', (e) => expect(kind(e)).toBe('unclassified'));

  it('combines with other kinds conservatively', () => {
    expect(kind('(is_active AND (auth.uid() IS NOT NULL))')).toBe('authenticated');
    expect(kind(`(is_active AND (user_id = ${UID}))`)).toBe('owner');
    expect(kind('(is_active OR (auth.uid() IS NOT NULL))')).toBe('authenticated_or_filtered');
    expect(kind(`(is_active OR (user_id = ${UID}))`)).toBe('filtered');
    expect(kind("(is_active OR (auth.role() = 'service_role'::text))")).toBe('unclassified');
    expect(kind('(is_active OR true)')).toBe('public');
  });
});

describe('filtered scope in the matrix', () => {
  const t = table({
    name: 'posts',
    grants: anonRead,
    policies: [policy({ name: 'pub', cmd: 'SELECT', using: "(status = 'published'::text)" })],
  });
  it('is read: filtered for anon and authenticated, never none', () => {
    const r = buildMatrixRow(t);
    expect(r.anon.read).toBe('filtered');
    expect(r.authenticated.read).toBe('filtered');
    expect(r.notes).toContain('readable without login (column filter)');
  });
  it('widening order is none < own < tenant < filtered < all', () => {
    const order = ['none', 'own', 'tenant', 'filtered', 'all'] as const;
    for (let i = 1; i < order.length; i++) expect(scopeWidth(order[i]!)).toBeGreaterThan(scopeWidth(order[i - 1]!));
  });
  it('signed-in OR filter: anon filtered, authenticated all', () => {
    const x = table({ name: 'x', grants: anonRead, policies: [policy({ name: 'p', cmd: 'SELECT', using: '(is_active OR (auth.uid() IS NOT NULL))' })] });
    expect(commandScope(x, 'anon', 'select')).toBe('filtered');
    expect(commandScope(x, 'authenticated', 'select')).toBe('all');
  });
  it('ANON_READ_FILTERED is a medium finding; a filter on a signed-in-only grant is not', () => {
    const f = findHoles({ tables: [t] });
    expect(f.map((x) => [x.id, x.severity])).toEqual([['ANON_READ_FILTERED', 'medium']]);
    expect(f[0]!.message).toContain('readable without login'.replace('readable', 'Readable'));
    const auth = table({ name: 'y', policies: [policy({ name: 'p', cmd: 'SELECT', roles: ['authenticated'], using: 'is_active' })] });
    expect(findHoles({ tables: [auth] })).toEqual([]);
  });
  it('anon writes limited by a filter are findings, not silence', () => {
    const w = table({
      name: 'w',
      grants: { anon: { ...NO_GRANTS, insert: true }, authenticated: { ...FULL_GRANTS } },
      policies: [policy({ name: 'p', cmd: 'INSERT', withCheck: "(kind = 'note'::text)" })],
    });
    expect(findHoles({ tables: [w] }).map((x) => x.id)).toEqual(['ANON_WRITE_FILTERED', 'AUTHENTICATED_WRITE_FILTERED']);
  });
});

describe('diff with the filtered scope', () => {
  const snap = (using: string) =>
    buildSnapshot(buildReport({ tables: [table({ name: 'posts', grants: anonRead, policies: [policy({ name: 'p', cmd: 'SELECT', roles: ['authenticated'], using })] })] }));
  const own = `(user_id = ${UID})`;

  it('own -> filtered and filtered -> all are widened; filtered -> own is narrowed', () => {
    const widen1 = diffSnapshots(snap(own), snap('is_active'));
    expect(widen1.scopeChanges).toContainEqual(expect.objectContaining({ role: 'authenticated', operation: 'read', from: 'own', to: 'filtered', change: 'widened' }));
    expect(widen1.failed).toBe(true);
    const widen2 = diffSnapshots(snap('is_active'), snap('true'));
    expect(widen2.scopeChanges).toContainEqual(expect.objectContaining({ from: 'filtered', to: 'all', change: 'widened' }));
    const narrow = diffSnapshots(snap('is_active'), snap(own));
    expect(narrow.scopeChanges[0]).toMatchObject({ from: 'filtered', to: 'own', change: 'narrowed' });
    expect(narrow.failed).toBe(false);
  });
  it('a new table readable by anon through a filter counts as exposed', () => {
    const base = buildSnapshot(buildReport({ tables: [] }));
    const head = buildSnapshot(buildReport({ tables: [table({ name: 'p', grants: anonRead, policies: [policy({ name: 'p', cmd: 'SELECT', using: 'is_active' })] })] }));
    expect(diffSnapshots(base, head).tablesAdded).toEqual([{ table: 'public.p', exposed: true }]);
  });
});

describe('FORCE_RLS_MISSING is info', () => {
  const own = policy({ name: 'o', roles: ['authenticated'], using: `(user_id = ${UID})`, withCheck: `(user_id = ${UID})` });
  it('has info severity and stays per table in the JSON', () => {
    const tables = ['a', 'b', 'c', 'd', 'e'].map((name) => table({ name, rlsForced: false, policies: [own] }));
    const j = JSON.parse(JSON.stringify(toJson(buildReport({ tables }))));
    const f = j.findings.filter((x: any) => x.id === 'FORCE_RLS_MISSING');
    expect(f).toHaveLength(5);
    expect(f.every((x: any) => x.severity === 'info')).toBe(true);
    expect(f.map((x: any) => x.table)).toEqual(['public.a', 'public.b', 'public.c', 'public.d', 'public.e']);
    expect(j.summary.bySeverity.info).toBe(5);
    expect(j.matrix[0].notes).toContain('FORCE RLS off');
  });
  it('keeps fix short and carries the caution in note (JSON and text)', () => {
    const t = table({ name: 'a', rlsForced: false, policies: [own] });
    const rep = buildReport({ tables: [t] });
    const f = JSON.parse(JSON.stringify(toJson(rep))).findings.find((x: any) => x.id === 'FORCE_RLS_MISSING');
    expect(f.message).toContain('not an API exposure');
    expect(f.remediation).not.toContain('SECURITY DEFINER');
    expect(f.note).toContain('SECURITY DEFINER');
    expect(f.note).toContain('staging');
    expect(renderText(rep)).toContain('note: FORCE ROW LEVEL SECURITY');
  });
  it('GRANTS_WITHOUT_POLICIES note mentions the service role', () => {
    const rep = buildReport({ tables: [table({ name: 'b' })] });
    const f = JSON.parse(JSON.stringify(toJson(rep))).findings.find((x: any) => x.id === 'GRANTS_WITHOUT_POLICIES');
    expect(f.note).toContain('service role');
  });
});

describe('severity order', () => {
  it('is critical, high, medium, review, low, info', () => {
    expect([...SEVERITY_ORDER]).toEqual(['critical', 'high', 'medium', 'review', 'low', 'info']);
  });
  it('sorts findings that way', () => {
    const tables = [
      table({ name: 'a', rlsForced: false, policies: [policy({ name: 'o', roles: ['authenticated'], using: `(user_id = ${UID})` })] }), // info
      table({ name: 'b' }), // GRANTS_WITHOUT_POLICIES low
      table({ name: 'c', policies: [policy({ name: 'w', cmd: 'SELECT', using: 'custom_fn(id)' })] }), // review
      table({ name: 'd', rlsEnabled: false, grants: { anon: { ...NO_GRANTS }, authenticated: { ...NO_GRANTS } } }), // medium
      table({ name: 'e', grants: anonRead, policies: [policy({ name: 'p', cmd: 'SELECT', using: 'true' })] }), // high
      table({ name: 'f', rlsEnabled: false }), // critical
    ];
    expect(findHoles({ tables }).map((f) => f.severity)).toEqual(['critical', 'high', 'high', 'medium', 'review', 'low', 'info']); // f is also AUTHENTICATED_WRITE_ALL
  });
});

describe('UNCLASSIFIED_POLICY carries the expression', () => {
  it('collapses whitespace, lists roles, puts it in the message', () => {
    const t = table({ name: 'c', policies: [policy({ name: 'weird', cmd: 'SELECT', roles: ['anon', 'authenticated'], using: 'custom_fn(\n   id,\n  1)' })] });
    const f = findHoles({ tables: [t] }).find((x) => x.id === 'UNCLASSIFIED_POLICY')!;
    expect(f.expression).toBe('custom_fn( id, 1)');
    expect(f.roles).toEqual(['anon', 'authenticated']);
    expect(f.message).toContain('custom_fn( id, 1)');
    expect(f.message).toContain('roles: anon, authenticated');
  });
  it('an empty role list means public', () => {
    const t = table({ name: 'c', policies: [policy({ name: 'w', cmd: 'SELECT', roles: [], using: 'custom_fn(id)' })] });
    expect(findHoles({ tables: [t] })[0]!.roles).toEqual(['public']);
  });
  it('truncates long expressions to ~300 chars with an ellipsis', () => {
    const long = `custom_fn(${'x'.repeat(500)})`;
    const e = compactExpression(long);
    expect(e.length).toBe(300);
    expect(e.endsWith('…')).toBe(true);
    expect(compactExpression('short')).toBe('short');
    const t = table({ name: 'c', policies: [policy({ name: 'w', cmd: 'SELECT', using: long })] });
    expect(findHoles({ tables: [t] })[0]!.expression!.length).toBe(300);
  });
  it('is not part of the snapshot or the telemetry payload', async () => {
    const t = table({ name: 'c', policies: [policy({ name: 'w', cmd: 'SELECT', using: 'secret_fn(id)' })] });
    const report = buildReport({ tables: [t] });
    expect(JSON.stringify(buildSnapshot(report))).not.toContain('secret_fn');
    const payload = buildPayload({ installId: 'i', version: '1', command: 'audit', mode: 'B', findings: { UNCLASSIFIED_POLICY: 1, 'secret_fn(id)': 1 }, initAfterAudit: false });
    expect(JSON.stringify(payload)).not.toContain('secret_fn');
    const dir = mkdtempSync(join(tmpdir(), 'an-triage-'));
    try {
      const sent: string[] = [];
      const env = { ACCESSNEXUS_CONFIG_DIR: dir, ACCESSNEXUS_TELEMETRY: '1', ACCESSNEXUS_TELEMETRY_URL: 'https://t.example/e' };
      await recordAudit('B', report.findings, { env, fetch: (async (_u: string, init: { body: string }) => { sent.push(init.body); }) as never });
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain('secret_fn');
      expect(JSON.parse(sent[0]!).findings).toEqual({ UNCLASSIFIED_POLICY: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('text grouping', () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `t${String(i + 1).padStart(2, '0')}`);
  const own = policy({ name: 'o', roles: ['authenticated'], using: `(user_id = ${UID})`, withCheck: `(user_id = ${UID})` });
  const forceOff = (n: number) => names(n).map((name) => table({ name, rlsForced: false, policies: [own] }));

  it('groups an info finding on >= 4 tables into one entry with the table names', () => {
    const out = renderText(buildReport({ tables: forceOff(24) }));
    expect(out).toContain('Findings (24): 24 info');
    expect(out).toContain('[info] FORCE_RLS_MISSING (24 tables)');
    expect(out.match(/\[info\]/g)).toHaveLength(1);
    expect(out.match(/fix:/g)).toHaveLength(1);
    expect(out).toContain('public.t01, public.t02');
    expect(out).toContain('public.t24');
    const findingsPart = out.slice(out.indexOf('Findings ('));
    for (const l of findingsPart.split('\n').filter((x) => x.startsWith('        public.'))) expect(l.length).toBeLessThanOrEqual(110);
    expect(out).toContain('FORCE RLS is off on 24 tables');
    // the per-row note is gone from the matrix
    expect(out.split('\n').filter((l) => l.includes('public.t01') && l.includes('FORCE RLS off'))).toEqual([]);
  });
  it('keeps per-table entries below the threshold', () => {
    const out = renderText(buildReport({ tables: forceOff(3) }));
    expect(out.match(/\[info\] public\.t0\d {2}FORCE_RLS_MISSING/g)).toHaveLength(3);
    expect(out).not.toContain('tables)');
    expect(out).toContain('FORCE RLS is off on 3 tables');
  });
  it('never groups review, high or critical findings away', () => {
    const tables = [
      ...names(5).map((name) => table({ name: `r${name}`, policies: [policy({ name: 'w', cmd: 'SELECT', using: 'custom_fn(id)' })] })),
      ...names(5).map((name) => table({ name: `h${name}`, grants: anonRead, policies: [policy({ name: 'p', cmd: 'SELECT', using: 'true' })] })),
      ...names(5).map((name) => table({ name: `c${name}`, rlsEnabled: false })),
    ];
    const out = renderText(buildReport({ tables }));
    expect(out.match(/\[review\] /g)).toHaveLength(5);
    expect(out.match(/\[high\] .*ANON_READ_ALL/g)).toHaveLength(5);
    expect(out.match(/\[critical\] .*RLS_DISABLED/g)).toHaveLength(5);
    expect(out).not.toContain('tables)');
  });
  it('mirrors the real-world case: 24 tables, 3 high, 13 review, summary and ordering', () => {
    const tables = [
      ...names(8).map((name) => table({ name: `x_${name}`, rlsForced: false, policies: [own] })),
      ...names(3).map((name) => table({ name: `pub_${name}`, rlsForced: false, grants: anonRead, policies: [policy({ name: 'read', cmd: 'SELECT', using: 'true' })] })),
      ...names(13).map((name) => table({ name: `cu_${name}`, rlsForced: false, policies: [policy({ name: 'p', cmd: 'SELECT', using: `has_thing(id, ${UID})` })] })),
    ];
    const out = renderText(buildReport({ tables }));
    expect(out).toContain('Findings (40): 3 high, 13 review, 24 info');
    const pos = (s: string) => out.indexOf(s);
    expect(pos('[high]')).toBeLessThan(pos('[review]'));
    expect(pos('[review]')).toBeLessThan(pos('[info] FORCE_RLS_MISSING (24 tables)'));
  });
});

// Fixtures from real policies, with the domain renamed (orders / customer profiles / accounts).
describe('real-world policy shapes', () => {
  const PROFILE_SUB = (uid: string) =>
    `((customer_id IN ( SELECT cp.id FROM (customer_profiles cp JOIN accounts a ON ((a.id = cp.account_id))) WHERE (a.auth_id = ${uid}))) AND ((status)::text = ANY ((ARRAY['confirmed'::character varying, 'pending'::character varying])::text[])))`;
  const CHECK = "((status)::text = 'cancelled'::text)";
  const grants = { anon: { ...FULL_GRANTS }, authenticated: { ...FULL_GRANTS } };
  const orders = (uid: string) =>
    table({ name: 'orders', grants, policies: [policy({ name: 'customer_cancels', cmd: 'UPDATE', roles: ['public'], using: PROFILE_SUB(uid), withCheck: CHECK })] });

  it.each([['bare auth.uid()', 'auth.uid()'], ['wrapped auth.uid()', '( SELECT auth.uid() AS uid)']])('update through a profile subquery is own for authenticated, none for anon (%s)', (_n, uid) => {
    const r = buildMatrixRow(orders(uid));
    expect(r.authenticated.write).toBe('own');
    expect(r.anon.write).toBe('none');
    expect(findHoles({ tables: [orders(uid)] })).toEqual([]);
  });
  it('the subquery alone is own, not tenant', () => {
    expect(kind(PROFILE_SUB('auth.uid()'))).toBe('owner');
    expect(kind('(customer_id IN ( SELECT cp.id FROM customer_profiles cp WHERE (cp.auth_id = auth.uid())))')).toBe('owner');
  });
  it('membership subqueries stay tenant', () => {
    expect(kind('(org_id IN ( SELECT m.org_id FROM org_members m WHERE (m.user_id = auth.uid())))')).toBe('tenant');
    expect(kind('(team_id IN ( SELECT t.id FROM teams t JOIN team_members m ON m.team_id = t.id WHERE (m.user_id = auth.uid())))')).toBe('tenant');
  });
  it('any column equal to auth.uid() is own, either order', () => {
    for (const c of ['auth_id', 'owner_id', 'created_by', 'o.user_id']) {
      expect(kind(`(${c} = auth.uid())`)).toBe('owner');
      expect(kind(`(auth.uid() = ${c})`)).toBe('owner');
    }
  });
  it('fails closed: own OR unknown function, negation', () => {
    expect(kind('((auth_id = auth.uid()) OR can_see(id))')).toBe('unclassified');
    expect(kind('(NOT (auth_id = auth.uid()))')).toBe('unclassified');
    expect(kind('(auth_id <> auth.uid())')).toBe('unclassified');
  });
  it('a literal-only WITH CHECK never widens or raises a finding', () => {
    const t = table({ name: 'o', grants, policies: [policy({ name: 'p', cmd: 'UPDATE', roles: ['authenticated'], using: `(user_id = ${UID})`, withCheck: "(status = 'cancelled'::text)" })] });
    expect(buildMatrixRow(t).authenticated.write).toBe('own');
    expect(findHoles({ tables: [t] })).toEqual([]);
    // and the narrowest of USING / WITH CHECK wins for updates
    const wide = table({ name: 'o', grants, policies: [policy({ name: 'p', cmd: 'UPDATE', roles: ['authenticated'], using: 'true', withCheck: "(status = 'cancelled'::text)" })] });
    expect(buildMatrixRow(wide).authenticated.write).toBe('filtered');
  });
  it('unknown custom function: unclassified, names the function, no body inspection', () => {
    const t = table({
      name: 'customer_profiles',
      grants: { anon: { ...NO_GRANTS, select: true }, authenticated: { ...FULL_GRANTS } },
      policies: [policy({ name: 'staff_view', cmd: 'SELECT', roles: ['public'], using: 'staff_can_view_customer_profile(id)' })],
    });
    const row = buildMatrixRow(t);
    expect(row.anon.read).toBe('unclassified');
    const f = findHoles({ tables: [t] }).find((x) => x.id === 'UNCLASSIFIED_POLICY')!;
    expect(f.functions).toEqual(['staff_can_view_customer_profile']);
    expect(f.message).toContain('staff_can_view_customer_profile(id)');
    expect(f.message).toContain('Calls custom function staff_can_view_customer_profile(): review its body.');
  });
  it('calledFunctions skips auth.*, built-ins and syntax', () => {
    expect(calledFunctions("(lower(email) = lower((auth.jwt() ->> 'email')) AND public.my_fn(a, b) AND x IN (SELECT 1) AND other(1))")).toEqual(['public.my_fn', 'other']);
  });
});

describe('scalar-subquery ownership in the matrix', () => {
  const sub = '( SELECT customers.id FROM customers WHERE (customers.auth_id = auth.uid()))';
  const t = table({
    name: 'orders',
    grants: { anon: { ...FULL_GRANTS }, authenticated: { ...FULL_GRANTS } },
    policies: [
      policy({ name: 'read', cmd: 'SELECT', using: `((customer_id IS NOT NULL) AND (customer_id = ${sub}))` }),
      policy({ name: 'upd', cmd: 'UPDATE', using: `(customer_id = ${sub})`, withCheck: `(customer_id = ${sub})` }),
      policy({ name: 'ins', cmd: 'INSERT', withCheck: `((customer_id IS NOT NULL) AND (customer_id = ${sub}))` }),
    ],
  });
  it('authenticated is own, anon none, no UNCLASSIFIED_POLICY', () => {
    const row = buildMatrixRow(t);
    expect(row.authenticated).toEqual({ read: 'own', write: 'own' });
    expect(row.anon).toEqual({ read: 'none', write: 'none' });
    expect(findHoles({ tables: [t] }).filter((f) => f.id === 'UNCLASSIFIED_POLICY')).toEqual([]);
  });
});

describe('function context on UNCLASSIFIED_POLICY', () => {
  const t = table({ name: 'orders', policies: [policy({ name: 'by_fn', cmd: 'SELECT', using: '(app_can_read(id) AND missing_fn(id))' })] });
  const functions = [
    { schema: 'public', name: 'app_can_read', args: 'p_id uuid', securityDefiner: true, usesAuthUid: true, definition: `BEGIN RETURN ${'x'.repeat(10)}; END`, body: '' },
  ];
  it('attaches functionInfo, keeps the policy unclassified, never marks it safe', () => {
    const rep = buildReport({ tables: [t], functions });
    expect(rep.matrix[0]!.authenticated.read).toBe('unclassified');
    const f = rep.findings.find((x) => x.id === 'UNCLASSIFIED_POLICY')!;
    expect(f.severity).toBe('review');
    expect(f.functionInfo).toEqual([
      { name: 'app_can_read', found: true, securityDefiner: true, usesAuthUid: true, definition: functions[0]!.definition },
      { name: 'missing_fn', found: false, securityDefiner: null, usesAuthUid: null, definition: null },
    ]);
    const text = renderText(rep);
    expect(text).toContain('catalog: app_can_read(): SECURITY DEFINER, uses auth.uid(); missing_fn(): not found in the catalog (extension/built-in?).');
    expect(text).toContain('reviewing the body is manual');
  });
  it('omits functionInfo when the catalog was not queried', () => {
    const f = findHoles({ tables: [t] }).find((x) => x.id === 'UNCLASSIFIED_POLICY')!;
    expect(f.functionInfo).toBeUndefined();
    expect(renderText(buildReport({ tables: [t] }))).not.toContain('catalog:');
  });
  it('truncates bodies to ~300 characters', () => {
    const long = [{ ...functions[0]!, definition: 'y'.repeat(900) }];
    const f = findHoles({ tables: [t], functions: long }).find((x) => x.id === 'UNCLASSIFIED_POLICY')!;
    expect(f.functionInfo![0]!.definition!.length).toBe(300);
  });
  it('bodies stay out of snapshots and telemetry payloads', () => {
    const body = [{ ...functions[0]!, definition: 'SECRET_BODY_MARKER' }];
    const rep = buildReport({ tables: [t], functions: body });
    expect(JSON.stringify(toJson(rep))).toContain('SECRET_BODY_MARKER'); // local --json output
    expect(JSON.stringify(buildSnapshot(rep))).not.toContain('SECRET_BODY_MARKER');
    const payload = buildPayload({ installId: 'i', version: '1', command: 'audit', mode: 'B', findings: { UNCLASSIFIED_POLICY: 1 }, initAfterAudit: false });
    expect(JSON.stringify(payload)).not.toContain('SECRET_BODY_MARKER');
  });
});
