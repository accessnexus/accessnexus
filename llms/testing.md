# AccessNexus: Access tests and RLS tests

> Part of the agent reference. Read `../llms.txt` first: it has the rules, the workflow and the index of these files.

## Access tests (accessnexus simulate, no database)

`accessnexus.access.ts` states who can and cannot do what. `npx accessnexus simulate --json` proves
it against the schema WITHOUT a database (no Docker, no URL, milliseconds) and exits 1 when an
expectation fails. Run it after `validate`, and in CI as a gate: a schema change that opens a
table to the wrong user fails the build before any SQL is generated.

```ts
// accessnexus.access.ts
import { defineAccessTests } from 'accessnexus';
import schema from './accessnexus.schema.js';

const ALICE = '00000000-0000-4000-8000-000000000001';
const BOB = '00000000-0000-4000-8000-000000000002';
const ORG = 'aaaaaaaa-0000-4000-8000-000000000001';

export default defineAccessTests(schema, {
  // Who makes requests: `id` is auth.uid() (a uuid); `appRole` is app_metadata.role (policy.hasRole);
  // `email` and `claims` go into the JWT.
  users: { alice: { id: ALICE }, bob: { id: BOB, email: 'bob@test.dev' } },
  // Rows that exist: what belongsTo / sharesTenant / tenant scopes look up. A table left out is empty.
  rows: { org_members: [{ org_id: ORG, user_id: ALICE, role: 'owner' }] },
  tests: [
    { as: 'alice', op: 'select', table: 'projects', row: { org_id: ORG }, expect: 'allow' },
    { name: 'outsiders read nothing', as: ['bob', 'anon'], op: 'select', table: 'projects', row: { org_id: ORG }, expect: 'deny' },
    { as: 'bob', op: 'insert', table: 'projects', row: { org_id: ORG, created_by: BOB }, expect: 'deny' },
    { as: 'alice', op: 'update', table: 'projects', row: { org_id: ORG, created_by: ALICE }, changes: { name: 'x' }, expect: 'allow' },
    { as: 'alice', op: 'delete', table: 'projects', row: { org_id: ORG, created_by: ALICE }, expect: 'allow' },
  ],
});
```

- A test is ONE API request by ONE user on ONE row: `as` (a key of `users`, `'anon'`, or an array
  of them), `op`, `table`, `row`, `expect: 'allow' | 'deny'`, optional `name`.
- `row`: for select / update / delete the existing row the request targets; for insert the row
  inserted. Set every column the policy reads (`null` is SQL NULL). A column a rule needs and the
  row leaves out makes the test `undecided` (the reason names the column): never a guess.
- `update` takes `changes` (the written row is `{ ...row, ...changes }`). `insert` takes
  `returning: true` when the app reads the row back (`.insert().select()`, the SDK's `create`):
  the SELECT policy then applies to the new row too.
- Simulated, exactly as the generated SQL behaves (a differential test in this package compares
  it with a real Postgres): the role each policy is granted TO (anon has no policy unless a
  branch can pass without a user; a write only with `policy.public()`), USING on existing rows,
  WITH CHECK on written rows (`policy.withCheck` modes, `definePermissions` pins), the SELECT
  policy a filtered UPDATE / DELETE also needs (existing and written row), deny-all without
  policies, `enableRLS: false`, the soft-delete guard and `trigger.lockColumns` (with `unless`).
- SQL in `policy.custom` / `matchesField` / `unless` is evaluated when it is logic over columns,
  literals and the caller: `=`, `<>`, `<` `>` on numbers, `AND` / `OR` / `NOT`,
  `IS [NOT] NULL | TRUE | FALSE`, `IS [NOT] DISTINCT FROM`, `IN (...)`, `= ANY (ARRAY[...])`,
  casts, `coalesce`, `lower` / `upper`, `auth.uid()`, `auth.jwt() -> / ->>`, `auth.role()`,
  `auth.email()` (bare or wrapped in `(SELECT ...)`). Anything else (subqueries, `EXISTS`, other
  functions, `now()`, `LIKE`, arithmetic) makes that rule unknown, and the test `undecided` unless
  another branch already decides. In Database mode column types are not known: values compare
  as written.
- NOT simulated: other triggers (`trigger.custom`, `sameTenant`, `memberOfTenant`,
  `keepAtLeastOne`; an allowed write lists them in `notes`, and so does any insert / update that
  a custom BEFORE trigger could rewrite), constraints, upserts (test the insert and the update
  separately), RPCs and service-role code (SECURITY DEFINER bypasses RLS; an invoker RPC runs
  under RLS but its statements are its own), policies not generated from the schema, Realtime
  channels, Edge Functions. A `deny` proven here holds for direct table access through the API;
  cover RPC paths and `undecided` rules with a real database ("Testing RLS" below).
- Exit 1: `ACCESS_TESTS_FAILED` (read `results[].reason` / `trace`, then fix the policy, or the
  test if the policy is right) or `ACCESS_TESTS_UNDECIDED` (complete `row`; or pass
  `--allow-undecided` and cover that rule with a database test). `untested` lists the
  `<table>.<op>` policies no test exercises: add a `deny` test for each one that guards something.
- Never weaken a test to make it pass: an `expect: 'deny'` that now gets `allow` is a leak the
  schema change introduced. Ask the user before changing an expectation.

The same simulator as a function, for a test runner:

```ts
import { createAccessSimulator } from 'accessnexus/testing';
import schema from './accessnexus.schema.js';

const ALICE = { id: '00000000-0000-4000-8000-000000000001' };
const ORG = 'aaaaaaaa-0000-4000-8000-000000000001';
const sim = createAccessSimulator(schema, { rows: { org_members: [{ org_id: ORG, user_id: ALICE.id, role: 'owner' }] } });

// outcome: 'allow' | 'deny' | 'undecided'; denial: 'error' | 'no_rows'; reason; checks; notes
export const member = sim.check(ALICE, { op: 'select', table: 'projects', row: { org_id: ORG } }).outcome;
export const visitor = sim.check(null, { op: 'select', table: 'projects', row: { org_id: ORG } }).outcome;
```

`runAccessTests(schema, tests)` (also from `accessnexus/testing`) runs a `defineAccessTests`
definition and returns the report `simulate --json` prints (`summary`, `results`, `untested`).

## Testing RLS (accessnexus/testing)

`npx accessnexus test-db up --push` starts a disposable `supabase/postgres` (Docker, port
55433) prepared for RLS tests and pushes the schema; `test-db down` removes it. Never point
tests at a hosted project. Then, with `pg`:

```ts
import pg from 'pg';
import { asAnon, asUser, affectedRows, expectDenied, sqlState } from 'accessnexus/testing';

const pool = new pg.Pool({ connectionString: 'postgres://postgres:postgres@127.0.0.1:55433/postgres' });
const ALICE = { id: '00000000-0000-4000-8000-000000000001', email: 'alice@test.dev' };

export async function checks() {
  // Fixtures as `postgres` (bypasses RLS): pool.query('INSERT ...').
  await asUser(pool, ALICE, async (db) => {
    // Every check runs as the API user, in a transaction that is always rolled back.
    const insert = await sqlState(db, 'INSERT INTO notes (owner_id, body) VALUES ($1, $2)', [ALICE.id, 'x']); // 'ok' | '42501' | ...
    const hidden = await expectDenied(db, 'DELETE FROM notes WHERE owner_id <> $1', [ALICE.id]); // { denied: true, by: 'no_rows' }
    const changed = await affectedRows(db, 'UPDATE notes SET body = $1 WHERE owner_id = $2', ['y', ALICE.id]);
    return { insert, hidden, changed };
  });
  await asAnon(pool, async (db) => (await db.query('SELECT count(*) FROM notes')).rows);
}
```

`asUser(pool, user, fn)` sets `ROLE authenticated` and `request.jwt.claims` (sub, email,
`appRole` → `app_metadata.role`) like PostgREST. `sqlState` / `expectDenied` use savepoints, so
one denied statement does not abort the test. `TEST_DB_STANDINS_SQL` is the preparation SQL
(`auth.uid()`/`auth.jwt()`/`auth.role()`/`auth.email()` reading the claims, `auth.users.email_confirmed_at`, `authenticator`
login, `realtime.messages`) for your own containers (run as `supabase_admin`).
