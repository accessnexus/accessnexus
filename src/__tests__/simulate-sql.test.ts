// The SQL subset the access simulator evaluates (policy.custom, matchesField,
// lockColumns unless). The contract: SQL NULL semantics inside the subset, and
// UNKNOWN (never true, never false) for everything outside it.

import { describe, expect, it } from 'vitest';
import { UNKNOWN, classOfColumnType, evaluateSql, sqlEquals, type SqlScope } from '../simulate/sql.js';

const ALICE = '00000000-0000-4000-8000-000000000001';

function scope(row: Record<string, unknown>, extra: Partial<SqlScope> = {}): SqlScope {
  return { row, table: 'notes', uid: ALICE, claims: { sub: ALICE, role: 'authenticated', email: 'Alice@X.dev', app_metadata: { role: 'admin', level: 3 } }, ...extra };
}

const value = (sql: string, row: Record<string, unknown> = {}, extra: Partial<SqlScope> = {}) => evaluateSql(sql, scope(row, extra)).value;

describe('comparisons and literals', () => {
  it('compares columns to literals', () => {
    expect(value("status = 'published'", { status: 'published' })).toBe(true);
    expect(value("status = 'published'", { status: 'draft' })).toBe(false);
    expect(value("status <> 'published'", { status: 'draft' })).toBe(true);
    expect(value("status != 'published'", { status: 'published' })).toBe(false);
    expect(value('published = true', { published: true })).toBe(true);
    expect(value('published', { published: false })).toBe(false);
    expect(value('TRUE')).toBe(true);
    expect(value('false')).toBe(false);
    expect(value("name = 'it''s'", { name: "it's" })).toBe(true);
  });

  it('orders numbers only', () => {
    expect(value('score >= 10', { score: 10 })).toBe(true);
    expect(value('score < 10', { score: 10 })).toBe(false);
    expect(value('score > -1', { score: 0 })).toBe(true);
    expect(value('price <= 9.5', { price: 9.5 })).toBe(true);
    expect(value("created_at > '2026-01-01'", { created_at: '2026-06-01' })).toBe(UNKNOWN);
    expect(value("name < 'm'", { name: 'a' })).toBe(UNKNOWN);
  });

  it('follows SQL NULL semantics', () => {
    expect(value("status = 'x'", { status: null })).toBe(null);
    expect(value("NOT (status = 'x')", { status: null })).toBe(null);
    expect(value("status = 'x' OR TRUE", { status: null })).toBe(true);
    expect(value("status = 'x' AND FALSE", { status: null })).toBe(false);
    expect(value("status = 'x' OR FALSE", { status: null })).toBe(null);
    expect(value('deleted_at IS NULL', { deleted_at: null })).toBe(true);
    expect(value('deleted_at IS NOT NULL', { deleted_at: null })).toBe(false);
    expect(value('flag IS TRUE', { flag: null })).toBe(false);
    expect(value('flag IS NOT TRUE', { flag: null })).toBe(true);
    expect(value("tag IS DISTINCT FROM 'x'", { tag: null })).toBe(true);
    expect(value('tag IS DISTINCT FROM NULL', { tag: null })).toBe(false);
    expect(value("tag IS NOT DISTINCT FROM 'x'", { tag: 'x' })).toBe(true);
    expect(value("coalesce(tag, 'none') = 'none'", { tag: null })).toBe(true);
  });

  it('evaluates IN and ANY(ARRAY[...])', () => {
    expect(value("role IN ('member', 'viewer')", { role: 'viewer' })).toBe(true);
    expect(value("role IN ('member', 'viewer')", { role: 'owner' })).toBe(false);
    expect(value("role NOT IN ('member', 'viewer')", { role: 'owner' })).toBe(true);
    expect(value("role IN ('member', NULL)", { role: 'owner' })).toBe(null);
    expect(value("(status = ANY (ARRAY['a'::text, 'b'::text]))", { status: 'b' })).toBe(true);
    expect(value("status = ANY (ARRAY['a', 'b']::text[])", { status: 'c' })).toBe(false);
    expect(value("'x' = ANY (tags)", { tags: ['x', 'y'] })).toBe(true);
  });

  it('respects precedence and parentheses', () => {
    expect(value('a = 1 OR b = 2 AND c = 3', { a: 1, b: 0, c: 0 })).toBe(true);
    expect(value('(a = 1 OR b = 2) AND c = 3', { a: 1, b: 0, c: 0 })).toBe(false);
    expect(value('NOT a = 1 AND b = 2', { a: 2, b: 2 })).toBe(true);
  });
});

describe('auth calls', () => {
  it('reads auth.uid() bare, wrapped and as Postgres prints it', () => {
    expect(value('owner_id = auth.uid()', { owner_id: ALICE })).toBe(true);
    expect(value('(SELECT auth.uid()) = owner_id', { owner_id: ALICE })).toBe(true);
    expect(value('(( SELECT auth.uid() AS uid) = owner_id)', { owner_id: ALICE.toUpperCase() })).toBe(true);
    expect(value('owner_id = auth.uid()', { owner_id: ALICE }, { uid: null })).toBe(null);
    expect(value('auth.uid() IS NOT NULL', {}, { uid: null })).toBe(false);
  });

  it('reads JWT claims', () => {
    expect(value("(SELECT auth.jwt()) ->> 'email' = 'Alice@X.dev'")).toBe(true);
    expect(value("email = lower((SELECT auth.jwt()) ->> 'email')", { email: 'alice@x.dev' })).toBe(true);
    expect(value("((SELECT auth.jwt()) -> 'app_metadata' ->> 'role') = 'admin'")).toBe(true);
    expect(value("(auth.jwt() -> 'app_metadata' ->> 'level')::int >= 3")).toBe(true);
    expect(value("(auth.jwt() ->> 'missing') = 'x'")).toBe(null);
    expect(value("(SELECT auth.role()) = 'authenticated'")).toBe(true);
    expect(value("auth.email() = 'Alice@X.dev'")).toBe(true);
  });
});

describe('type-aware equality', () => {
  it('compares uuids case-insensitively and text exactly', () => {
    const id = 'abcdef00-0000-4000-8000-00000000000a';
    expect(sqlEquals({ v: id, t: 'uuid' }, { v: id.toUpperCase() })).toBe(true);
    expect(sqlEquals({ v: id, t: 'uuid' }, { v: `{${id.replace(/-/g, '')}}` })).toBe(true);
    expect(sqlEquals({ v: id, t: 'uuid' }, { v: id.replace(/a$/, 'b') })).toBe(false);
    expect(sqlEquals({ v: 'Draft', t: 'text' }, { v: 'draft' })).toBe(false);
    // A uuid cast to text is lower case, and text compares exactly.
    expect(value(`id::text = '${id}'`, { id: id.toUpperCase() }, { columns: { id: 'uuid' } })).toBe(true);
    expect(value(`id::text = '${id.toUpperCase()}'`, { id }, { columns: { id: 'uuid' } })).toBe(false);
    // uuid = text has no operator in Postgres: never decided.
    expect(value('id = name', { id, name: id }, { columns: { id: 'uuid', name: 'text' } })).toBe(UNKNOWN);
  });

  it('coerces untyped literals to the column type', () => {
    expect(value("score = '10'", { score: 10 }, { columns: { score: 'int' } })).toBe(true);
    expect(value("active = 't'", { active: true }, { columns: { active: 'boolean' } })).toBe(true);
  });

  it('does not call two spellings of a timestamp different', () => {
    const columns = { at: 'timestamptz' as const };
    expect(value("at = '2026-01-01'", { at: '2026-01-01' }, { columns })).toBe(true);
    expect(value("at = '2026-01-01'", { at: '2026-01-01T00:00:00Z' }, { columns })).toBe(UNKNOWN);
    // Without declared columns (Database mode) a date-looking string is treated the same way.
    expect(value("at = '2026-01-01'", { at: '2026-01-01T00:00:00Z' })).toBe(UNKNOWN);
    expect(value("status = 'a'", { status: 'b' })).toBe(false);
  });

  it('classifies declared column types', () => {
    expect(classOfColumnType('uuid?')).toBe('uuid');
    expect(classOfColumnType("enum('a','b')")).toBe('text');
    expect(classOfColumnType('enum:member_role?')).toBe('text');
    expect(classOfColumnType('numeric(10,2)')).toBe('num');
    expect(classOfColumnType('timestamptz')).toBe('other');
    expect(classOfColumnType('jsonb')).toBe('json');
  });
});

describe('fail closed', () => {
  const unknown = (sql: string, row: Record<string, unknown> = {}, extra: Partial<SqlScope> = {}) => {
    const result = evaluateSql(sql, scope(row, extra));
    expect(result.value).toBe(UNKNOWN);
    return result.unknowns.join(' | ');
  };

  it('never decides SQL outside the subset', () => {
    expect(unknown('EXISTS (SELECT 1 FROM org_members m WHERE m.user_id = auth.uid())')).toMatch(/does not evaluate/);
    expect(unknown('org_id IN (SELECT org_id FROM org_members)', { org_id: 'x' })).toMatch(/subquery/);
    expect(unknown('(SELECT role FROM profiles WHERE id = auth.uid()) = \'admin\'')).toMatch(/subquery/);
    expect(unknown('expires_at > now()', { expires_at: '2026-01-01' })).toMatch(/now\(\) is not simulated/);
    expect(unknown('is_admin(auth.uid())')).toMatch(/is_admin\(\) is not simulated/);
    expect(unknown("name LIKE 'a%'", { name: 'abc' })).toMatch(/does not evaluate/);
    expect(unknown('price + 1 > 2', { price: 5 })).toMatch(/does not evaluate/);
    expect(unknown('current_user = \'authenticated\'')).toMatch(/current_user is not simulated/);
    expect(unknown("status = 'unterminated")).toMatch(/does not evaluate/);
  });

  it('never guesses a column the row does not set', () => {
    expect(unknown("status = 'x'", {})).toMatch(/column status is not set in the row/);
    expect(unknown("status = 'x'", { status: undefined })).toMatch(/column status is not set/);
    expect(unknown("nope = 'x'", { nope: 'x' }, { columns: { status: 'text' } })).toMatch(/"nope" is not a column of notes/);
    expect(unknown('other.status = \'x\'', { status: 'x' })).toMatch(/outside the row/);
  });

  it('still decides when the unknown part cannot change the answer', () => {
    expect(value("status = 'x' OR is_admin(auth.uid())", { status: 'x' })).toBe(true);
    expect(value("status = 'x' AND is_admin(auth.uid())", { status: 'y' })).toBe(false);
    expect(value("status = 'x' AND is_admin(auth.uid())", { status: 'x' })).toBe(UNKNOWN);
    expect(value("NOT (status = 'x' OR is_admin(auth.uid()))", { status: 'y' })).toBe(UNKNOWN);
  });

  it('reads NEW and OLD rows of a trigger condition', () => {
    const qualified = { new: { price: 11, approved: false }, old: { price: 10, approved: false } };
    expect(value('OLD.approved = false', {}, { qualified })).toBe(true);
    expect(value('NEW.price = OLD.price', {}, { qualified })).toBe(false);
    expect(value('notes.status = \'x\'', { status: 'x' })).toBe(true);
  });
});
