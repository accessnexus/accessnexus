// Differential test of the access simulator: every scenario is answered twice, by
// `simulateAccess` (no database) and by a real Supabase Postgres running the SQL the
// adapter generates for the same schema, and the two answers must be identical (outcome
// and, for a denial, whether Postgres raises 42501 or silently touches zero rows).
// Skipped unless ACCESSNEXUS_TEST_DB_URL is set (`npx accessnexus test-db up`).
// The tests DROP every table in the public schema of that database.

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SupabaseAdapter } from '../adapters/supabase/adapter.js';
import { checkSchema } from '../cli/schema-check.js';
import { defineSchema, policy, table, trigger } from '../index.js';
import { jwtClaims, simulateAccess, type AccessRequest, type AccessUser } from '../simulate/index.js';

const DB_URL = process.env.ACCESSNEXUS_TEST_DB_URL;

type Row = Record<string, unknown>;

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ALICE: AccessUser = { id: uid(1), email: 'alice@x.dev' }; // admin of ORG1
const BOB: AccessUser = { id: uid(2), email: 'bob@x.dev' }; // editor of ORG1, viewer of ORG2
const CAROL: AccessUser = { id: uid(3), email: 'carol@x.dev', appRole: 'admin' }; // admin of ORG2
const DAVE: AccessUser = { id: uid(4), email: 'Dave@X.dev', appRole: 'staff' }; // no membership
const ACTORS: Array<[string, AccessUser | null]> = [['anon', null], ['alice', ALICE], ['bob', BOB], ['carol', CAROL], ['dave', DAVE]];

const ORG1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const ORG2 = 'bbbbbbbb-0000-4000-8000-000000000002';
const ORG3 = 'cccccccc-0000-4000-8000-000000000003'; // nobody belongs

const through = { table: 'members', foreignKey: 'org_id', localKey: 'user_id' };
const membership = { table: 'members', userColumn: 'user_id', tenantColumn: 'org_id' };
const owner = policy.isOwner('owner_id');

const schema = defineSchema({
  members: table({
    columns: { id: 'uuid', org_id: 'uuid', user_id: 'uuid', role: 'text' },
    primaryKey: 'id',
    policies: {
      select: policy.any([policy.belongsTo('org_id', through), policy.isOwner('user_id')]),
      insert: policy.none(),
      update: policy.none(),
      delete: policy.none(),
    },
  }),
  profiles: table({
    columns: { id: 'uuid', org_id: 'uuid?', name: 'text' },
    primaryKey: 'id',
    policies: {
      select: policy.any([policy.isOwner('id'), policy.sharesTenant('id', membership)]),
      insert: policy.none(),
      update: policy.none(),
      delete: policy.none(),
    },
  }),
  legacy: table({
    columns: { id: 'uuid', org_id: 'uuid?', title: 'text' },
    primaryKey: 'id',
    policies: { select: policy.belongsTo('org_id') },
  }),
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
    triggers: [trigger.lockColumns({ columns: ['org_id', 'author_id'] })],
    policies: {
      select: policy.belongsTo('org_id', through),
      insert: policy.withCheck(policy.belongsTo('org_id', { ...through, where: { role: ['admin', 'editor'] } }), policy.isOwner('author_id')),
      update: policy.belongsTo('org_id', { ...through, where: { role: 'admin' } }),
      delete: policy.any([
        policy.belongsTo('org_id', { ...through, where: { role: 'admin' } }),
        policy.all([policy.isOwner('author_id'), policy.belongsTo('org_id', { ...through, where: { role: ['editor'] } })]),
      ]),
    },
  }),
  reports: table({
    columns: { id: 'uuid', kind: 'text' },
    primaryKey: 'id',
    policies: {
      select: policy.isAuthenticated(),
      insert: policy.hasRole('admin'),
      update: policy.any([policy.hasRole('admin'), policy.hasRole('staff')]),
      delete: policy.none(),
    },
  }),
  feedback: table({
    columns: { id: 'uuid', body: 'text', email: 'text?' },
    primaryKey: 'id',
    policies: {
      select: policy.custom("email = lower((SELECT auth.jwt()) ->> 'email')"),
      insert: policy.public(),
    },
  }),
  pages: table({
    columns: { id: 'uuid', slug: 'text', published: 'boolean', owner_id: 'uuid' },
    primaryKey: 'id',
    policies: {
      select: policy.public(),
      insert: policy.all([policy.isAuthenticated(), policy.matchesField('owner_id', 'auth.uid()')]),
      update: policy.withCheck(owner, policy.custom('published = false'), { mode: 'replace' }),
      delete: policy.matchesField('auth.uid()', 'owner_id'),
    },
  }),
  drafts: table({
    columns: { id: 'uuid', owner_id: 'uuid', archived: 'boolean', body: 'text' },
    primaryKey: 'id',
    policies: {
      select: policy.all([owner, policy.custom('archived = false')]),
      insert: owner,
      update: owner,
      delete: owner,
    },
  }),
  vault: table({ columns: { id: 'uuid', secret: 'text' }, primaryKey: 'id' }),
  open_log: table({ columns: { id: 'uuid', msg: 'text' }, primaryKey: 'id', enableRLS: false }),
  leads: table({
    columns: { id: 'uuid', status: 'text', owner_id: 'uuid?' },
    primaryKey: 'id',
    policies: {
      select: policy.custom("status = 'open'"),
      insert: policy.custom('true'),
      update: policy.all([policy.public(), policy.custom("status = 'open'")]),
      delete: policy.any([policy.public(), owner]),
    },
  }),
  items: table({
    columns: { id: 'uuid', owner_id: 'uuid', name: 'text', price: 'int', approved: 'boolean' },
    primaryKey: 'id',
    triggers: [trigger.lockColumns({ except: ['name'] })],
    policies: { all: owner },
  }),
  prices: table({
    columns: { id: 'uuid', owner_id: 'uuid', price: 'int', approved: 'boolean' },
    primaryKey: 'id',
    triggers: [trigger.lockColumns({ columns: ['price'], unless: 'OLD.approved = false' })],
    policies: { all: owner },
  }),
  scores: table({
    columns: { id: 'uuid', score: 'int', tag: 'text?' },
    primaryKey: 'id',
    policies: {
      select: policy.custom('score >= 10 AND tag IS NOT NULL'),
      insert: policy.custom("score < 100 AND (tag IS NULL OR tag <> 'x')"),
      update: policy.custom("NOT (score = 5) AND tag IS DISTINCT FROM 'locked'"),
      delete: policy.custom("(SELECT auth.role()) = 'authenticated' AND coalesce(tag, 'none') = 'none'"),
    },
  }),
});

const MEMBERS: Row[] = [
  { id: randomUUID(), org_id: ORG1, user_id: ALICE.id, role: 'admin' },
  { id: randomUUID(), org_id: ORG1, user_id: BOB.id, role: 'editor' },
  { id: randomUUID(), org_id: ORG2, user_id: BOB.id, role: 'viewer' },
  { id: randomUUID(), org_id: ORG2, user_id: CAROL.id, role: 'admin' },
];
const PROFILES: Row[] = [
  { id: ALICE.id, org_id: ORG1, name: 'alice' },
  { id: BOB.id, org_id: ORG1, name: 'bob' },
  { id: CAROL.id, org_id: ORG2, name: 'carol' },
  { id: DAVE.id, org_id: null, name: 'dave' },
];
const WORLD = { rows: { members: MEMBERS, profiles: PROFILES } };

interface TableCases {
  /** Rows targeted by select / update / delete (inserted as the superuser first) and inserted by the insert scenarios. */
  rows: Row[];
  /** `changes` of the update scenarios. */
  changes: Array<Row | ((row: Row) => Row)>;
  /** The rows already exist as fixtures (lookup tables): target them by id, never insert a copy. */
  existing?: boolean;
}

const CASES: Record<keyof typeof schema, TableCases> = {
  members: { rows: MEMBERS, changes: [{}, { role: 'admin' }], existing: true },
  profiles: { rows: PROFILES, changes: [{}, { name: 'x' }], existing: true },
  legacy: {
    rows: [{ org_id: ORG1, title: 't' }, { org_id: ORG2, title: 't' }, { org_id: null, title: 't' }],
    changes: [{}],
  },
  notes: {
    rows: [
      { owner_id: ALICE.id, is_public: false, status: 'draft', locked: false, deleted_at: null },
      { owner_id: ALICE.id, is_public: true, status: 'published', locked: true, deleted_at: null },
      { owner_id: BOB.id, is_public: false, status: 'archived', locked: false, deleted_at: null },
      { owner_id: null, is_public: true, status: 'draft', locked: false, deleted_at: null },
    ],
    changes: [{}, { status: 'published' }, { status: 'weird' }, { owner_id: BOB.id }, { locked: true }, { is_public: false }, { deleted_at: '2026-01-01T00:00:00Z' }, { deleted_at: null }],
  },
  docs: {
    rows: [
      { org_id: ORG1, author_id: ALICE.id, title: 't' },
      { org_id: ORG1, author_id: BOB.id, title: 't' },
      { org_id: ORG2, author_id: CAROL.id, title: 't' },
      { org_id: ORG2, author_id: BOB.id, title: 't' },
      { org_id: ORG3, author_id: DAVE.id, title: 't' },
    ],
    changes: [{}, { title: 'x' }, { org_id: ORG2 }, { author_id: DAVE.id }, (row) => ({ org_id: row.org_id, title: 'same org' })],
  },
  reports: { rows: [{ kind: 'a' }], changes: [{}, { kind: 'b' }] },
  feedback: {
    rows: [{ body: 'b', email: 'carol@x.dev' }, { body: 'b', email: 'dave@x.dev' }, { body: 'b', email: null }],
    changes: [{}],
  },
  pages: {
    rows: [{ slug: 'a', published: false, owner_id: ALICE.id }, { slug: 'b', published: true, owner_id: BOB.id }],
    changes: [{}, { published: true }, { published: false }, { owner_id: DAVE.id, published: false }],
  },
  drafts: {
    rows: [{ owner_id: ALICE.id, archived: false, body: 'b' }, { owner_id: ALICE.id, archived: true, body: 'b' }, { owner_id: BOB.id, archived: false, body: 'b' }],
    changes: [{}, { archived: true }, { archived: false }, { body: 'x' }, { owner_id: BOB.id }],
  },
  vault: { rows: [{ secret: 's' }], changes: [{}] },
  open_log: { rows: [{ msg: 'm' }], changes: [{}, { msg: 'x' }] },
  leads: {
    rows: [{ status: 'open', owner_id: ALICE.id }, { status: 'closed', owner_id: null }, { status: 'closed', owner_id: BOB.id }],
    changes: [{}, { status: 'closed' }, { status: 'open' }],
  },
  items: {
    rows: [{ owner_id: ALICE.id, name: 'n', price: 10, approved: false }],
    changes: [{}, { name: 'z' }, { price: 11 }, { price: 10 }, { approved: true, name: 'q' }],
  },
  prices: {
    rows: [{ owner_id: ALICE.id, price: 10, approved: false }, { owner_id: ALICE.id, price: 10, approved: true }],
    changes: [{ price: 11 }, { price: 10 }, { approved: true, price: 12 }, { approved: false }],
  },
  scores: {
    rows: [{ score: 5, tag: null }, { score: 10, tag: 'a' }, { score: 50, tag: 'x' }, { score: 150, tag: 'locked' }, { score: 99, tag: 'none' }],
    changes: [{}, { score: 5 }, { score: 6 }, { tag: 'locked' }, { tag: null }],
  },
};

interface Scenario {
  label: string;
  user: AccessUser | null;
  request: AccessRequest & { row: Row };
  /** The target row is a fixture: do not insert it. */
  existing: boolean;
}

function scenarios(): Scenario[] {
  const out: Scenario[] = [];
  for (const [tableName, cases] of Object.entries(CASES)) {
    cases.rows.forEach((base, r) => {
      for (const [actor, user] of ACTORS) {
        const existing = cases.existing === true;
        const target = () => (existing ? base : { ...base, id: randomUUID() });
        const push = (what: string, request: Omit<AccessRequest, 'table'> & { row: Row }) =>
          out.push({ label: `${actor} ${what} ${tableName}#${r}`, user, request: { ...request, table: tableName }, existing: existing && request.op !== 'insert' });
        push('select', { op: 'select', row: target() });
        push('delete', { op: 'delete', row: target() });
        push('insert', { op: 'insert', row: { ...base, id: randomUUID() } });
        push('insert+returning', { op: 'insert', row: { ...base, id: randomUUID() }, returning: true });
        cases.changes.forEach((change, c) => {
          const row = target();
          push(`update(${c})`, { op: 'update', row, changes: typeof change === 'function' ? change(row) : change });
        });
      }
    });
  }
  return out;
}

type Answer = { outcome: 'allow' | 'deny' | 'undecided'; denial?: 'error' | 'no_rows' };

describe.skipIf(!DB_URL)('access simulator agrees with a real Postgres', () => {
  let admin: any;

  /** Ask the database: insert the target as the superuser, act as the API user, roll everything back. */
  async function real(scenario: Scenario): Promise<Answer | string> {
    const { request, user } = scenario;
    const { table: tableName, row } = request;
    const insert = (target: Row, returning = false) => {
      const cols = Object.keys(target);
      return {
        sql: `INSERT INTO public.${tableName} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})${returning ? ' RETURNING *' : ''}`,
        params: cols.map((c) => target[c]),
      };
    };
    await admin.query('BEGIN');
    try {
      if (request.op !== 'insert' && !scenario.existing) {
        const seed = insert(row);
        await admin.query(seed.sql, seed.params);
      }
      await admin.query(`SET LOCAL ROLE ${user ? 'authenticated' : 'anon'}`);
      await admin.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [
        JSON.stringify(jwtClaims(user)),
        user?.id ?? '',
      ]);
      let statement: { sql: string; params: unknown[] };
      if (request.op === 'select') statement = { sql: `SELECT id FROM public.${tableName} WHERE id = $1`, params: [row.id] };
      else if (request.op === 'delete') statement = { sql: `DELETE FROM public.${tableName} WHERE id = $1`, params: [row.id] };
      else if (request.op === 'insert') statement = insert(row, request.returning === true);
      else {
        const cols = Object.keys(request.changes ?? {});
        const set = cols.length > 0 ? cols.map((c, i) => `${c} = $${i + 2}`).join(', ') : 'id = id';
        statement = { sql: `UPDATE public.${tableName} SET ${set} WHERE id = $1`, params: [row.id, ...cols.map((c) => request.changes![c])] };
      }
      await admin.query('SAVEPOINT attempt');
      let count: number;
      try {
        count = (await admin.query(statement.sql, statement.params)).rowCount ?? 0;
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code !== '42501') return `unexpected error ${code}: ${(err as Error).message}`;
        return { outcome: 'deny', denial: 'error' };
      }
      if (request.op === 'insert') return { outcome: 'allow' };
      if (request.op === 'delete' && schema[tableName as keyof typeof schema].softDelete) {
        // A soft delete cancels the DELETE (0 rows) after marking the row: look at the row itself.
        await admin.query('RESET ROLE');
        const marked = await admin.query(`SELECT 1 FROM public.${tableName} WHERE id = $1 AND deleted_at IS NOT NULL`, [row.id]);
        count = marked.rowCount ?? 0;
      }
      return count > 0 ? { outcome: 'allow' } : { outcome: 'deny', denial: 'no_rows' };
    } finally {
      await admin.query('ROLLBACK');
    }
  }

  beforeAll(async () => {
    let pg: any = await import('pg');
    pg = pg.default ?? pg;
    admin = new pg.Client({ connectionString: DB_URL });
    await admin.connect();
    await admin.query('SELECT pg_advisory_lock(727274)');
    await admin.query(`
      DO $$ DECLARE r record; BEGIN
        FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
          EXECUTE format('DROP TABLE IF EXISTS public.%I CASCADE', r.tablename);
        END LOOP;
      END $$;`);
    expect(checkSchema(schema).filter((issue) => issue.severity === 'error')).toEqual([]);
    const adapter = new SupabaseAdapter({ deterministic: true });
    for (const file of [...adapter.generateMigrations(schema), ...adapter.generatePolicies(schema), ...adapter.generateTriggers(schema)]) {
      await admin.query(file.content);
    }
    for (const [tableName, list] of Object.entries(WORLD.rows)) {
      for (const row of list) {
        const cols = Object.keys(row);
        await admin.query(`INSERT INTO public.${tableName} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, cols.map((c) => row[c]));
      }
    }
  }, 120_000);

  afterAll(async () => {
    await admin?.end();
  });

  it('gives the same answer as Postgres for every scenario', async () => {
    const all = scenarios();
    const mismatches: string[] = [];
    const tally = { allow: 0, 'deny:error': 0, 'deny:no_rows': 0 };
    for (const scenario of all) {
      const verdict = simulateAccess(schema, scenario.user, scenario.request, WORLD);
      const simulated: Answer = { outcome: verdict.outcome, ...(verdict.denial ? { denial: verdict.denial } : {}) };
      const actual = await real(scenario);
      if (typeof actual === 'string' || actual.outcome !== simulated.outcome || actual.denial !== simulated.denial) {
        mismatches.push(`${scenario.label}: simulated ${JSON.stringify(simulated)} (${verdict.reason}), database ${JSON.stringify(actual)} | ${JSON.stringify(scenario.request)}`);
      } else {
        tally[actual.outcome === 'allow' ? 'allow' : `deny:${actual.denial!}`]++;
      }
    }
    expect(mismatches).toEqual([]);
    // The matrix exercises all three answers, not just the easy denials.
    expect(all.length).toBeGreaterThan(800);
    expect(tally.allow).toBeGreaterThan(100);
    expect(tally['deny:error']).toBeGreaterThan(100);
    expect(tally['deny:no_rows']).toBeGreaterThan(100);
  }, 300_000);
});
