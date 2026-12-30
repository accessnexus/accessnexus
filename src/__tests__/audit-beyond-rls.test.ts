// What RLS findings cannot see: SECURITY DEFINER functions, writable role/plan columns, Storage
// policies, and saying what was not checked.
import { describe, expect, it } from 'vitest';
import { buildReport, renderText, toJson, type AuditFunction, type AuditTable } from '../cli/audit/index.js';
import { buildSnapshot, serializeSnapshot } from '../cli/audit/diff.js';
import { functionFindings, hardcodedKeyArguments, nullBypassArguments, stripSql } from '../cli/audit/functions.js';
import { columnFindings } from '../cli/audit/columns.js';
import { storageFindings } from '../cli/audit/storage.js';
import { FULL_GRANTS, policy, table, UID } from './audit-fixtures.js';

const KEY = 'k3y-0123456789abcdef0123456789';

function fn(name: string, body: string, over: Partial<AuditFunction> = {}): AuditFunction {
  return {
    schema: 'public', name, args: '', body, definition: body.slice(0, 300), usesAuthUid: /auth\.uid/.test(body),
    securityDefiner: true, strict: false, executableBy: { anon: true, authenticated: true }, returns: 'void', ...over,
  };
}
const ids = (fns: AuditFunction[]) => functionFindings(fns).map((f) => `${f.severity} ${f.id} ${f.table}`);

describe('SECURITY DEFINER functions', () => {
  it('a key check that null walks through is critical for anon, and gone once STRICT', () => {
    const body = `BEGIN IF admin_key != '${KEY}' THEN RAISE EXCEPTION 'no'; END IF; RETURN QUERY SELECT name, phone FROM clients; END`;
    const open = fn('list_customers', body, { args: 'admin_key text, lim integer' });
    expect(nullBypassArguments(open)).toEqual(['admin_key']);
    expect(ids([open])).toEqual([
      'critical FUNCTION_NULL_BYPASS public.list_customers(admin_key text, lim integer)',
      'medium FUNCTION_HARDCODED_KEY public.list_customers(admin_key text, lim integer)',
    ]);
    expect(ids([{ ...open, strict: true }])).toEqual(['medium FUNCTION_HARDCODED_KEY public.list_customers(admin_key text, lim integer)']);
  });

  it.each([
    ["IF p_key IS NULL OR p_key <> 'x' THEN RAISE EXCEPTION 'no'; END IF;"],
    ["IF p_key IS DISTINCT FROM 'x' THEN RAISE EXCEPTION 'no'; END IF;"],
    ["IF coalesce(p_key, '') <> 'x' THEN RAISE EXCEPTION 'no'; END IF;"],
    ["-- IF p_key <> 'x' THEN RAISE EXCEPTION"],
  ])('null-safe or commented checks are not a bypass: %s', (check) => {
    expect(nullBypassArguments(fn('f', `BEGIN ${check} DELETE FROM t; END`, { args: 'p_key text' }))).toEqual([]);
  });

  it('input validation is not a credential check', () => {
    const f = fn('f', "BEGIN IF p_type <> 'avatar' THEN RAISE EXCEPTION 'bad type'; END IF; END", { args: 'p_type text' });
    expect(nullBypassArguments(f)).toEqual([]);
    expect(hardcodedKeyArguments(f)).toEqual([]);
  });

  it('flags writes and reads that never look at the caller', () => {
    expect(ids([
      fn('move_order', "BEGIN UPDATE orders SET state = 'moved' WHERE id = p_id; END", { args: 'p_id uuid' }),
      fn('contacts', 'SELECT c.name, c.phone FROM clients c', { args: 'p_id uuid' }),
      fn('services', 'SELECT name, price FROM services', { args: 'p_id uuid' }),
      fn('is_open', 'SELECT EXISTS (SELECT 1 FROM shops WHERE id = p_id)', { args: 'p_id uuid', returns: 'boolean' }),
      fn('nightly_job', "UPDATE profiles SET status = 'expired'"),
      fn('dynamic', "BEGIN EXECUTE 'DROP TABLE x'; END", { args: 'p text' }),
    ])).toEqual([
      'high ANON_FUNCTION_WRITE public.move_order(p_id uuid)',
      'high ANON_FUNCTION_READ public.contacts(p_id uuid)',
      'medium ANON_FUNCTION_READ public.services(p_id uuid)',
      'low ANON_FUNCTION_READ public.is_open(p_id uuid)',
      'medium ANON_FUNCTION_WRITE public.nightly_job()',
      'high ANON_FUNCTION_WRITE public.dynamic(p text)',
    ]);
  });

  it('stays quiet when the caller is checked (directly or through a helper), or it is not reachable or not definer', () => {
    const write = 'DELETE FROM t WHERE id = p_id';
    expect(ids([
      fn('direct', `${write} AND owner = auth.uid()`, { args: 'p_id uuid' }),
      fn('is_admin', 'SELECT EXISTS (SELECT 1 FROM admins WHERE id = auth.uid())', { returns: 'boolean' }),
      fn('through_helper', `BEGIN IF NOT is_admin() THEN RAISE EXCEPTION 'no'; END IF; ${write}; END`, { args: 'p_id uuid' }),
      fn('server_only', write, { executableBy: { anon: false, authenticated: false } }),
      fn('invoker', write, { securityDefiner: false }),
      fn('pure', 'SELECT 1'),
    ])).toEqual([]);
  });

  it('a commented or quoted auth.uid() is not a check, nor is an overload that skips it', () => {
    expect(ids([fn('f', "BEGIN -- TODO auth.uid()\n DELETE FROM t; RAISE NOTICE 'x'; END", { args: 'p uuid' })])).toHaveLength(1);
    expect(ids([
      fn('guard', 'SELECT auth.uid() = p', { args: 'p uuid', returns: 'boolean' }),
      fn('guard', 'SELECT true', { args: 'p text', returns: 'boolean' }),
      fn('f', 'BEGIN PERFORM guard(p); DELETE FROM t; END', { args: 'p text' }),
    ])).toEqual(['high ANON_FUNCTION_WRITE public.f(p text)']);
  });

  it('stripSql handles nested comments, escapes and dashes inside strings', () => {
    expect(stripSql("a /* x /* y */ z */ b -- c\n'--keep' 'it''s'")).toBe("a   b \n'--keep' 'it''s'");
    expect(stripSql("E'a\\'b' c", true)).toBe("E'' c");
  });
});

describe('columns RLS cannot protect', () => {
  const profile = (over: Partial<AuditTable> = {}): AuditTable => table({
    name: 'profiles',
    policies: [policy({ name: 'own', cmd: 'UPDATE', using: `(user_id = ${UID})` })],
    columns: ['name', 'role', 'is_beta', 'subscription_status'].map((name) => ({ name, writable: { insert: true, update: true } })),
    triggers: [],
    ...over,
  });

  it('own-row updates of role, plan and beta flags are high', () => {
    const [f] = columnFindings(profile());
    expect(f).toMatchObject({ id: 'SENSITIVE_COLUMN_WRITABLE', severity: 'high', table: 'public.profiles', columns: ['role', 'is_beta', 'subscription_status'] });
    expect(f.message).not.toContain('insert'); // no INSERT policy
  });

  it.each([
    ['refused by a trigger', "BEGIN IF NEW.role IS DISTINCT FROM OLD.role THEN RAISE EXCEPTION 'no'; END IF; RETURN NEW; END"],
    ['reset by a trigger', 'BEGIN NEW.role := OLD.role; RETURN NEW; END'],
    ['locked by default', "BEGIN SELECT 1 FROM jsonb_each(to_jsonb(NEW) - ARRAY['name']::text[]); RAISE EXCEPTION 'no'; END"],
  ])('%s: not reported', (_, body) => {
    const t = profile({ columns: [{ name: 'role', writable: { insert: false, update: true } }], triggers: [{ events: ['update'], body }] });
    expect(columnFindings(t)).toEqual([]);
  });

  it('a mention, a WITH CHECK or a tenant rule asks for a review instead of passing', () => {
    const role = [{ name: 'role', writable: { insert: false, update: true } }];
    expect(columnFindings(profile({ columns: role, triggers: [{ events: ['update'], body: 'BEGIN PERFORM log(NEW.role); RETURN NEW; END' }] }))[0]).toMatchObject({ severity: 'review' });
    expect(columnFindings(profile({ columns: role, policies: [policy({ name: 'o', cmd: 'UPDATE', using: `(user_id = ${UID})`, withCheck: `((user_id = ${UID}) AND ((role)::text = 'member'::text))` })] }))[0]).toMatchObject({ severity: 'review' });
  });

  it('no column privilege, no write policy or no column catalog: nothing', () => {
    expect(columnFindings(profile({ columns: [{ name: 'role', writable: { insert: false, update: false } }] }))).toEqual([]);
    expect(columnFindings(profile({ policies: [] }))).toEqual([]);
    expect(columnFindings(profile({ columns: undefined }))).toEqual([]);
  });
});

describe('Storage policies', () => {
  const objects = (policies: AuditTable['policies']): AuditTable =>
    table({ schema: 'storage', name: 'objects', grants: { anon: { ...FULL_GRANTS }, authenticated: { ...FULL_GRANTS } }, policies });
  const bucket = "(bucket_id = 'avatars'::text)";
  const ownFolder = `(${bucket} AND (( SELECT (auth.uid())::text AS uid) = (storage.foldername(name))[1]))`;
  const run = (policies: AuditTable['policies']) => storageFindings(objects(policies), { reviewUnclassified: true }).map((f) => `${f.severity} ${f.id} ${f.table}`);

  it('any signed-in user replacing or deleting files is high, even beside an own-folder policy', () => {
    expect(run([
      policy({ name: 'own', cmd: 'DELETE', using: ownFolder }),
      policy({ name: 'broad delete', cmd: 'DELETE', roles: ['authenticated'], using: bucket }),
      policy({ name: 'broad upload', cmd: 'INSERT', roles: ['authenticated'], withCheck: bucket }),
    ])).toEqual(['high STORAGE_AUTHENTICATED_WRITE storage.objects (bucket avatars)']);
  });

  it('anonymous writes are critical and not repeated for signed-in users', () => {
    expect(run([policy({ name: 'open', cmd: 'ALL', using: bucket })])).toEqual([
      'critical STORAGE_ANON_WRITE storage.objects (bucket avatars)',
      'medium STORAGE_ANON_READ storage.objects (bucket avatars)',
    ]);
  });

  it('own-folder and owner rules are quiet; an unknown rule asks for a review', () => {
    expect(run([
      policy({ name: 'folder', cmd: 'ALL', using: ownFolder }),
      policy({ name: 'owner', cmd: 'ALL', roles: ['authenticated'], using: `(${bucket} AND (owner = auth.uid()))` }),
    ])).toEqual([]);
    expect(run([policy({ name: 'fn', cmd: 'SELECT', using: `(${bucket} AND can_see(name))` })])).toEqual(['review UNCLASSIFIED_POLICY storage.objects']);
  });

  it('a restrictive policy that limits files to their owner silences the broad one', () => {
    expect(run([
      policy({ name: 'broad', cmd: 'DELETE', roles: ['authenticated'], using: bucket }),
      policy({ name: 'limit', cmd: 'DELETE', roles: ['authenticated'], permissive: false, using: '(owner = auth.uid())' }),
    ])).toEqual([]);
  });
});

describe('report', () => {
  const leaky = fn('leak', `BEGIN IF admin_key <> '${KEY}' THEN RAISE EXCEPTION 'no'; END IF; RETURN QUERY SELECT * FROM clients; END`, { args: 'admin_key text' });

  it('Storage is checked by default without adding its table to the matrix', () => {
    const r = buildReport({
      tables: [table({ schema: 'storage', name: 'objects', policies: [policy({ name: 'b', cmd: 'DELETE', roles: ['authenticated'], using: "(bucket_id = 'x'::text)" })] })],
      functions: [],
    });
    expect(r.matrix).toEqual([]);
    expect(r.findings.map((f) => f.id)).toEqual(['STORAGE_AUTHENTICATED_WRITE']);
  });

  it('never prints a function body or its key: text, JSON, snapshot', () => {
    const r = buildReport({ tables: [table({ name: 't' })], functions: [leaky] });
    expect(r.summary.bySeverity.critical).toBe(1);
    for (const out of [renderText(r), JSON.stringify(toJson(r)), serializeSnapshot(buildSnapshot(r))]) {
      expect(out).toContain('FUNCTION_NULL_BYPASS');
      expect(out).not.toContain(KEY);
      expect(out).not.toContain('RETURN QUERY');
    }
  });

  it('groups functions with the same warning in text, one per line; JSON keeps each', () => {
    const functions = ['a', 'b', 'c', 'd'].map((n) => fn(n, 'DELETE FROM t WHERE id = p', { args: 'p uuid' }));
    const r = buildReport({ tables: [table({ name: 't' })], functions });
    expect(r.findings.filter((f) => f.id === 'ANON_FUNCTION_WRITE')).toHaveLength(4);
    const text = renderText(r);
    expect(text).toContain('[high] ANON_FUNCTION_WRITE (4 functions)');
    expect(text).toContain('\n        public.a(p uuid)\n        public.b(p uuid)\n');
  });

  it('always says what was not checked', () => {
    const full = buildReport({ tables: [table({ name: 't', columns: [], triggers: [] })], functions: [] });
    expect(full.coverage.checked).toHaveLength(3);
    expect(full.coverage.notChecked.join()).toContain('Storage policies'); // no storage schema here
    expect(renderText(full)).toContain('Not checked by this audit:');
    const blackbox = buildReport({ tables: [] });
    expect(blackbox.coverage.checked).toEqual([]);
    expect(blackbox.coverage.notChecked[0]).toBe('table grants, RLS and policies');
  });
});
