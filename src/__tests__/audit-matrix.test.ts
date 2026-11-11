import { describe, expect, it } from 'vitest';
import { buildMatrix, buildMatrixRow, commandScope } from '../cli/audit/matrix.js';
import { FULL_GRANTS, NO_GRANTS, UID, policy, table } from './audit-fixtures.js';

describe('access matrix', () => {
  it('owner-only policy gives own scope to authenticated, none to anon', () => {
    const t = table({
      name: 'profiles',
      grants: { anon: { ...FULL_GRANTS }, authenticated: { ...FULL_GRANTS } },
      policies: [policy({ name: 'own', roles: ['authenticated'], using: `(user_id = ${UID})`, withCheck: `(user_id = ${UID})` })],
    });
    const r = buildMatrixRow(t);
    expect(r.authenticated).toEqual({ read: 'own', write: 'own' });
    expect(r.anon).toEqual({ read: 'none', write: 'none' });
  });

  it('public true policy on anon reads is flagged all', () => {
    const t = table({
      name: 'invoices',
      grants: { anon: { ...NO_GRANTS, select: true }, authenticated: { ...FULL_GRANTS } },
      policies: [policy({ name: 'pub', cmd: 'SELECT', using: 'true' })],
    });
    const r = buildMatrixRow(t);
    expect(r.anon.read).toBe('all');
    expect(r.anon.write).toBe('none');
    expect(r.notes).toContain('readable without login');
  });

  it('missing grant means none even with a permissive policy', () => {
    const t = table({ name: 'x', policies: [policy({ name: 'p', using: 'true', withCheck: 'true' })] });
    expect(commandScope(t, 'anon', 'select')).toBe('none');
  });

  it('RLS off with grants is all and noted', () => {
    const t = table({ name: 'audit_logs', rlsEnabled: false, grants: { anon: { ...FULL_GRANTS }, authenticated: { ...FULL_GRANTS } } });
    const r = buildMatrixRow(t);
    expect(r.anon).toEqual({ read: 'all', write: 'all' });
    expect(r.notes).toContain('RLS off');
  });

  it('RLS on without policies is deny-all', () => {
    const r = buildMatrixRow(table({ name: 'empty' }));
    expect(r.authenticated).toEqual({ read: 'none', write: 'none' });
    expect(r.notes).toContain('RLS on, no policies (deny-all)');
  });

  it('unclassified policy yields unclassified, never none', () => {
    const t = table({ name: 'c', policies: [policy({ name: 'p', cmd: 'SELECT', using: 'custom_fn(id)' })] });
    expect(buildMatrixRow(t).authenticated.read).toBe('unclassified');
  });

  it('widest permissive policy wins, all beats unclassified', () => {
    const t = table({
      name: 'm',
      policies: [
        policy({ name: 'a', cmd: 'SELECT', using: 'custom_fn(id)' }),
        policy({ name: 'b', cmd: 'SELECT', using: 'true' }),
      ],
    });
    expect(buildMatrixRow(t).authenticated.read).toBe('all');
  });

  it('restrictive policy narrows the result', () => {
    const t = table({
      name: 'r',
      policies: [
        policy({ name: 'a', cmd: 'SELECT', using: 'true' }),
        policy({ name: 'b', cmd: 'SELECT', permissive: false, using: `(user_id = ${UID})` }),
      ],
    });
    expect(buildMatrixRow(t).authenticated.read).toBe('own');
  });

  it('insert uses WITH CHECK, ALL policy falls back to USING', () => {
    const t = table({
      name: 'i',
      policies: [
        policy({ name: 'ins', cmd: 'INSERT', withCheck: `(user_id = ${UID})` }),
        policy({ name: 'sel', cmd: 'SELECT', using: 'true' }),
      ],
    });
    expect(commandScope(t, 'authenticated', 'insert')).toBe('own');
    expect(commandScope(t, 'authenticated', 'delete')).toBe('none');
  });

  it('sorts tables by name', () => {
    const m = buildMatrix({ tables: [table({ name: 'b' }), table({ name: 'a' })] });
    expect(m.map((r) => r.table)).toEqual(['public.a', 'public.b']);
  });
});

describe('anon on policies granted to public that need a user', () => {
  it('uid and jwt-email branches give anon none; an unknown branch stays unclassified', () => {
    const g = { select: true, insert: false, update: false, delete: false };
    const t = table({
      name: 'invitations',
      grants: { anon: { ...g }, authenticated: { ...g } },
      policies: [
        policy({ name: 'a', cmd: 'SELECT', roles: ['public'], using: "((invited_by = ( SELECT auth.uid() AS uid)) OR (email = lower(((SELECT auth.jwt() AS jwt) ->> 'email'::text))))" }),
      ],
    });
    const row = buildMatrixRow(t);
    expect(row.anon.read).toBe('none');
    expect(row.authenticated.read).toBe('own');
    const t2 = table({ ...t, name: 'x', policies: [policy({ name: 'b', cmd: 'SELECT', roles: ['public'], using: '((invited_by = ( SELECT auth.uid() AS uid)) OR weird_fn(token))' })] });
    expect(buildMatrixRow(t2).anon.read).toBe('unclassified');
  });
});
