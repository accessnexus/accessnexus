import { describe, expect, it, vi } from 'vitest';
import { CliError } from '../cli/output.js';
import { runAudit } from '../cli/audit/run.js';
import { parseBlackboxOptions, runBlackbox } from '../cli/audit/blackbox.js';

const KEY = 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from('{"role":"anon"}').toString('base64url') + '.sig';
const SERVICE = 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from('{"role":"service_role"}').toString('base64url') + '.sig';
const flags = { 'project-url': 'https://abc.supabase.co', 'anon-key': KEY, 'i-own-this': true as const };

function code(fn: () => unknown): string | undefined {
  try { fn(); } catch (e) { return (e as CliError).code; }
}

function mockFetch(opts: { openapi?: number } = {}) {
  const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
  const fn = vi.fn(async (url: string, init: any) => {
    calls.push({ url, method: init.method, headers: init.headers });
    if (url.endsWith('/rest/v1/')) {
      if (opts.openapi && opts.openapi !== 200) return new Response('', { status: opts.openapi });
      return new Response(JSON.stringify({
        paths: { '/': {}, '/users': {}, '/posts': {}, '/secrets': {}, '/rpc/fn': {} },
        definitions: { users: { properties: { id: {}, email: {} } }, posts: { properties: { id: {} } } },
      }), { status: 200 });
    }
    if (url.includes('/users?')) return new Response(null, { status: 200, headers: { 'content-range': '*/42' } });
    if (url.includes('/posts?')) return new Response(null, { status: 200, headers: { 'content-range': '*/0' } });
    return new Response(null, { status: 401 });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

describe('audit mode C (black-box)', () => {
  it('refuses without --i-own-this', () => {
    expect(code(() => parseBlackboxOptions({ ...flags, 'i-own-this': undefined }, {}))).toBe('AUDIT_OWNERSHIP_REQUIRED');
  });
  it('needs a key, reads it from env, refuses service keys', () => {
    expect(code(() => parseBlackboxOptions({ ...flags, 'anon-key': undefined }, {}))).toBe('AUDIT_ANON_KEY_MISSING');
    expect(parseBlackboxOptions({ ...flags, 'anon-key': undefined }, { ACCESSNEXUS_ANON_KEY: KEY }).anonKey).toBe(KEY);
    expect(code(() => parseBlackboxOptions({ ...flags, 'anon-key': SERVICE }, {}))).toBe('AUDIT_ANON_KEY_INVALID');
    expect(code(() => parseBlackboxOptions({ ...flags, 'anon-key': 'sb_secret_x' }, {}))).toBe('AUDIT_ANON_KEY_INVALID');
  });
  it('validates url, rate and tables', () => {
    expect(code(() => parseBlackboxOptions({ ...flags, 'project-url': 'postgres://x' }, {}))).toBe('INVALID_FLAG_VALUE');
    expect(code(() => parseBlackboxOptions({ ...flags, 'project-url': 'http://example.com' }, {}))).toBe('INVALID_FLAG_VALUE');
    expect(code(() => parseBlackboxOptions({ ...flags, rate: '999' }, {}))).toBe('INVALID_FLAG_VALUE');
    expect(code(() => parseBlackboxOptions({ ...flags, tables: 'a;drop' }, {}))).toBe('INVALID_FLAG_VALUE');
  });

  it('probes with HEAD limit=0, keeps counts and column names only, and throttles', async () => {
    const { fn, calls } = mockFetch();
    const sleep = vi.fn(async () => {});
    let t = 0;
    const res = await runBlackbox(parseBlackboxOptions(flags, {}), { fetch: fn, sleep, now: () => t });
    expect(res.exposed).toEqual([{ table: 'users', rows: 42, columns: ['email', 'id'] }]);
    expect(res.tables).toEqual([
      { table: 'posts', status: 'none_visible', rows: 0 },
      { table: 'secrets', status: 'denied', rows: null },
      { table: 'users', status: 'visible', rows: 42 },
    ]);
    expect(res.denied).toBe(1);
    expect(res.probed).toBe(3);
    const probes = calls.filter((c) => !c.url.endsWith('/rest/v1/'));
    expect(probes.every((c) => c.method === 'HEAD' && c.url.includes('limit=0') && c.headers.Prefer === 'count=exact')).toBe(true);
    expect(calls.some((c) => c.url.includes('rpc'))).toBe(false);
    // clock frozen: every request after the first waits the full 200 ms interval
    expect(sleep).toHaveBeenCalledTimes(calls.length - 1);
    expect(sleep).toHaveBeenCalledWith(200);
    expect(JSON.stringify(res)).not.toContain(KEY);
  });

  it('honors the request cap', async () => {
    const { fn } = mockFetch();
    const res = await runBlackbox(parseBlackboxOptions({ ...flags, 'max-requests': '2' }, {}), { fetch: fn, sleep: async () => {} });
    expect(res.probed).toBe(1);
    expect(res.skipped).toBe(2);
  });

  it('fails with a hint when the OpenAPI root is denied, and --tables bypasses it', async () => {
    const denied = mockFetch({ openapi: 401 });
    await expect(runBlackbox(parseBlackboxOptions(flags, {}), { fetch: denied.fn, sleep: async () => {} })).rejects.toMatchObject({ code: 'AUDIT_BLACKBOX_NO_SCHEMA' });
    const res = await runBlackbox(parseBlackboxOptions({ ...flags, tables: 'users' }, {}), { fetch: denied.fn, sleep: async () => {} });
    expect(res.exposed).toEqual([{ table: 'users', rows: 42, columns: [] }]);
  });

  it('never leaks the key in network errors', async () => {
    const fn = (async () => { throw new Error(`boom ${KEY}`); }) as unknown as typeof fetch;
    const err = await runBlackbox(parseBlackboxOptions(flags, {}), { fetch: fn, sleep: async () => {} }).catch((e) => e as CliError);
    expect(err.code).toBe('AUDIT_BLACKBOX_UNREACHABLE');
    expect(err.message).not.toContain(KEY);
  });

  it('runAudit merges verified findings (black-box only, no database)', async () => {
    const { fn } = mockFetch();
    const out = (await runAudit(flags, { env: {}, blackbox: { fetch: fn, sleep: async () => {} } })) as any;
    expect(out.source).toEqual({ mode: 'blackbox', host: 'abc.supabase.co' });
    const f = out.findings.filter((x: any) => x.id === 'EXPOSED_TO_VISITOR');
    expect(f.map((x: any) => [x.table, x.severity])).toEqual([['public.users', 'high']]);
    expect(f[0].message).toContain('Sensitive-looking columns: email');
    expect(out.matrix.map((r: any) => [r.table, r.anonProbe])).toEqual([
      ['public.posts', 'read: none visible (0 rows; table may be empty)'],
      ['public.secrets', 'read: none (denied)'],
      ['public.users', 'read: visible (42 rows)'],
    ]);
    expect(out.matrix[2].anonExposed).toBe(true);
    expect(out.summary.bySeverity.high).toBe(1);
    expect(JSON.stringify(out)).not.toContain(KEY);
  });

  it('merges into a database audit when a source flag is explicit', async () => {
    const { fn } = mockFetch();
    const snap = vi.fn(async () => ({ tables: [] }));
    const out = (await runAudit({ ...flags, 'db-url': 'postgres://u:p@h/db' }, { env: {}, fetchSnapshot: snap as any, blackbox: { fetch: fn, sleep: async () => {} } })) as any;
    expect(snap).toHaveBeenCalled();
    expect(out.source.mode).toBe('db');
    expect(out.blackbox.exposed).toHaveLength(1);
    expect(out.blackbox.tables).toHaveLength(3);
  });

  it('rejects black-box flags without --project-url', async () => {
    await expect(runAudit({ 'i-own-this': true }, { env: {} })).rejects.toMatchObject({ code: 'INVALID_FLAG_VALUE' });
  });

  it('RLS-correct project: 200 with count 0 and 401/403/404 produce no findings and a filled matrix', async () => {
    const fn = (async (url: string) => {
      if (url.includes('/tasks?')) return new Response(null, { status: 200, headers: { 'content-range': '*/0' } });
      if (url.includes('/orgs?')) return new Response(null, { status: 401 });
      if (url.includes('/profiles?')) return new Response(null, { status: 403 });
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    const out = (await runAudit({ ...flags, tables: 'tasks,orgs,profiles,ghosts' }, { env: {}, blackbox: { fetch: fn, sleep: async () => {} } })) as any;
    expect(out.findings).toEqual([]);
    expect(out.blackbox.exposed).toEqual([]);
    expect(out.blackbox.denied).toBe(3);
    expect(out.matrix).toHaveLength(4);
    const cells = Object.fromEntries(out.matrix.map((r: any) => [r.table, r.anonProbe]));
    expect(cells['public.tasks']).toBe('read: none visible (0 rows; table may be empty)');
    expect(cells['public.orgs']).toBe('read: none (denied)');
    expect(out.matrix.some((r: any) => r.anonExposed)).toBe(false);
  });

  it('other statuses are inconclusive, not findings', async () => {
    const fn = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    const res = await runBlackbox(parseBlackboxOptions({ ...flags, tables: 'a' }, {}), { fetch: fn, sleep: async () => {} });
    expect(res.errors).toBe(1);
    expect(res.exposed).toEqual([]);
    expect(res.tables[0]!.status).toBe('error');
  });

  it('mixed mode annotates the catalog row instead of replacing it', async () => {
    const { fn } = mockFetch();
    const table = { schema: 'public', name: 'users', rlsEnabled: true, rlsForced: true, policies: [], grants: { anon: { select: false, insert: false, update: false, delete: false }, authenticated: { select: true, insert: false, update: false, delete: false } } };
    const snap = vi.fn(async () => ({ tables: [table] }));
    const out = (await runAudit({ ...flags, 'db-url': 'postgres://u:p@h/db' }, { env: {}, fetchSnapshot: snap as any, blackbox: { fetch: fn, sleep: async () => {} } })) as any;
    const users = out.matrix.find((r: any) => r.table === 'public.users');
    expect(users.anonProbe).toBe('read: visible (42 rows)');
    expect(out.matrix.filter((r: any) => r.table === 'public.users')).toHaveLength(1);
  });
});
