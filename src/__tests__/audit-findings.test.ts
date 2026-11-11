import { describe, expect, it } from 'vitest';
import { findHoles } from '../cli/audit/findings.js';
import { FULL_GRANTS, NO_GRANTS, UID, policy, table } from './audit-fixtures.js';

const ids = (tables: Parameters<typeof findHoles>[0]['tables']) => findHoles({ tables }).map((f) => f.id);

describe('findHoles', () => {
  it('RLS off with grants is critical', () => {
    const f = findHoles({ tables: [table({ name: 'logs', rlsEnabled: false })] });
    expect(f[0]).toMatchObject({ id: 'RLS_DISABLED', severity: 'critical', table: 'public.logs' });
    expect(f[0]!.remediation).toContain('init --db-url');
  });

  it('RLS off without grants is only medium', () => {
    const f = findHoles({
      tables: [table({ name: 'logs', rlsEnabled: false, grants: { anon: { ...NO_GRANTS }, authenticated: { ...NO_GRANTS } } })],
    });
    expect(f.find((x) => x.id === 'RLS_DISABLED')!.severity).toBe('medium');
  });

  it('anon read all and write all', () => {
    const t = table({
      name: 'open',
      grants: { anon: { ...FULL_GRANTS }, authenticated: { ...FULL_GRANTS } },
      policies: [policy({ name: 'p', using: 'true', withCheck: 'true' })],
    });
    const got = ids([t]);
    expect(got).toContain('ANON_READ_ALL');
    expect(got).toContain('ANON_WRITE_ALL');
    expect(got).toContain('AUTHENTICATED_WRITE_ALL');
    expect(got[0]).toBe('ANON_WRITE_ALL'); // critical first
  });

  it('RLS on without policies: info when no grants, low when grants remain', () => {
    const noGrants = table({ name: 'a', grants: { anon: { ...NO_GRANTS }, authenticated: { ...NO_GRANTS } } });
    expect(findHoles({ tables: [noGrants] }).map((f) => [f.id, f.severity])).toEqual([['RLS_NO_POLICIES', 'info']]);
    expect(findHoles({ tables: [table({ name: 'b' })] }).map((f) => [f.id, f.severity])).toEqual([['GRANTS_WITHOUT_POLICIES', 'low']]);
  });

  it('unclassified policy becomes a review finding', () => {
    const t = table({ name: 'c', policies: [policy({ name: 'weird', cmd: 'SELECT', using: 'custom_fn(id)' })] });
    const f = findHoles({ tables: [t] }).find((x) => x.id === 'UNCLASSIFIED_POLICY')!;
    expect(f.severity).toBe('review');
    expect(f.message).toContain('weird');
  });

  it('FORCE RLS missing is reported', () => {
    const t = table({ name: 'f', rlsForced: false, policies: [policy({ name: 'o', using: `(user_id = ${UID})`, withCheck: `(user_id = ${UID})` })] });
    expect(ids([t])).toEqual(['FORCE_RLS_MISSING']);
  });

  it('clean owner-scoped table has no findings', () => {
    const t = table({ name: 'ok', policies: [policy({ name: 'o', roles: ['authenticated'], using: `(user_id = ${UID})`, withCheck: `(user_id = ${UID})` })] });
    expect(ids([t])).toEqual([]);
  });
});
