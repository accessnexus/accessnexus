import { describe, expect, it } from 'vitest';
import { fetchSnapshot, functionsSql, FUNCTION_CAP, rowsToSnapshot, TABLES_SQL, POLICIES_SQL } from '../cli/audit/source.js';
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
  schema_name: 'public', function_name: 'app_can_read', args: 'p_id uuid', security_definer: true, uses_auth: 't',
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
  it.each([TABLES_SQL, POLICIES_SQL, functionsSql(['app_can_read'])!])('has no write or data reads', (sql) => {
    expect(sql).toMatch(/^\s*SELECT/);
    expect(sql).not.toMatch(/\b(INSERT INTO|UPDATE |DELETE FROM|DROP |ALTER |CREATE )/);
  });
});

describe('function context (second query, same read-only transport)', () => {
  it('rowsToSnapshot maps function rows; omitted rows leave functions undefined', () => {
    expect(rowsToSnapshot([tableRow], [policyRow]).functions).toBeUndefined();
    const s = rowsToSnapshot([tableRow], [fnPolicyRow], [fnRow]);
    expect(s.functions).toEqual([
      { schema: 'public', name: 'app_can_read', args: 'p_id uuid', securityDefiner: true, usesAuthUid: true, definition: 'BEGIN RETURN EXISTS (SELECT 1 FROM orders WHERE customer_id = auth.uid()); END' },
    ]);
  });
  it('functionsSql validates names, dedupes, caps and returns null when empty', () => {
    expect(functionsSql([])).toBeNull();
    expect(functionsSql(["x'; DROP TABLE t; --"])).toBeNull();
    const sql = functionsSql(['public.App_Can_Read', 'app_can_read', '"other_fn"'])!;
    expect(sql).toContain("IN ('app_can_read', 'other_fn')");
    expect(sql).toContain('pg_catalog.pg_proc');
    expect(sql).toContain(`LIMIT ${FUNCTION_CAP}`);
    const many = functionsSql(Array.from({ length: 80 }, (_, i) => `fn_${i}`))!;
    expect(many.match(/'fn_\d+'/g)).toHaveLength(FUNCTION_CAP);
  });
  it('mode B queries functions only for unclassified policies, inside the read-only transaction', async () => {
    const queries: string[] = [];
    const c = {
      connect: async () => {}, end: async () => {},
      query: async (sql: string) => {
        queries.push(sql);
        if (sql === TABLES_SQL) return { rows: [tableRow] };
        if (sql === POLICIES_SQL) return { rows: [fnPolicyRow] };
        if (sql.includes('pg_catalog.pg_proc')) return { rows: [fnRow] };
        return { rows: [] };
      },
    };
    const s = await fetchSnapshot({ mode: 'db', dbUrl: 'postgres://u:p@h/db', createClient: () => c });
    expect(s.functions).toHaveLength(1);
    expect(queries[0]).toBe('BEGIN READ ONLY');
    expect(queries[3]).toContain("IN ('app_can_read', 'missing_fn')");
    expect(queries.at(-1)).toBe('ROLLBACK');
    // classified policies need no function lookup: one query set stays at 2 + 0
    const c2 = { ...c, query: async (sql: string) => { queries.push(sql); return { rows: sql === TABLES_SQL ? [tableRow] : sql === POLICIES_SQL ? [policyRow] : [] }; } };
    queries.length = 0;
    const s2 = await fetchSnapshot({ mode: 'db', dbUrl: 'postgres://u:p@h/db', createClient: () => c2 });
    expect(s2.functions).toBeUndefined();
    expect(queries.some((q) => q.includes('pg_proc'))).toBe(false);
  });
  it('mode A posts the function query to the same read-only endpoint', async () => {
    const calls: any[] = [];
    const f = apiFetch([{ status: 201, body: [tableRow] }, { status: 201, body: [fnPolicyRow] }, { status: 201, body: [fnRow] }], calls);
    const s = await fetchSnapshot({ mode: 'api', projectRef: 'abcdefghijklmnopqrst', accessToken: 'tok', fetch: f });
    expect(calls).toHaveLength(3);
    expect(calls[2].url).toBe(calls[0].url);
    expect(calls[2].url).toMatch(/query\/read-only$/);
    expect(JSON.parse(calls[2].init.body).query).toContain('pg_catalog.pg_proc');
    expect(s.functions?.[0]).toMatchObject({ name: 'app_can_read', securityDefiner: true, usesAuthUid: true });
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
  it('posts both queries to the read-only endpoint with a Bearer token', async () => {
    const calls: any[] = [];
    const f = apiFetch([{ status: 201, body: [tableRow] }, { status: 201, body: [policyRow] }], calls);
    const s = await fetchSnapshot({ ...base, fetch: f });
    expect(s.tables[0].policies).toHaveLength(1);
    expect(calls).toHaveLength(2);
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
