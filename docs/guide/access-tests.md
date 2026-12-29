# Access tests

`validate` proves the schema is well formed. Access tests prove what it **means**: who can read and write each row, and who cannot. You state it once in `accessnexus.access.ts`, and `accessnexus simulate` checks it against the schema **without a database**: no Docker, no connection string, a few milliseconds. It exits `1` when an expectation fails, so a schema change that opens a table to the wrong user fails CI before any SQL is generated.

## Write the tests

```ts
// accessnexus.access.ts
import { defineAccessTests } from 'accessnexus';
import schema from './accessnexus.schema.js';

const ALICE = '00000000-0000-4000-8000-000000000001';
const BOB = '00000000-0000-4000-8000-000000000002';
const ORG = 'aaaaaaaa-0000-4000-8000-000000000001';

export default defineAccessTests(schema, {
  users: { alice: { id: ALICE }, bob: { id: BOB } },
  rows: { org_members: [{ org_id: ORG, user_id: ALICE, role: 'owner' }] },
  tests: [
    { as: 'alice', op: 'select', table: 'projects', row: { org_id: ORG }, expect: 'allow' },
    { name: 'outsiders read nothing', as: ['bob', 'anon'], op: 'select', table: 'projects', row: { org_id: ORG }, expect: 'deny' },
    { as: 'bob', op: 'insert', table: 'projects', row: { org_id: ORG, created_by: BOB }, expect: 'deny' },
    { as: 'alice', op: 'update', table: 'projects', row: { org_id: ORG, created_by: ALICE }, changes: { name: 'New name' }, expect: 'allow' },
  ],
});
```

| Key | What it is |
| --- | --- |
| `users` | The people making requests, by name. `id` is `auth.uid()` (a uuid); `appRole` is `app_metadata.role`, what [`policy.hasRole`](/api/policy#hasrole) reads; `email` and `claims` go into the JWT. |
| `rows` | Rows that exist, per table: what `belongsTo`, `sharesTenant` and tenant scopes look up (memberships, profiles). A table left out is empty. |
| `tests` | One API request each: `as` (a key of `users`, `'anon'`, or an array of them), `op`, `table`, `row`, `expect: 'allow' \| 'deny'`, and an optional `name`. |

`row` is the existing row the request targets (`select`, `update`, `delete`) or the row being inserted (`insert`). An `update` also takes `changes`, the columns it sets. An `insert` takes `returning: true` when the app reads the row back (`.insert().select()`, what the SDK's `create` does): the SELECT policy then applies to the new row as well.

TypeScript checks the user names in `as`. Table and column names are checked when the file runs: a typo stops `simulate` with `ACCESS_TESTS_INVALID` and the path of each mistake (`tests[2].row.owner`), before any test is evaluated.

## Run them

```bash
npx accessnexus simulate          # exit 1 when an expectation fails
npx accessnexus simulate --json   # one JSON object, for agents and CI
```

```text
  ✓ alice can select projects  allowed
  ✓ outsiders read nothing (bob)  denied (zero rows)
  ✓ outsiders read nothing (anon)  denied (zero rows)
  ✗ bob cannot insert projects  allowed
      expected deny, got allow: insert WITH CHECK: passed
      insert WITH CHECK → true
        isAuthenticated() → true

  3 passed, 1 failed (4 tests)
  Policies no test exercises (2): projects.update, projects.delete
```

A failing test shows the clause and the rule that decided it; `--explain` prints that tree for passing tests too. The last line lists the policies no test touches: add a `deny` test for each one that guards something. Flags and the JSON shape: [CLI reference](/api/cli#simulate).

## What is simulated

The simulator evaluates the clauses Postgres evaluates for the statement, in the same order, from the same rules the SQL is generated from:

- the role each policy is granted `TO`: an anonymous request has no policy unless a branch can pass without a user, and no write policy without an explicit `policy.public()`;
- `USING` on existing rows and `WITH CHECK` on written rows, including [`policy.withCheck`](/api/policy#withcheck) modes and the [`definePermissions`](/guide/permissions) write pins;
- the SELECT policy that a filtered `UPDATE` or `DELETE` also needs, on the existing row and on the written row (an update that moves a row out of your own sight is an error);
- deny-all on a table without policies, and open access with `enableRLS: false`;
- the soft-delete guard and [`trigger.lockColumns`](/api/trigger#lockcolumns), including `unless`.

A denial reports how Postgres would refuse: an error (`42501`) or zero rows without an error, as in [How a denial shows](/guide/testing#how-a-denial-shows).

These answers are checked against a real Postgres: the package's own test suite runs every scenario of a 15-table schema through both the simulator and the generated SQL, and requires identical results.

## When a test is undecided

The simulator never guesses. A test is `undecided`, and fails the run, when:

- **the row leaves out a column a rule reads.** Set it (`null` for SQL NULL); the reason names the column.
- **a rule contains SQL it does not evaluate.** `policy.custom`, `matchesField` and `unless` are evaluated when they are logic over columns, literals and the caller: `=`, `<>`, `<` `>` on numbers, `AND` / `OR` / `NOT`, `IS [NOT] NULL`, `IS [NOT] DISTINCT FROM`, `IN (...)`, `= ANY (ARRAY[...])`, casts, `coalesce`, `lower` / `upper`, `auth.uid()`, `auth.jwt() ->> '...'`, `auth.role()`, `auth.email()`. Subqueries, `EXISTS`, other functions, `now()`, `LIKE` and arithmetic are not.

A rule that cannot be evaluated only matters when it could change the answer: `any([isOwner('user_id'), custom('EXISTS (...)')])` is still decided for the owner. For the rest, pass `--allow-undecided` and cover the rule with a [database test](/guide/testing).

In [Database mode](/guide/schema#database-mode) column types are not known to the schema, so values compare as written.

## What is not simulated

- Other triggers: `trigger.custom`, [`sameTenant`](/api/trigger#sametenant), [`memberOfTenant`](/api/trigger#memberoftenant), [`keepAtLeastOne`](/api/trigger#keepatleastone). An allowed write on a table that has them carries a note.
- Constraints (`check`, `unique`, foreign keys).
- RPCs and service-role code: `SECURITY DEFINER` bypasses RLS, so an RPC is its own way in. An invoker RPC runs under RLS, but its statements are its own: an `UPDATE` with no `WHERE`, for instance, is not held to the SELECT policy the way an API request is.
- Upserts (`ON CONFLICT`): test the insert and the update separately.
- A custom `BEFORE` trigger that rewrites the row (say, stamping `owner_id`): the simulator checks the row as sent, and says so in a note.
- Anything in the database the schema did not generate, such as policies created by hand. `push` refuses those (`FOREIGN_POLICIES`) until you replace them.
- Realtime channels and Edge Functions.

So a `deny` proven here holds for direct table access through the API, and an `allow` means RLS lets the request through. Paths through RPCs need a [database test](/guide/testing).

## In CI

```yaml
# .github/workflows/access.yml
name: access
on: [pull_request]
jobs:
  simulate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: npx accessnexus validate
      - run: npx accessnexus simulate
```

No service container and no secrets: the job only reads the schema.

::: warning
Do not weaken a test to make it pass. An `expect: 'deny'` that now gets `allow` is a leak the change introduced.
:::

## In a test runner

The same simulator is a function in `accessnexus/testing`:

```ts
import { createAccessSimulator } from 'accessnexus/testing';
import schema from './accessnexus.schema.js';

const ALICE = { id: '00000000-0000-4000-8000-000000000001' };
const ORG = 'aaaaaaaa-0000-4000-8000-000000000001';
const sim = createAccessSimulator(schema, { rows: { org_members: [{ org_id: ORG, user_id: ALICE.id, role: 'owner' }] } });

export const member = sim.check(ALICE, { op: 'select', table: 'projects', row: { org_id: ORG } });
export const visitor = sim.check(null, { op: 'select', table: 'projects', row: { org_id: ORG } });
// member.outcome === 'allow'; visitor.outcome === 'deny', visitor.denial === 'no_rows', visitor.reason says why
```

`runAccessTests(schema, tests)` runs a `defineAccessTests` definition and returns the same report as `simulate --json`.

## Access tests or database tests?

| | Access tests (`simulate`) | [Database tests](/guide/testing) (`accessnexus/testing`) |
| --- | --- | --- |
| Needs | the schema | Docker, a pushed schema, fixtures |
| Speed | milliseconds | seconds |
| Covers | RLS policies, soft-delete guard, `lockColumns` | everything Postgres runs: all triggers, constraints, RPCs |
| Raw SQL | a subset, the rest is `undecided` | all of it |
| Best for | a gate on every pull request | the paths the simulator cannot decide |

Use both: access tests for the access rules on every change, database tests for RPCs, custom triggers and SQL the simulator leaves undecided.

## A full example

`examples/saas-teams/accessnexus.access.ts` in the repository states the access rules of the multi-tenant example schema next to it (tenant isolation, roles, memberships, invitations) in about forty requests. Its [database suite](/guide/testing#a-full-suite) covers the invitation RPCs and the tenant triggers.
