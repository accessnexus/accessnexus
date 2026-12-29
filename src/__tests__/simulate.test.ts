// The access simulator: one API request against the schema, no database.
// It must mirror the SQL the adapter generates (role the policy is granted TO,
// USING vs WITH CHECK, the SELECT policy a filtered UPDATE/DELETE also needs) and
// answer 'undecided' rather than guess. simulate.integration.test.ts checks the
// same answers against a real Postgres.

import { describe, expect, it } from 'vitest';
import { definePermissions, defineSchema, policy, table, trigger } from '../index.js';
import { SupabaseAdapter } from '../adapters/supabase/index.js';
import { createAccessSimulator, renderChecks, simulateAccess, type AccessUser, type AccessVerdict } from '../simulate/index.js';
import saasTeams from '../../examples/saas-teams/accessnexus.schema';
import saasTeamsAccess from '../../examples/saas-teams/accessnexus.access';
import { runAccessTests } from '../simulate/index.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ALICE: AccessUser = { id: id(1), email: 'alice@x.dev' };
const BOB: AccessUser = { id: id(2), email: 'bob@x.dev' };
const ADMIN: AccessUser = { id: id(3), appRole: 'admin' };
const ORG = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER_ORG = 'bbbbbbbb-0000-4000-8000-000000000002';

const through = { table: 'members', foreignKey: 'org_id', localKey: 'user_id' };
const owner = policy.isOwner('owner_id');

const schema = defineSchema({
  members: table({
    columns: { id: 'uuid', org_id: 'uuid', user_id: 'uuid', role: 'text' },
    primaryKey: 'id',
    policies: { select: policy.belongsTo('org_id', through) },
  }),
  profiles: table({
    columns: { id: 'uuid', org_id: 'uuid?' },
    primaryKey: 'id',
    policies: { select: policy.any([policy.isOwner('id'), policy.sharesTenant('id', { table: 'members', userColumn: 'user_id', tenantColumn: 'org_id' })]) },
  }),
  legacy: table({ columns: { id: 'uuid', org_id: 'uuid?' }, primaryKey: 'id', policies: { select: policy.belongsTo('org_id') } }),
  notes: table({
    columns: { id: 'uuid', owner_id: 'uuid?', is_public: 'boolean', status: 'text', locked: 'boolean', deleted_at: 'timestamptz?' },
    primaryKey: 'id',
    softDelete: 'deleted_at',
    policies: {
      select: policy.any([owner, policy.custom('is_public = true')]),
      insert: owner,
      update: policy.withCheck(policy.all([owner, policy.custom('locked = false')]), policy.custom("status IN ('draft', 'published')")),
      delete: owner,
    },
  }),
  docs: table({
    columns: { id: 'uuid', org_id: 'uuid', author_id: 'uuid', title: 'text' },
    primaryKey: 'id',
    triggers: [trigger.lockColumns({ columns: ['org_id', 'author_id'] }), trigger.sameTenant({ column: 'org_id', references: 'members', tenantColumn: 'org_id' })],
    policies: {
      select: policy.belongsTo('org_id', through),
      insert: policy.belongsTo('org_id', { ...through, where: { role: ['admin', 'editor'] } }),
      update: policy.belongsTo('org_id', { ...through, where: { role: 'admin' } }),
      delete: policy.none(),
    },
  }),
  reports: table({
    columns: { id: 'uuid', kind: 'text' },
    primaryKey: 'id',
    policies: { select: policy.isAuthenticated(), insert: policy.hasRole('admin') },
  }),
  feedback: table({
    columns: { id: 'uuid', body: 'text', email: 'text?' },
    primaryKey: 'id',
    policies: { select: policy.custom("email = lower((SELECT auth.jwt()) ->> 'email')"), insert: policy.public() },
  }),
  leads: table({
    columns: { id: 'uuid', status: 'text' },
    primaryKey: 'id',
    policies: { select: policy.custom("status = 'open'"), insert: policy.custom('true'), update: policy.all([policy.public(), policy.custom("status = 'open'")]) },
  }),
  drafts: table({
    columns: { id: 'uuid', owner_id: 'uuid', archived: 'boolean' },
    primaryKey: 'id',
    policies: { select: policy.all([owner, policy.custom('archived = false')]), insert: owner, update: owner, delete: owner },
  }),
  pages: table({
    columns: { id: 'uuid', owner_id: 'uuid', published: 'boolean' },
    primaryKey: 'id',
    policies: {
      select: policy.public(),
      insert: policy.matchesField('owner_id', 'auth.uid()'),
      update: policy.withCheck(owner, policy.custom('published = false'), { mode: 'replace' }),
    },
  }),
  prices: table({
    columns: { id: 'uuid', owner_id: 'uuid', name: 'text', price: 'int', approved: 'boolean', updated_at: 'timestamptz?' },
    primaryKey: 'id',
    triggers: [trigger.updatedAt('updated_at'), trigger.lockColumns({ columns: ['price'], unless: 'OLD.approved = false' })],
    policies: { all: owner },
  }),
  items: table({
    columns: { id: 'uuid', owner_id: 'uuid', name: 'text', price: 'int' },
    primaryKey: 'id',
    triggers: [trigger.lockColumns({ except: ['name'] })],
    policies: { all: owner },
  }),
  gated: table({
    columns: { id: 'uuid', owner_id: 'uuid', org_id: 'uuid' },
    primaryKey: 'id',
    policies: { select: policy.any([owner, policy.custom('EXISTS (SELECT 1 FROM members m WHERE m.org_id = gated.org_id)')]) },
  }),
  vault: table({ columns: { id: 'uuid', secret: 'text' }, primaryKey: 'id' }),
  open_log: table({ columns: { id: 'uuid', msg: 'text' }, primaryKey: 'id', enableRLS: false }),
});

const rows = {
  members: [
    { org_id: ORG, user_id: ALICE.id, role: 'admin' },
    { org_id: ORG, user_id: BOB.id, role: 'viewer' },
  ],
  profiles: [{ id: ALICE.id, org_id: ORG }, { id: BOB.id, org_id: null }],
};
const sim = createAccessSimulator(schema, { rows });
const outcome = (v: AccessVerdict) => (v.outcome === 'deny' ? `deny:${v.denial}` : v.outcome);

describe('enableRLS: false together with policies', () => {
  // validate rejects it (RLS_DISABLED_WITH_POLICIES). Passed directly, the generator still turns
  // RLS on and writes the policies, so the simulator must evaluate them, not report an open table.
  it('is evaluated as the generated SQL enforces it', () => {
    const odd = defineSchema({
      t: table({ columns: { id: 'uuid', owner_id: 'uuid' }, primaryKey: 'id', enableRLS: false, policies: { select: policy.isOwner('owner_id') } }),
    });
    const sql = new SupabaseAdapter().generatePolicies(odd).map((f) => f.content).join('\n');
    expect(sql).toMatch(/ENABLE ROW LEVEL SECURITY/);
    const odds = createAccessSimulator(odd, {});
    expect(outcome(odds.check(BOB, { op: 'select', table: 't', row: { owner_id: ALICE.id } }))).toBe('deny:no_rows');
    expect(outcome(odds.check(ALICE, { op: 'select', table: 't', row: { owner_id: ALICE.id } }))).toBe('allow');
  });
});

describe('reads', () => {
  it('evaluates USING against the row', () => {
    const mine = { owner_id: ALICE.id, is_public: false };
    expect(outcome(sim.check(ALICE, { op: 'select', table: 'notes', row: mine }))).toBe('allow');
    expect(outcome(sim.check(BOB, { op: 'select', table: 'notes', row: mine }))).toBe('deny:no_rows');
    expect(outcome(sim.check(BOB, { op: 'select', table: 'notes', row: { ...mine, is_public: true } }))).toBe('allow');
  });

  it('grants a select policy TO public only when a branch can pass without a user', () => {
    // any([isOwner, custom]) is readable by anon through the custom branch...
    expect(outcome(sim.check(null, { op: 'select', table: 'notes', row: { owner_id: ALICE.id, is_public: true } }))).toBe('allow');
    expect(outcome(sim.check(null, { op: 'select', table: 'notes', row: { owner_id: ALICE.id, is_public: false } }))).toBe('deny:no_rows');
    // ...isAuthenticated() is TO authenticated: anon has no policy at all.
    const anon = sim.check(null, { op: 'select', table: 'reports', row: { kind: 'a' } });
    expect(outcome(anon)).toBe('deny:no_rows');
    expect(anon.reason).toMatch(/granted TO authenticated/);
    expect(outcome(sim.check(BOB, { op: 'select', table: 'reports', row: { kind: 'a' } }))).toBe('allow');
  });

  it('resolves membership from the rows that exist', () => {
    expect(outcome(sim.check(BOB, { op: 'select', table: 'docs', row: { org_id: ORG } }))).toBe('allow');
    expect(outcome(sim.check(BOB, { op: 'select', table: 'docs', row: { org_id: OTHER_ORG } }))).toBe('deny:no_rows');
    expect(outcome(sim.check(ADMIN, { op: 'select', table: 'docs', row: { org_id: ORG } }))).toBe('deny:no_rows');
    expect(outcome(sim.check(null, { op: 'select', table: 'docs', row: { org_id: ORG } }))).toBe('deny:no_rows');
    // Without rows for the membership table nobody is a member.
    const empty = simulateAccess(schema, ALICE, { op: 'select', table: 'docs', row: { org_id: ORG } });
    expect(outcome(empty)).toBe('deny:no_rows');
    expect(empty.reason).toMatch(/no rows given for members/);
  });

  it('resolves belongsTo without through from profiles, and sharesTenant', () => {
    expect(outcome(sim.check(ALICE, { op: 'select', table: 'legacy', row: { org_id: ORG } }))).toBe('allow');
    expect(outcome(sim.check(BOB, { op: 'select', table: 'legacy', row: { org_id: ORG } }))).toBe('deny:no_rows');
    expect(outcome(sim.check(ALICE, { op: 'select', table: 'legacy', row: { org_id: null } }))).toBe('deny:no_rows');
    expect(outcome(sim.check(BOB, { op: 'select', table: 'profiles', row: { id: ALICE.id } }))).toBe('allow');
    expect(outcome(sim.check(ADMIN, { op: 'select', table: 'profiles', row: { id: ALICE.id } }))).toBe('deny:no_rows');
    expect(outcome(sim.check(ADMIN, { op: 'select', table: 'profiles', row: { id: ADMIN.id } }))).toBe('allow');
  });

  it('reads JWT claims in custom SQL and hasRole', () => {
    expect(outcome(sim.check(ALICE, { op: 'select', table: 'feedback', row: { email: 'alice@x.dev' } }))).toBe('allow');
    expect(outcome(sim.check({ ...ALICE, email: 'Alice@X.dev' }, { op: 'select', table: 'feedback', row: { email: 'alice@x.dev' } }))).toBe('allow');
    expect(outcome(sim.check(BOB, { op: 'select', table: 'feedback', row: { email: 'alice@x.dev' } }))).toBe('deny:no_rows');
    expect(outcome(sim.check(ADMIN, { op: 'insert', table: 'reports', row: { kind: 'a' } }))).toBe('allow');
    expect(outcome(sim.check(ALICE, { op: 'insert', table: 'reports', row: { kind: 'a' } }))).toBe('deny:error');
    expect(outcome(sim.check({ ...ALICE, claims: { app_metadata: { role: 'admin' } } }, { op: 'insert', table: 'reports', row: { kind: 'a' } }))).toBe('allow');
  });

  it('denies everything on a table without policies and nothing on a table with RLS off', () => {
    for (const user of [null, ALICE]) {
      expect(outcome(sim.check(user, { op: 'select', table: 'vault', row: { secret: 's' } }))).toBe('deny:no_rows');
      expect(outcome(sim.check(user, { op: 'insert', table: 'vault', row: { secret: 's' } }))).toBe('deny:error');
      expect(outcome(sim.check(user, { op: 'select', table: 'open_log', row: { msg: 'm' } }))).toBe('allow');
      expect(outcome(sim.check(user, { op: 'delete', table: 'open_log', row: { msg: 'm' } }))).toBe('allow');
    }
    expect(sim.check(null, { op: 'select', table: 'vault' }).reason).toMatch(/no policies/);
    expect(sim.check(null, { op: 'delete', table: 'open_log' }).reason).toMatch(/RLS is off/);
    // An operation left out of `policies` is denied.
    expect(outcome(sim.check(ALICE, { op: 'delete', table: 'pages', row: { owner_id: ALICE.id } }))).toBe('deny:no_rows');
  });
});

describe('writes', () => {
  it('checks the inserted row with WITH CHECK', () => {
    expect(outcome(sim.check(ALICE, { op: 'insert', table: 'notes', row: { owner_id: ALICE.id } }))).toBe('allow');
    expect(outcome(sim.check(BOB, { op: 'insert', table: 'notes', row: { owner_id: ALICE.id } }))).toBe('deny:error');
    expect(outcome(sim.check(ALICE, { op: 'insert', table: 'pages', row: { owner_id: ALICE.id } }))).toBe('allow');
    expect(outcome(sim.check(ALICE, { op: 'insert', table: 'pages', row: { owner_id: BOB.id } }))).toBe('deny:error');
  });

  it('opens a write to anon only for an explicit policy.public()', () => {
    expect(outcome(sim.check(null, { op: 'insert', table: 'feedback', row: { body: 'b' } }))).toBe('allow');
    // custom('true') would pass for anyone, but a write policy without public() is TO authenticated.
    const lead = sim.check(null, { op: 'insert', table: 'leads', row: { status: 'open' } });
    expect(outcome(lead)).toBe('deny:error');
    expect(lead.reason).toMatch(/granted TO authenticated/);
    expect(outcome(sim.check(ALICE, { op: 'insert', table: 'leads', row: { status: 'open' } }))).toBe('allow');
    expect(outcome(sim.check(null, { op: 'update', table: 'leads', row: { status: 'open' }, changes: {} }))).toBe('allow');
  });

  it('applies the SELECT policy to an insert that reads the row back', () => {
    const row = { body: 'b', email: 'someone@else.dev' };
    expect(outcome(sim.check(null, { op: 'insert', table: 'feedback', row }))).toBe('allow');
    const back = sim.check(null, { op: 'insert', table: 'feedback', row, returning: true });
    expect(outcome(back)).toBe('deny:error');
    expect(back.reason).toMatch(/select USING on the new row \(RETURNING\)/);
  });

  it('judges an update on the existing row (USING) and on the written row (WITH CHECK)', () => {
    const row = { owner_id: ALICE.id, is_public: false, status: 'draft', locked: false, deleted_at: null };
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'notes', row, changes: { status: 'published' } }))).toBe('allow');
    // Not the owner: the row is not targeted at all (zero rows, no error).
    expect(outcome(sim.check(BOB, { op: 'update', table: 'notes', row, changes: { status: 'published' } }))).toBe('deny:no_rows');
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'notes', row: { ...row, locked: true }, changes: { status: 'published' } }))).toBe('deny:no_rows');
    // The written row fails WITH CHECK: an error.
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'notes', row, changes: { status: 'weird' } }))).toBe('deny:error');
    // withCheck keeps `using` in WITH CHECK by default: ownership cannot be written away...
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'notes', row, changes: { owner_id: BOB.id } }))).toBe('deny:error');
    // ...unless mode: 'replace' says the written row only has to pass `check`.
    const page = { owner_id: ALICE.id, published: false };
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'pages', row: page, changes: { owner_id: BOB.id } }))).toBe('allow');
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'pages', row: page, changes: { published: true } }))).toBe('deny:error');
  });

  it('applies the SELECT policy to the rows an update or delete touches', () => {
    // The owner may update, but the written row must stay visible to them.
    const draft = { owner_id: ALICE.id, archived: false };
    const archive = sim.check(ALICE, { op: 'update', table: 'drafts', row: draft, changes: { archived: true } });
    expect(outcome(archive)).toBe('deny:error');
    expect(archive.reason).toMatch(/select USING on the written row/);
    // A row the SELECT policy hides cannot be updated or deleted, whatever their own policies say.
    const archived = { owner_id: ALICE.id, archived: true };
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'drafts', row: archived, changes: {} }))).toBe('deny:no_rows');
    expect(outcome(sim.check(ALICE, { op: 'delete', table: 'drafts', row: archived }))).toBe('deny:no_rows');
    expect(outcome(sim.check(ALICE, { op: 'delete', table: 'drafts', row: draft }))).toBe('allow');
  });

  it('keeps the definePermissions write pins', () => {
    const permissions = definePermissions({
      roles: ['member'],
      tenant: { table: 'members', userColumn: 'user_id', tenantColumn: 'org_id', roleColumn: 'role' },
      resources: { tasks: { ownerColumn: 'user_id', tenantColumn: 'org_id', read: { scope: 'tenant' }, create: '*', update: 'own', delete: 'own' } },
    });
    const pinned = defineSchema({
      members: table({ columns: { id: 'uuid', org_id: 'uuid', user_id: 'uuid', role: 'text' }, primaryKey: 'id' }),
      tasks: table({ columns: { id: 'uuid', org_id: 'uuid', user_id: 'uuid' }, primaryKey: 'id', policies: permissions.policiesFor('tasks') }),
    });
    const s = createAccessSimulator(pinned, { rows });
    expect(outcome(s.check(ALICE, { op: 'insert', table: 'tasks', row: { org_id: ORG, user_id: ALICE.id } }))).toBe('allow');
    expect(outcome(s.check(ALICE, { op: 'insert', table: 'tasks', row: { org_id: ORG, user_id: BOB.id } }))).toBe('deny:error');
    expect(outcome(s.check(ALICE, { op: 'insert', table: 'tasks', row: { org_id: OTHER_ORG, user_id: ALICE.id } }))).toBe('deny:error');
    const task = { org_id: ORG, user_id: ALICE.id };
    expect(outcome(s.check(ALICE, { op: 'update', table: 'tasks', row: task, changes: { org_id: OTHER_ORG } }))).toBe('deny:error');
  });
});

describe('write guards', () => {
  it('lets only DELETE set the soft-delete column', () => {
    const row = { owner_id: ALICE.id, is_public: false, status: 'draft', locked: false, deleted_at: null };
    const guard = sim.check(ALICE, { op: 'update', table: 'notes', row, changes: { deleted_at: '2026-01-01T00:00:00Z' } });
    expect(outcome(guard)).toBe('deny:error');
    expect(guard.reason).toMatch(/can only be set by DELETE/);
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'notes', row, changes: { deleted_at: null } }))).toBe('allow');
    const del = sim.check(ALICE, { op: 'delete', table: 'notes', row });
    expect(outcome(del)).toBe('allow');
    expect(del.notes.join(' ')).toMatch(/soft delete: the row is kept with deleted_at set/);
    expect(outcome(sim.check(BOB, { op: 'delete', table: 'notes', row }))).toBe('deny:no_rows');
  });

  it('applies trigger.lockColumns', () => {
    const doc = { org_id: ORG, author_id: BOB.id, title: 't' };
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'docs', row: doc, changes: { title: 'x' } }))).toBe('allow');
    const moved = sim.check(ALICE, { op: 'update', table: 'docs', row: doc, changes: { org_id: OTHER_ORG } });
    expect(outcome(moved)).toBe('deny:error');
    expect(moved.reason).toMatch(/docs\.org_id cannot be changed \(lockColumns\)/);
    // Setting a locked column to the value it already has is not a change.
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'docs', row: doc, changes: { org_id: ORG } }))).toBe('allow');
    // `except`: every other column is locked.
    const item = { owner_id: ALICE.id, name: 'n', price: 10 };
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'items', row: item, changes: { name: 'z' } }))).toBe('allow');
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'items', row: item, changes: { name: 'z', price: 11 } }))).toBe('deny:error');
  });

  it('honours lockColumns unless, and never locks a column trigger.updatedAt manages', () => {
    const open = { owner_id: ALICE.id, name: 'n', price: 10, approved: false };
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'prices', row: open, changes: { price: 11 } }))).toBe('allow');
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'prices', row: { ...open, approved: true }, changes: { price: 11 } }))).toBe('deny:error');
    expect(outcome(sim.check(ALICE, { op: 'update', table: 'prices', row: { ...open, approved: true }, changes: { name: 'z' } }))).toBe('allow');
  });

  it('notes the triggers it does not run on an allowed write', () => {
    const verdict = sim.check(ALICE, { op: 'insert', table: 'docs', row: { org_id: ORG, author_id: ALICE.id, title: 't' } });
    expect(outcome(verdict)).toBe('allow');
    expect(verdict.notes).toEqual(['not simulated, and able to reject this insert: sameTenant(org_id)']);
    // Nothing to add on a denial or on a read.
    expect(sim.check(BOB, { op: 'insert', table: 'docs', row: { org_id: ORG, author_id: BOB.id, title: 't' } }).notes).toEqual([]);
    expect(sim.check(ALICE, { op: 'select', table: 'docs', row: { org_id: ORG } }).notes).toEqual([]);
  });
});

describe('triggers that rewrite the row', () => {
  it('says so on any insert or update a custom BEFORE trigger precedes, allowed or denied', () => {
    const stamped = defineSchema({
      posts: table({
        columns: { id: 'uuid', owner_id: 'uuid' },
        primaryKey: 'id',
        triggers: [trigger.custom({ name: 'stamp_owner', events: ['before_insert'], functionBody: 'NEW.owner_id := (SELECT auth.uid()); RETURN NEW;' })],
        policies: { all: owner },
      }),
    });
    const s = createAccessSimulator(stamped);
    const note = 'custom trigger stamp_owner runs before this insert and can change the written row: the simulation checks the row as sent';
    const denied = s.check(ALICE, { op: 'insert', table: 'posts', row: { owner_id: BOB.id } });
    expect(outcome(denied)).toBe('deny:error');
    expect(denied.notes).toEqual([note]);
    expect(s.check(ALICE, { op: 'insert', table: 'posts', row: { owner_id: ALICE.id } }).notes).toEqual([
      note,
      'not simulated, and able to reject this insert: custom trigger stamp_owner',
    ]);
    // Not an insert: the trigger does not fire.
    expect(s.check(ALICE, { op: 'update', table: 'posts', row: { owner_id: ALICE.id }, changes: {} }).notes).toEqual([]);
  });
});

describe('undecided: never a guess', () => {
  it('does not decide a rule whose column the row leaves out', () => {
    const verdict = sim.check(BOB, { op: 'select', table: 'notes', row: { owner_id: ALICE.id } });
    expect(verdict.outcome).toBe('undecided');
    expect(verdict.denial).toBeUndefined();
    expect(verdict.reason).toMatch(/column is_public is not set in the row/);
    // The branch that is already true decides: the missing column cannot change it.
    expect(sim.check(ALICE, { op: 'select', table: 'notes', row: { owner_id: ALICE.id } }).outcome).toBe('allow');
    // SQL NULL is a value, not a missing column.
    expect(outcome(sim.check(BOB, { op: 'select', table: 'notes', row: { owner_id: ALICE.id, is_public: null } }))).toBe('deny:no_rows');
  });

  it('does not decide SQL outside the subset, unless another branch already decides', () => {
    const verdict = sim.check(BOB, { op: 'select', table: 'gated', row: { owner_id: ALICE.id, org_id: ORG } });
    expect(verdict.outcome).toBe('undecided');
    expect(verdict.reason).toMatch(/SQL the simulation does not evaluate/);
    expect(sim.check(ALICE, { op: 'select', table: 'gated', row: { owner_id: ALICE.id, org_id: ORG } }).outcome).toBe('allow');
  });

  it('does not decide a locked column whose old value is unknown', () => {
    const verdict = sim.check(ALICE, { op: 'update', table: 'docs', row: { author_id: BOB.id, title: 't' }, changes: { org_id: ORG } });
    expect(verdict.outcome).toBe('undecided');
    expect(verdict.reason).toMatch(/org_id is not set/);
  });

  it('does not decide a membership row that leaves a needed column out', () => {
    const partial = createAccessSimulator(schema, { rows: { members: [{ org_id: ORG, user_id: ALICE.id }] } });
    expect(partial.check(ALICE, { op: 'select', table: 'docs', row: { org_id: ORG } }).outcome).toBe('allow');
    const verdict = partial.check(ALICE, { op: 'insert', table: 'docs', row: { org_id: ORG, author_id: ALICE.id, title: 't' } });
    expect(verdict.outcome).toBe('undecided');
    expect(verdict.reason).toMatch(/column role is not set in a members row/);
  });
});

describe('explanations', () => {
  it('names the rule that decided, and lists every clause', () => {
    const verdict = sim.check(BOB, { op: 'select', table: 'notes', row: { owner_id: ALICE.id, is_public: false } });
    expect(verdict.reason).toBe(
      `select USING is false: isOwner('owner_id'): owner_id is ${ALICE.id}, auth.uid() is ${BOB.id}; custom("is_public = true")`,
    );
    expect(renderChecks(verdict)).toEqual([
      'select USING → false',
      '  any → false',
      `    isOwner('owner_id') → false (owner_id is ${ALICE.id}, auth.uid() is ${BOB.id})`,
      '    custom("is_public = true") → false',
    ]);
    const update = sim.check(ALICE, { op: 'update', table: 'docs', row: { org_id: ORG, author_id: BOB.id, title: 't' }, changes: { title: 'x' } });
    expect(update.checks.map((c) => [c.name, c.result])).toEqual([
      ['select USING on the existing row', true],
      ['update USING on the existing row', true],
      ['update WITH CHECK on the written row', true],
      ['select USING on the written row', true],
    ]);
  });

  it('throws on a table that is not in the schema', () => {
    expect(() => sim.check(ALICE, { op: 'select', table: 'nope' })).toThrow(/table "nope" is not in the schema/);
  });
});

describe('examples/saas-teams access tests', () => {
  it('pass, with nothing undecided', () => {
    const report = runAccessTests(saasTeams, saasTeamsAccess);
    expect(report.results.filter((r) => !r.pass).map((r) => `${r.name}: ${r.reason}`)).toEqual([]);
    expect(report.summary.total).toBeGreaterThan(40);
    expect(report.summary).toMatchObject({ failed: 0, undecided: 0 });
  });
});
