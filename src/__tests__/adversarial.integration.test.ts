// Adversarial suite against a real Supabase Postgres: each test tries to break a guarantee
// (hijack a SECURITY DEFINER helper, cross a tenant, widen access through `init --db-url`,
// escape a policy.custom()). Skipped unless ACCESSNEXUS_TEST_DB_URL is set — see
// push.integration.test.ts. The tests DROP every table in the public schema of that database.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli/run.js';

const DB_URL = process.env.ACCESSNEXUS_TEST_DB_URL;
const SRC_INDEX = resolve(__dirname, '../index.ts').replaceAll('\\', '/');

const ALICE = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';
const CAROL = '33333333-3333-3333-3333-333333333333';
const DAVE = '44444444-4444-4444-4444-444444444444';
const ORG_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const ORG_B = 'bbbbbbbb-0000-0000-0000-000000000002';

let pg: any;
let admin: any;
let cwd: string;
let previousCwd: string;

async function resetDatabase(): Promise<void> {
  await admin.query(`
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
        EXECUTE format('DROP TABLE IF EXISTS public.%I CASCADE', r.tablename);
      END LOOP;
      -- Every user function in public (not the ones extensions own).
      FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'public'
                 AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e') LOOP
        EXECUTE format('DROP FUNCTION IF EXISTS %s CASCADE', r.sig);
      END LOOP;
      FOR r IN SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
               WHERE n.nspname = 'public' AND t.typtype = 'e' LOOP
        EXECUTE format('DROP TYPE IF EXISTS public.%I CASCADE', r.typname);
      END LOOP;
    END $$;
    DELETE FROM auth.users WHERE id IN ('${ALICE}', '${BOB}', '${CAROL}', '${DAVE}');
  `);
}

async function cli(...argv: string[]): Promise<{ code: number; json: any }> {
  let stdout = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as any);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const needsDb = argv[0] === 'push';
  const code = await runCli([...argv, '--json', ...(needsDb ? ['--url', DB_URL!] : [])]);
  vi.restoreAllMocks();
  return { code, json: JSON.parse(stdout) };
}

const EXAMPLE = resolve(__dirname, '../../examples/saas-teams/accessnexus.schema.ts');

/** Rows a statement returns or changes, or 'error' when Postgres refuses it. Rolled back: probes do not see each other. */
async function probe(userId: string | null, sql: string): Promise<number | 'error'> {
  return asRole(userId, sql).then((result) => result.rowCount, () => 'error' as const);
}

/** Run one statement as an API user, rolled back. */
async function asRole(userId: string | null, sql: string): Promise<{ rows: any[]; rowCount: number }> {
  const client = new pg.Client({ connectionString: DB_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: userId, role: userId ? 'authenticated' : 'anon' })]);
    await client.query(`SET LOCAL ROLE ${userId ? 'authenticated' : 'anon'}`);
    const result = await client.query(sql);
    return { rows: result.rows ?? [], rowCount: result.rowCount ?? 0 };
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
}

describe.skipIf(!DB_URL)('adversarial: guarantees under attack (real Postgres)', () => {
  beforeAll(async () => {
    pg = await import('pg');
    pg = pg.default ?? pg;
    admin = new pg.Client({ connectionString: DB_URL });
    await admin.connect();
    // Integration files share the database and reset it: serialize them.
    await admin.query('SELECT pg_advisory_lock(727274)');
  }, 600_000);

  afterAll(async () => {
    await admin?.query('DROP ROLE IF EXISTS app_parent').catch(() => {});
    await admin?.end();
  });

  beforeEach(async () => {
    await resetDatabase();
    previousCwd = process.cwd();
    cwd = mkdtempSync(join(tmpdir(), 'accessnexus-adversarial-it-'));
    process.chdir(cwd);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    rmSync(cwd, { recursive: true, force: true });
  });

  /** examples/saas-teams with org A (Alice owner, Bob member) and org B (Carol owner). */
  async function pushTeams(): Promise<void> {
    writeFileSync(join(cwd, 'accessnexus.schema.ts'), readFileSync(EXAMPLE, 'utf-8').replaceAll("from 'accessnexus'", `from '${SRC_INDEX}'`));
    expect((await cli('generate')).code).toBe(0);
    const pushed = await cli('push');
    expect(pushed.json.error ?? null).toBeNull();
    await admin.query(`
      INSERT INTO auth.users (id, email) VALUES ('${ALICE}', 'alice@example.com'), ('${BOB}', 'bob@example.com'), ('${CAROL}', 'carol@example.com');
      INSERT INTO orgs (id, name, created_by) VALUES ('${ORG_A}', 'A', '${ALICE}'), ('${ORG_B}', 'B', '${CAROL}');
      INSERT INTO org_members (org_id, user_id, role) VALUES ('${ORG_A}', '${BOB}', 'member');
      INSERT INTO invitations (org_id, email, role, invited_by) VALUES ('${ORG_A}', 'dave@example.com', 'member', '${ALICE}');
      INSERT INTO projects (id, org_id, name, created_by) VALUES ('${ORG_A}', '${ORG_A}', 'PA', '${ALICE}'), ('${ORG_B}', '${ORG_B}', 'PB', '${CAROL}');
      INSERT INTO tasks (id, org_id, user_id, title) VALUES ('${ORG_A}', '${ORG_A}', '${ALICE}', 'TA'), ('${ORG_B}', '${ORG_B}', '${CAROL}', 'TB');
    `);
  }

  it('SECURITY DEFINER functions: pinned search_path, no PUBLIC execute, nothing useful to anon', async () => {
    await pushTeams();
    const { rows } = await admin.query(`
      SELECT p.proname AS name, p.proconfig::text AS config, p.prorettype = 'trigger'::regtype AS trigger,
             has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
             EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS public
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef ORDER BY 1`);
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.filter((r: any) => !/search_path=pg_catalog, public, pg_temp$|search_path=pg_catalog, public, pg_temp[",}]/.test(r.config ?? '')).map((r: any) => r.name)).toEqual([]);
    // Postgres refuses a direct call of a trigger function, whatever its grants.
    expect(rows.filter((r: any) => !r.trigger && r.public).map((r: any) => r.name)).toEqual([]);
    // anon may only execute the membership helper of a policy a visitor can pass (invitations by
    // e-mail claim), and it answers false: it asks about auth.uid(), which a visitor does not have.
    const anon = rows.filter((r: any) => !r.trigger && r.anon).map((r: any) => r.name);
    expect(anon).toEqual(['accessnexus_invitations_belongs_to_1_fn']);
    const answer = await asRole(null, `SELECT ${anon[0]}('${ORG_A}') AS member`);
    expect(answer.rows).toEqual([{ member: false }]);
    const open = await admin.query(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
      AND relname <> 'accessnexus_migrations' AND NOT (relrowsecurity AND relforcerowsecurity)`);
    expect(open.rows).toEqual([]);
  }, 90_000);

  it('a temporary table that shadows the membership table does not fool the helpers', async () => {
    await pushTeams();
    const client = new pg.Client({ connectionString: DB_URL });
    await client.connect();
    try {
      await client.query(`SELECT set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: CAROL, role: 'authenticated' })]);
      await client.query('SET ROLE authenticated');
      await client.query('CREATE TEMP TABLE org_members (org_id uuid, user_id uuid, role text)');
      await client.query('GRANT ALL ON pg_temp.org_members TO PUBLIC');
      await client.query(`INSERT INTO pg_temp.org_members VALUES ('${ORG_A}', '${CAROL}', 'owner')`);
      expect((await client.query(`SELECT * FROM public.tasks WHERE org_id = '${ORG_A}'`)).rowCount).toBe(0);
      expect((await client.query(`DELETE FROM public.projects WHERE org_id = '${ORG_A}'`)).rowCount).toBe(0);
    } finally {
      await client.end();
    }
  }, 90_000);

  it('a temporary table does not shadow an unqualified name in a definer rpc()', async () => {
    writeFileSync(join(cwd, 'accessnexus.schema.ts'), `import { defineSchema, table, policy, rpc } from '${SRC_INDEX}';
export default defineSchema({ admins: table({ columns: { id: 'uuid', user_id: 'uuid' }, primaryKey: 'id', policies: { select: policy.none() } }) }, { rpcs: {
  is_admin: rpc({ returns: 'boolean', language: 'sql', security: 'definer', body: 'SELECT EXISTS (SELECT 1 FROM admins WHERE user_id = (SELECT auth.uid()))' }),
} });`);
    expect((await cli('generate')).code).toBe(0);
    expect((await cli('push')).json.error ?? null).toBeNull();
    const client = new pg.Client({ connectionString: DB_URL });
    await client.connect();
    try {
      await client.query(`SELECT set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: CAROL, role: 'authenticated' })]);
      await client.query('SET ROLE authenticated');
      await client.query('CREATE TEMP TABLE admins (id uuid, user_id uuid)');
      await client.query('GRANT ALL ON pg_temp.admins TO PUBLIC');
      await client.query(`INSERT INTO pg_temp.admins (user_id) VALUES ('${CAROL}')`);
      expect((await client.query('SELECT is_admin() AS ok')).rows).toEqual([{ ok: false }]);
    } finally {
      await client.end();
    }
  }, 90_000);

  it('tenant isolation: an outsider cannot reach org A through any table or operation', async () => {
    await pushTeams();
    const tenant: Record<string, string> = { orgs: 'id', org_members: 'org_id', invitations: 'org_id', projects: 'org_id', tasks: 'org_id' };
    const inserts: Record<string, string> = {
      orgs: `(id, name, created_by) VALUES ('${ORG_A}', 'x', '${CAROL}')`,
      org_members: `(org_id, user_id, role) VALUES ('${ORG_A}', '${CAROL}', 'owner')`,
      invitations: `(org_id, email, role, invited_by) VALUES ('${ORG_A}', 'carol@example.com', 'owner', '${CAROL}')`,
      projects: `(org_id, name, created_by) VALUES ('${ORG_A}', 'x', '${CAROL}')`,
      tasks: `(org_id, user_id, title) VALUES ('${ORG_A}', '${CAROL}', 'x')`,
    };
    const leaks: string[] = [];
    const attack = async (who: string | null, sql: string) => {
      const n = await probe(who, sql);
      if (n !== 'error' && n > 0) leaks.push(`${who ? 'carol' : 'anon'}: ${sql} -> ${n}`);
    };
    for (const who of [CAROL, null]) {
      for (const [table, column] of Object.entries(tenant)) {
        await attack(who, `SELECT 1 FROM ${table} WHERE ${column} = '${ORG_A}'`);
        await attack(who, `UPDATE ${table} SET ${column} = ${column} WHERE ${column} = '${ORG_A}'`);
        await attack(who, `DELETE FROM ${table} WHERE ${column} = '${ORG_A}'`);
        await attack(who, `INSERT INTO ${table} ${inserts[table]}`);
        // Move an own row into the other tenant.
        if (table !== 'orgs') await attack(who, `UPDATE ${table} SET org_id = '${ORG_A}' WHERE org_id = '${ORG_B}'`);
      }
      // Upsert over a row of the other tenant, and references into it.
      await attack(who, `INSERT INTO tasks (id, org_id, user_id, title) VALUES ('${ORG_A}', '${ORG_B}', '${CAROL}', 'x') ON CONFLICT (id) DO UPDATE SET title = 'stolen'`);
      await attack(who, `INSERT INTO tasks (org_id, user_id, title, project_id) VALUES ('${ORG_B}', '${CAROL}', 'x', '${ORG_A}')`);
      await attack(who, `INSERT INTO tasks (org_id, user_id, title, assignee_id) VALUES ('${ORG_B}', '${CAROL}', 'x', '${BOB}')`);
      await attack(who, `SELECT * FROM org_people('${ORG_A}')`);
      await attack(who, `SELECT accept_invitation(id) FROM invitations`);
    }
    expect(leaks).toEqual([]);
    // The probes can see a success: members do reach org A.
    expect(await probe(BOB, `SELECT 1 FROM tasks WHERE org_id = '${ORG_A}'`)).toBe(1);
  }, 120_000);

  it('policy.custom() cannot loosen the rules it is combined with', async () => {
    writeFileSync(join(cwd, 'accessnexus.schema.ts'), `import { defineSchema, table, policy } from '${SRC_INDEX}';
export default defineSchema({ notes: table({
  columns: { id: 'uuid', owner_id: 'uuid', kind: 'text' }, primaryKey: 'id',
  policies: { select: policy.all([policy.isOwner('owner_id'), policy.custom("kind = 'a' OR kind = 'b'")]), insert: policy.none(), update: policy.none(), delete: policy.none() },
}) });`);
    expect((await cli('generate')).code).toBe(0);
    expect((await cli('push')).json.error ?? null).toBeNull();
    await admin.query(`INSERT INTO notes (owner_id, kind) VALUES ('${ALICE}', 'a'), ('${ALICE}', 'c'), ('${BOB}', 'b')`);
    expect(await probe(ALICE, 'SELECT * FROM notes')).toBe(1);
  }, 90_000);

  it('init --db-url on complex policies: same access as the original, and never more', async () => {
    await admin.query(`
      DROP ROLE IF EXISTS app_parent; CREATE ROLE app_parent NOLOGIN; GRANT app_parent TO authenticated;
      CREATE FUNCTION public.is_even(n int) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$ SELECT n % 2 = 0 $f$;
      CREATE TABLE members (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org int NOT NULL, user_id uuid NOT NULL);
      INSERT INTO members (org, user_id) VALUES (1, '${ALICE}'), (2, '${BOB}');
    `);
    // One table per shape, same rows: org 1-2, owner Alice / Bob, n 1..4.
    const shapes: Record<string, string> = {
      inherited_restrictive: `CREATE POLICY p ON %t FOR ALL USING (true) WITH CHECK (true);
        CREATE POLICY r ON %t AS RESTRICTIVE FOR ALL TO app_parent USING (owner_id = auth.uid());`,
      inherited_permissive: `CREATE POLICY p ON %t FOR SELECT TO app_parent USING (n > 2);`,
      restrictive_insert: `CREATE POLICY p ON %t FOR ALL USING (true) WITH CHECK (true);
        CREATE POLICY r ON %t AS RESTRICTIVE FOR INSERT WITH CHECK (n < 3);`,
      two_updates: `CREATE POLICY s ON %t FOR SELECT USING (true);
        CREATE POLICY u1 ON %t FOR UPDATE USING (n = 1) WITH CHECK (org = 1);
        CREATE POLICY u2 ON %t FOR UPDATE USING (owner_id = auth.uid()) WITH CHECK (n < 4);`,
      membership_subquery: `CREATE POLICY p ON %t FOR ALL TO authenticated USING (EXISTS (SELECT 1 FROM members m WHERE m.org = %t.org AND m.user_id = auth.uid()));`,
      functions_and_casts: `CREATE POLICY p ON %t FOR ALL USING (is_even(n) AND ((SELECT auth.uid())::text = owner_id::text OR body = E'\\\\\${x}\`'));`,
      anon_only: `CREATE POLICY p ON %t FOR SELECT TO anon USING (true); CREATE POLICY q ON %t FOR SELECT TO authenticated USING (n = 1);`,
      check_only: `CREATE POLICY p ON %t FOR SELECT USING (true); CREATE POLICY q ON %t FOR UPDATE WITH CHECK (true);`,
    };
    const tables = Object.keys(shapes);
    for (const t of tables) {
      await admin.query(`
        CREATE TABLE ${t} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org int NOT NULL, owner_id uuid NOT NULL, n int NOT NULL, body text);
        ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;
        ${shapes[t].replaceAll('%t', t)}
        INSERT INTO ${t} (org, owner_id, n, body) VALUES (1, '${ALICE}', 1, 'a'), (1, '${BOB}', 2, 'b'), (2, '${ALICE}', 3, E'\\\\\${x}\`'), (2, '${BOB}', 4, 'd');`);
    }
    await admin.query('ALTER TABLE members ENABLE ROW LEVEL SECURITY; CREATE POLICY own ON members FOR SELECT USING (user_id = auth.uid()); GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated');

    const measure = async () => {
      const out: Record<string, number | 'error'> = {};
      for (const t of tables) {
        for (const [who, id] of [['anon', null], ['alice', ALICE], ['bob', BOB]] as const) {
          for (const n of [1, 2, 3, 4]) {
            out[`${t} ${who} select ${n}`] = await probe(id, `SELECT 1 FROM ${t} WHERE n = ${n}`);
            out[`${t} ${who} update ${n}`] = await probe(id, `UPDATE ${t} SET body = 'z' WHERE n = ${n}`);
            out[`${t} ${who} delete ${n}`] = await probe(id, `DELETE FROM ${t} WHERE n = ${n}`);
            out[`${t} ${who} insert ${n}`] = await probe(id, `INSERT INTO ${t} (org, owner_id, n) VALUES (1, '${ALICE}', ${n})`);
          }
          out[`${t} ${who} move`] = await probe(id, `UPDATE ${t} SET org = 2 WHERE n = 1`);
        }
      }
      return out;
    };
    const before = await measure();
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
    expect((await cli('init', '--yes', '--no-agents', '--db-url', DB_URL!)).code).toBe(0);
    const schema = readFileSync(join(cwd, 'accessnexus.schema.ts'), 'utf-8');
    writeFileSync(join(cwd, 'accessnexus.schema.ts'), schema.replaceAll("from 'accessnexus'", `from '${SRC_INDEX}'`));
    const generated = await cli('generate');
    expect(generated.json.error ?? null).toBeNull();
    const pushed = await cli('push', '--replace-foreign-policies');
    expect(pushed.json.error ?? null).toBeNull();
    const after = await measure();

    const reach = (v: number | 'error') => (v === 'error' ? 0 : v);
    const changed = Object.keys(before).filter((k) => reach(before[k]) !== reach(after[k]));
    expect(changed.filter((k) => reach(after[k]) > reach(before[k]))).toEqual([]); // never wider
    // Signed-in users keep exactly what they had. Visitors lose access only in the three documented
    // cases, each with a comment: a policy for anon alone, an anonymous write without
    // policy.public(), and a RESTRICTIVE policy for signed-in users, which is applied to everyone.
    expect(changed.filter((k) => !k.includes(' anon '))).toEqual([]);
    expect([...new Set(changed.map((k) => k.split(' ')[0]))].sort()).toEqual(['anon_only', 'inherited_restrictive', 'two_updates']);
    expect(schema).toContain('also applied to anon users — stricter');
    expect(schema).toContain('grants anonymous users only');
    expect(schema).toContain('may also let anonymous users update');
  }, 240_000);

  it('init --db-url: names in the database cannot inject code into the generated schema', async () => {
    await admin.query(`
      CREATE TABLE docs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), body text);
      ALTER TABLE docs ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "x\n...(globalThis.pwned = 1, {}), //" ON docs FOR SELECT USING (true);
      CREATE TABLE "a: (globalThis.pwned = 2), b" (id uuid PRIMARY KEY, "c: (globalThis.pwned = 3), d" text);
      CREATE FUNCTION public."f: (globalThis.pwned = 4), g"() RETURNS int LANGUAGE sql AS 'SELECT 1';`);
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
    expect((await cli('init', '--yes', '--no-agents', '--db-url', DB_URL!)).code).toBe(0);
    const schema = readFileSync(join(cwd, 'accessnexus.schema.ts'), 'utf-8');
    writeFileSync(join(cwd, 'accessnexus.schema.ts'), schema.replaceAll("from 'accessnexus'", `from '${SRC_INDEX}'`));
    // The names are rejected as identifiers, not executed.
    expect((await cli('validate')).code).toBe(1);
    expect((globalThis as any).pwned).toBeUndefined();
  }, 90_000);

  it('audit sees access that anon and authenticated get through an inherited role', async () => {
    await admin.query(`
      DROP ROLE IF EXISTS app_parent; CREATE ROLE app_parent NOLOGIN; GRANT app_parent TO authenticated;
      CREATE TABLE leaks (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), body text);
      ALTER TABLE leaks ENABLE ROW LEVEL SECURITY; ALTER TABLE leaks FORCE ROW LEVEL SECURITY;
      CREATE POLICY p ON leaks FOR SELECT TO app_parent USING (true);
      REVOKE ALL ON leaks FROM anon, authenticated; GRANT SELECT ON leaks TO app_parent;
      INSERT INTO leaks (body) VALUES ('secret');`);
    expect(await probe(ALICE, 'SELECT * FROM leaks')).toBe(1);
    const audit = await cli('audit', '--db-url', DB_URL!);
    expect(audit.json.matrix.find((m: any) => m.table === 'public.leaks').authenticated.read).toBe('all');
  }, 90_000);
});
