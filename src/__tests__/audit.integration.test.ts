// `accessnexus audit` mode B against a real Supabase Postgres: the real catalog queries
// (pg_class, pg_policies, has_table_privilege) feed the matrix and the findings.
// Skipped unless ACCESSNEXUS_TEST_DB_URL is set (see push.integration.test.ts, or
// `npx accessnexus test-db up`). It creates and drops its own scratch schema `audit_it`;
// it never touches other schemas.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildMatrix, buildReport, fetchSnapshot, findHoles, renderText, type AuditTable } from '../cli/audit/index.js';
import type { PgLikeClient } from '../cli/audit/source.js';

const DB_URL = process.env.ACCESSNEXUS_TEST_DB_URL;
const S = 'audit_it';

const SETUP = `
DROP SCHEMA IF EXISTS ${S} CASCADE;
CREATE SCHEMA ${S};
CREATE TABLE ${S}.members (user_id uuid, tenant_id uuid);
CREATE TABLE ${S}.t_open (id int, secret text);
CREATE TABLE ${S}.t_anon_true (id int);
CREATE TABLE ${S}.t_owner (id int, user_id uuid);
CREATE TABLE ${S}.t_tenant (id int, tenant_id uuid);
CREATE TABLE ${S}.t_nopolicy (id int);
CREATE TABLE ${S}.t_noforce (id int, user_id uuid);
CREATE TABLE ${S}.customers (id uuid PRIMARY KEY, auth_id uuid);
CREATE TABLE ${S}.orders (id int, customer_id uuid);
CREATE TABLE ${S}.t_fn (id int, customer_id uuid);
CREATE FUNCTION ${S}.can_read_order(p_id int) RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, ${S}
  AS $fn$ SELECT EXISTS (SELECT 1 FROM ${S}.orders o JOIN ${S}.customers c ON c.id = o.customer_id WHERE o.id = p_id AND c.auth_id = auth.uid()) $fn$;

-- RLS off + anon full grant
GRANT ALL ON ${S}.t_open TO anon, authenticated;

-- anon USING (true)
ALTER TABLE ${S}.t_anon_true ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${S}.t_anon_true FORCE ROW LEVEL SECURITY;
GRANT SELECT ON ${S}.t_anon_true TO anon;
CREATE POLICY open_read ON ${S}.t_anon_true FOR SELECT TO anon USING (true);

-- owner policy
ALTER TABLE ${S}.t_owner ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${S}.t_owner FORCE ROW LEVEL SECURITY;
GRANT ALL ON ${S}.t_owner TO authenticated;
CREATE POLICY own_all ON ${S}.t_owner FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid())) WITH CHECK (user_id = (SELECT auth.uid()));

-- tenant-style policy
ALTER TABLE ${S}.members ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${S}.members FORCE ROW LEVEL SECURITY;
ALTER TABLE ${S}.t_tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${S}.t_tenant FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON ${S}.t_tenant TO authenticated;
CREATE POLICY tenant_all ON ${S}.t_tenant FOR ALL TO authenticated
  USING (tenant_id IN (SELECT m.tenant_id FROM ${S}.members m WHERE m.user_id = (SELECT auth.uid())))
  WITH CHECK (tenant_id IN (SELECT m.tenant_id FROM ${S}.members m WHERE m.user_id = (SELECT auth.uid())));

-- RLS on, no policies
ALTER TABLE ${S}.t_nopolicy ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${S}.t_nopolicy FORCE ROW LEVEL SECURITY;
GRANT ALL ON ${S}.t_nopolicy TO authenticated;

-- RLS on but not forced
ALTER TABLE ${S}.t_noforce ENABLE ROW LEVEL SECURITY;
GRANT ALL ON ${S}.t_noforce TO authenticated;
CREATE POLICY own_all ON ${S}.t_noforce FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid())) WITH CHECK (user_id = (SELECT auth.uid()));

-- scalar subquery ownership (real pg_get_expr output), granted TO public
ALTER TABLE ${S}.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${S}.orders FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON ${S}.orders TO anon, authenticated;
CREATE POLICY orders_sel ON ${S}.orders FOR SELECT TO public
  USING (customer_id IS NOT NULL AND customer_id = (SELECT c.id FROM ${S}.customers c WHERE c.auth_id = auth.uid()));
CREATE POLICY orders_upd ON ${S}.orders FOR UPDATE TO public
  USING (customer_id = (SELECT c.id FROM ${S}.customers c WHERE c.auth_id = auth.uid()))
  WITH CHECK (customer_id = (SELECT c.id FROM ${S}.customers c WHERE c.auth_id = auth.uid()));
CREATE POLICY orders_ins ON ${S}.orders FOR INSERT TO public
  WITH CHECK (customer_id IS NOT NULL AND customer_id = (SELECT c.id FROM ${S}.customers c WHERE c.auth_id = auth.uid()));

-- function-backed policy: stays unclassified, with catalog context
ALTER TABLE ${S}.t_fn ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${S}.t_fn FORCE ROW LEVEL SECURITY;
GRANT SELECT ON ${S}.t_fn TO authenticated;
CREATE POLICY fn_sel ON ${S}.t_fn FOR SELECT TO authenticated USING (${S}.can_read_order(id) AND pg_catalog.pg_get_userbyid(id) IS NOT NULL);
`;

describe.skipIf(!DB_URL)('audit mode B (real Postgres)', () => {
  let pg: any;
  let admin: any;

  const fingerprint = async () => {
    const r = await admin.query(
      `SELECT (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${S}') AS rels,
              (SELECT count(*) FROM pg_policies WHERE schemaname = '${S}') AS pols,
              (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${S}' AND c.relrowsecurity) AS rls,
              (SELECT string_agg(relacl::text, '|' ORDER BY relname) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${S}') AS acl`,
    );
    return r.rows[0];
  };

  beforeAll(async () => {
    pg = await import('pg');
    admin = new (pg.Client ?? pg.default.Client)({ connectionString: DB_URL });
    await admin.connect();
    await admin.query(SETUP);
  });

  afterAll(async () => {
    if (!admin) return;
    await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
    await admin.end();
  });

  it('maps the catalog to matrix cells and findings, read-only', async () => {
    const before = await fingerprint();
    const seen: string[] = [];
    let readOnly = '';
    let writeAttempt = '';
    const createClient = (url: string): PgLikeClient => {
      const Ctor = pg.Client ?? pg.default.Client;
      const c = new Ctor({ connectionString: url });
      return {
        connect: () => c.connect(),
        end: () => c.end(),
        query: async (sql: string) => {
          seen.push(sql.trim().split(/\s+/)[0].toUpperCase());
          if (sql.trim() === 'ROLLBACK') {
            // Still inside the audit's transaction: it must be read-only and refuse DDL/DML.
            readOnly = (await c.query('SHOW transaction_read_only')).rows[0].transaction_read_only;
            try {
              await c.query(`CREATE TABLE ${S}.must_not_exist (id int)`);
              writeAttempt = 'allowed';
            } catch (e: any) {
              writeAttempt = e.code;
            }
          }
          return c.query(sql);
        },
      };
    };

    const snapshot = await fetchSnapshot({ mode: 'db', dbUrl: DB_URL!, createClient });
    const mine = { tables: snapshot.tables.filter((t) => t.schema === S), functions: snapshot.functions };
    const byName = (n: string): AuditTable => mine.tables.find((t) => t.name === n)!;

    // read-only transaction, catalog reads only
    expect(readOnly).toBe('on');
    expect(writeAttempt).toBe('25006'); // read_only_sql_transaction
    expect(seen[0]).toBe('BEGIN');
    expect(seen.slice(1, -1).every((s) => s === 'SELECT')).toBe(true);
    expect(await fingerprint()).toEqual(before);
    expect((await admin.query(`SELECT to_regclass('${S}.must_not_exist') AS r`)).rows[0].r).toBeNull();

    // snapshot facts straight from the catalog
    expect(mine.tables.map((t) => t.name).sort()).toEqual(['customers', 'members', 'orders', 't_anon_true', 't_fn', 't_noforce', 't_nopolicy', 't_open', 't_owner', 't_tenant']);
    expect(byName('t_open')).toMatchObject({ rlsEnabled: false, grants: { anon: { select: true, insert: true, update: true, delete: true } } });
    expect(byName('t_noforce')).toMatchObject({ rlsEnabled: true, rlsForced: false });
    expect(byName('t_owner')).toMatchObject({ rlsEnabled: true, rlsForced: true, grants: { anon: { select: false } } });
    expect(byName('t_anon_true').policies[0]).toMatchObject({ name: 'open_read', cmd: 'SELECT', roles: ['anon'], using: 'true' });
    expect(byName('t_nopolicy').policies).toEqual([]);

    // matrix cells
    const matrix = buildMatrix(mine);
    const row = (n: string) => matrix.find((r) => r.table === `${S}.${n}`)!;
    expect(row('t_open').anon).toMatchObject({ read: 'all', write: 'all' });
    expect(row('t_anon_true').anon).toMatchObject({ read: 'all', write: 'none' });
    expect(row('t_owner').anon).toMatchObject({ read: 'none', write: 'none' });
    expect(row('t_owner').authenticated).toMatchObject({ read: 'own', write: 'own' });
    expect(row('t_tenant').authenticated).toMatchObject({ read: 'tenant', write: 'tenant' });
    expect(row('orders')).toMatchObject({ anon: { read: 'none', write: 'none' }, authenticated: { read: 'own', write: 'own' } });
    expect(row('t_fn').authenticated.read).toBe('unclassified');
    expect(row('t_nopolicy').authenticated).toMatchObject({ read: 'none', write: 'none' });

    // findings
    const findings = findHoles(mine);
    const forTable = (n: string) => findings.filter((f) => f.table === `${S}.${n}`);
    expect(forTable('t_open').some((f) => f.severity === 'critical')).toBe(true);
    expect(forTable('t_anon_true').some((f) => f.severity === 'high')).toBe(true);
    expect(forTable('t_owner').filter((f) => f.severity === 'critical' || f.severity === 'high')).toEqual([]);
    expect(forTable('t_tenant').filter((f) => f.severity === 'critical' || f.severity === 'high')).toEqual([]);
    expect(forTable('orders').filter((f) => f.id === 'UNCLASSIFIED_POLICY')).toEqual([]);
    // function context comes from the real pg_proc, read-only, and does not change the classification
    expect(seen.filter((q) => q === 'SELECT').length).toBe(5);
    const fnFinding = forTable('t_fn').find((f) => f.id === 'UNCLASSIFIED_POLICY')!;
    expect(fnFinding.severity).toBe('review');
    expect(fnFinding.functionInfo).toHaveLength(2);
    expect(fnFinding.functionInfo![0]).toMatchObject({ found: true, securityDefiner: true, usesAuthUid: true });
    expect(fnFinding.functionInfo![0]!.definition).toContain('auth.uid()');
    expect(fnFinding.functionInfo![1]).toMatchObject({ name: 'pg_get_userbyid', found: false });
    expect(forTable('t_nopolicy').length).toBeGreaterThan(0);
    expect(forTable('t_noforce').length).toBeGreaterThan(0);
  });

  it('finds what RLS cannot see: definer functions, writable role columns and Storage policies', async () => {
    const KEY = 'k3y-0123456789abcdef0123456789';
    await admin.query(`
      GRANT USAGE ON SCHEMA ${S} TO anon, authenticated;
      CREATE TABLE ${S}.clients (id uuid, name text, phone text);
      ALTER TABLE ${S}.clients ENABLE ROW LEVEL SECURITY;
      CREATE TABLE ${S}.people (user_id uuid, name text, role text, is_beta boolean, plan text);
      ALTER TABLE ${S}.people ENABLE ROW LEVEL SECURITY;
      GRANT SELECT, UPDATE ON ${S}.people TO authenticated;
      REVOKE UPDATE ON ${S}.people FROM authenticated;
      GRANT UPDATE (name, role, is_beta) ON ${S}.people TO authenticated;
      CREATE POLICY own ON ${S}.people FOR UPDATE TO authenticated USING (user_id = (SELECT auth.uid()));
      CREATE FUNCTION ${S}.lock_role() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'locked'; END $f$;
      CREATE TRIGGER lock_role BEFORE UPDATE ON ${S}.people FOR EACH ROW WHEN (NEW.role IS DISTINCT FROM OLD.role) EXECUTE FUNCTION ${S}.lock_role();
      CREATE FUNCTION ${S}.all_customers(admin_key text) RETURNS SETOF ${S}.clients LANGUAGE plpgsql SECURITY DEFINER AS $f$
        BEGIN IF admin_key != '${KEY}' THEN RAISE EXCEPTION 'no'; END IF; RETURN QUERY SELECT * FROM ${S}.clients; END $f$;
      CREATE FUNCTION ${S}.wipe(p_id uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$ DELETE FROM ${S}.clients WHERE id = p_id $f$;
      CREATE FUNCTION ${S}.wipe_server(p_id uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$ DELETE FROM ${S}.clients WHERE id = p_id $f$;
      REVOKE EXECUTE ON FUNCTION ${S}.wipe_server(uuid) FROM PUBLIC;
      INSERT INTO ${S}.clients (name, phone) VALUES ('Ana', '555-0100');`);
    // The bypass is real: a wrong key is refused, null is not.
    await expect(admin.query(`SELECT * FROM ${S}.all_customers('wrong')`)).rejects.toThrow('no');
    expect((await admin.query(`SELECT * FROM ${S}.all_customers(NULL)`)).rowCount).toBe(1);

    const run = async () => {
      const report = buildReport(await fetchSnapshot({ mode: 'db', dbUrl: DB_URL! }));
      return { report, mine: report.findings.filter((f) => f.table.startsWith(`${S}.`)).map((f) => `${f.severity} ${f.id} ${f.table}`) };
    };
    const { report, mine } = await run();
    expect(mine).toContain(`critical FUNCTION_NULL_BYPASS ${S}.all_customers(admin_key text)`);
    expect(mine).toContain(`high ANON_FUNCTION_WRITE ${S}.wipe(p_id uuid)`);
    expect(mine.some((f) => f.includes('wipe_server'))).toBe(false);
    // role is locked by the trigger, plan has no column grant: only is_beta is left.
    expect(report.findings.find((f) => f.id === 'SENSITIVE_COLUMN_WRITABLE' && f.table === `${S}.people`)?.columns).toEqual(['is_beta']);
    // A grant on some columns is write access in the matrix too.
    expect(report.matrix.find((r) => r.table === `${S}.people`)?.authenticated.write).toBe('own');
    expect(renderText(report)).not.toContain(KEY);
    expect(report.coverage.checked).toHaveLength((await admin.query(`SELECT to_regclass('storage.objects') AS r`)).rows[0].r ? 4 : 3);

    // The printed fix works: STRICT closes the bypass and the critical finding.
    await admin.query(`ALTER FUNCTION ${S}.all_customers(admin_key text) STRICT`);
    expect((await admin.query(`SELECT * FROM ${S}.all_customers(NULL)`)).rowCount).toBe(0);
    expect((await run()).mine.some((f) => f.includes('FUNCTION_NULL_BYPASS'))).toBe(false);
  });
});
