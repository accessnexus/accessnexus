import { describe, expect, it } from 'vitest';
import { COLUMNS_SQL, fetchSnapshot, FUNCTIONS_SQL, rowsToSnapshot, TABLES_SQL, TRIGGERS_SQL, POLICIES_SQL } from '../cli/audit/source.js';
import { CliError } from '../cli/output.js';

const tableRow = {
  schema_name: 'public', table_name: 'notes', rls_enabled: true, rls_forced: false,
  anon_select: false, anon_insert: false, anon_update: false, anon_delete: false,
  authenticated_select: true, authenticated_insert: true, authenticated_update: 't', authenticated_delete: false,
};
const policyRow = {
  schema_name: 'public', table_name: 'notes', policy_name: 'own', cmd: 'SELECT', permissive: 'PERMISSIVE',
  roles: '{authenticated}', qual: '(user_id = ( SELECT auth.uid() AS uid))', with_check: null,
};

const fnPolicyRow = { ...policyRow, policy_name: 'by_fn', qual: '(app_can_read(id) AND missing_fn(id))' };
const fnRow = {
  schema_name: 'public', function_name: 'app_can_read', args: 'p_id uuid', security_definer: true, strict: 'f',
  anon_execute: false, authenticated_execute: 't', returns: 'boolean',
  body: ' BEGIN\n  RETURN EXISTS (SELECT 1 FROM orders WHERE customer_id = auth.uid()); END ',
};

function apiFetch(responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>, calls: any[] = []) {
  let i = 0;
  const f = (async (url: string, init: any) => {
    calls.push({ url, init });
    const r = responses[Math.min(i++, responses.length - 1)];
    return new Response(JSON.stringify(r.body ?? []), { status: r.status, headers: r.headers });
  }) as unknown as typeof fetch;
  return f;
}

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { return (e as CliError).code; }
  return 'none';
}

describe('rowsToSnapshot', () => {
  it('maps tables, grants and policies', () => {
    const s = rowsToSnapshot([tableRow], [policyRow]);
    expect(s.tables).toHaveLength(1);
    const t = s.tables[0];
    expect(t.rlsForced).toBe(false);
    expect(t.grants.authenticated).toEqual({ select: true, insert: true, update: true, delete: false });
    expect(t.grants.anon.select).toBe(false);
    expect(t.policies[0]).toMatchObject({ cmd: 'SELECT', roles: ['authenticated'], permissive: true });
  });
  it('widens unknown cmd to ALL and ignores policies on unknown tables', () => {
    const s = rowsToSnapshot([tableRow], [{ ...policyRow, cmd: 'WEIRD' }, { ...policyRow, table_name: 'view1' }]);
    expect(s.tables[0].policies).toHaveLength(1);
    expect(s.tables[0].policies[0].cmd).toBe('ALL');
  });
  it('parses restrictive and public role lists', () => {
    const s = rowsToSnapshot([tableRow], [{ ...policyRow, permissive: 'RESTRICTIVE', roles: '{public}' }]);
    expect(s.tables[0].policies[0]).toMatchObject({ permissive: false, roles: ['public'] });
  });
});

describe('SQL is catalog-only', () => {
  it.each([TABLES_SQL, POLICIES_SQL, FUNCTIONS_SQL, COLUMNS_SQL, TRIGGERS_SQL])('has no write or data reads', (sql) => {
    expect(sql).toMatch(/^\s*SELECT/);
    expect(sql).not.toMatch(/\b(INSERT INTO|UPDATE |DELETE FROM|DROP |ALTER |CREATE )/);
    // Every relation it reads is a system catalog.
    const relations = [...sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z_.]+)/g)].map((m) => m[1]);
    expect(relations.filter((r) => !r.startsWith('pg_catalog.'))).toEqual([]);
  });
});

describe('functions, columns and triggers', () => {
  const columnRow = { schema_name: 'public', table_name: 'notes', column_name: 'role', can_insert: false, can_update: 't' };
  const triggerRow = {
    schema_name: 'public', table_name: 'notes', on_insert: false, on_update: true, body: 'BEGIN RAISE EXCEPTION 1; END',
    definition: 'CREATE TRIGGER t BEFORE UPDATE ON public.notes FOR EACH ROW WHEN ((new.role IS DISTINCT FROM old.role)) EXECUTE FUNCTION lock_role()',
  };

  it('maps them; without details they stay undefined (not checked)', () => {
    const bare = rowsToSnapshot([tableRow], [policyRow]);
    expect(bare.functions).toBeUndefined();
    expect(bare.tables[0].columns).toBeUndefined();
    const s = rowsToSnapshot([tableRow], [fnPolicyRow], { functions: [fnRow], columns: [columnRow], triggers: [triggerRow] });
    expect(s.functions![0]).toMatchObject({
      schema: 'public', name: 'app_can_read', args: 'p_id uuid', securityDefiner: true, usesAuthUid: true, strict: false,
      executableBy: { anon: false, authenticated: true }, returns: 'boolean',
      definition: 'BEGIN RETURN EXISTS (SELECT 1 FROM orders WHERE customer_id = auth.uid()); END',
    });
    const keyed = rowsToSnapshot([tableRow], [], { functions: [{ ...fnRow, body: "IF k <> 'abcdef0123456789abcdef' THEN" }], columns: [], triggers: [] });
    expect(keyed.functions![0].definition).toBe("IF k <> '<redacted>' THEN");
    expect(s.tables[0].columns).toEqual([{ name: 'role', writable: { insert: false, update: true } }]);
    expect(s.tables[0].triggers).toEqual([{ events: ['update'], body: triggerRow.body, when: '(new.role IS DISTINCT FROM old.role)' }]);
  });

  it('mode B runs all five queries inside the read-only transaction', async () => {
    const queries: string[] = [];
    const c = {
      connect: async () => {}, end: async () => {},
      query: async (sql: string) => { queries.push(sql); return { rows: sql === TABLES_SQL ? [tableRow] : sql === FUNCTIONS_SQL ? [fnRow] : [] }; },
    };
    const s = await fetchSnapshot({ mode: 'db', dbUrl: 'postgres://u:p@h/db', createClient: () => c });
    expect(s.functions).toHaveLength(1);
    expect(queries).toEqual(['BEGIN READ ONLY', TABLES_SQL, POLICIES_SQL, FUNCTIONS_SQL, COLUMNS_SQL, TRIGGERS_SQL, 'ROLLBACK']);
  });
});

describe('mode B (pg)', () => {
  function client(over: Partial<any> = {}) {
    const queries: string[] = [];
    return {
      queries,
      connect: async () => {},
      end: async () => {},
      query: async (sql: string) => {
        queries.push(sql);
        if (sql === TABLES_SQL) return { rows: [tableRow] };
        if (sql === POLICIES_SQL) return { rows: [policyRow] };
        return { rows: [] };
      },
      ...over,
    };
  }
  it('runs inside a read-only transaction and rolls back', async () => {
    const c = client();
    const s = await fetchSnapshot({ mode: 'db', dbUrl: 'postgres://u:p@h/db', createClient: () => c });
    expect(s.tables[0].name).toBe('notes');
    expect(c.queries[0]).toBe('BEGIN READ ONLY');
    expect(c.queries.at(-1)).toBe('ROLLBACK');
  });
  it('maps connect failures without leaking the password', async () => {
    const c = client({ connect: async () => { throw new Error('boom'); } });
    try {
      await fetchSnapshot({ mode: 'db', dbUrl: 'postgres://u:secret@h/db', createClient: () => c });
      expect.unreachable();
    } catch (e: any) {
      expect(e.code).toBe('DB_CONNECTION_FAILED');
      expect(e.message).not.toContain('secret');
    }
  });
  it('maps query failures', async () => {
    const c = client({ query: async (sql: string) => { if (sql.trim().startsWith('SELECT')) throw new Error('denied'); return { rows: [] }; } });
    expect(await code(fetchSnapshot({ mode: 'db', dbUrl: 'x', createClient: () => c }))).toBe('AUDIT_QUERY_FAILED');
  });
});

describe('mode A (Management API)', () => {
  const base = { mode: 'api' as const, projectRef: 'abcdefghijklmnopqrst', accessToken: 'tok' };
  it('posts every query to the read-only endpoint with a Bearer token', async () => {
    const calls: any[] = [];
    const f = apiFetch([{ status: 201, body: [tableRow] }, { status: 201, body: [policyRow] }, { status: 201, body: [] }], calls);
    const s = await fetchSnapshot({ ...base, fetch: f });
    expect(s.tables[0].policies).toHaveLength(1);
    expect(calls).toHaveLength(5);
    expect(new Set(calls.map((c) => c.url)).size).toBe(1);
    expect(calls[0].url).toBe('https://api.supabase.com/v1/projects/abcdefghijklmnopqrst/database/query/read-only');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(calls[0].init.body).query).toBe(TABLES_SQL);
  });
  it.each([
    [401, 'AUDIT_API_UNAUTHORIZED'], [403, 'AUDIT_API_FORBIDDEN'], [404, 'AUDIT_API_NOT_FOUND'],
    [429, 'AUDIT_API_RATE_LIMITED'], [500, 'AUDIT_API_ERROR'],
  ])('maps HTTP %i to %s', async (status, expected) => {
    expect(await code(fetchSnapshot({ ...base, fetch: apiFetch([{ status }]) }))).toBe(expected);
  });
  it('mentions the rate limit and retry-after', async () => {
    try {
      await fetchSnapshot({ ...base, fetch: apiFetch([{ status: 429, headers: { 'retry-after': '30' } }]) });
    } catch (e: any) {
      expect(e.hint).toContain('120');
      expect(e.hint).toContain('30s');
    }
  });
  it('rejects non-array bodies and network errors', async () => {
    expect(await code(fetchSnapshot({ ...base, fetch: apiFetch([{ status: 200, body: { x: 1 } }]) }))).toBe('AUDIT_API_BAD_RESPONSE');
    const f = (async () => { throw new Error('down'); }) as unknown as typeof fetch;
    expect(await code(fetchSnapshot({ ...base, fetch: f }))).toBe('AUDIT_API_UNREACHABLE');
  });
  it('requires a token and a sane ref', async () => {
    const saved = process.env.SUPABASE_ACCESS_TOKEN;
    delete process.env.SUPABASE_ACCESS_TOKEN;
    try {
      expect(await code(fetchSnapshot({ mode: 'api', projectRef: 'abc' }))).toBe('AUDIT_API_TOKEN_MISSING');
    } finally {
      if (saved !== undefined) process.env.SUPABASE_ACCESS_TOKEN = saved;
    }
    expect(await code(fetchSnapshot({ ...base, projectRef: '../x' }))).toBe('INVALID_FLAG_VALUE');
  });
});
