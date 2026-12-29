# AccessNexus: Triggers and Postgres functions

> Part of the agent reference. Read `../llms.txt` first: it has the rules, the workflow and the index of these files.

## trigger.* builders

```ts
import { trigger } from 'accessnexus';

// BEFORE UPDATE: sets updated_at = NOW()
export const touch = trigger.updatedAt('updated_at');
// BEFORE DELETE: sets deleted_at = NOW() and cancels the delete
// (table option softDelete: 'deleted_at' adds this automatically)
export const softDelete = trigger.softDelete('deleted_at');
// AFTER INSERT/UPDATE/DELETE: inserts into audit_log (see the audit-log recipe)
export const audit = trigger.auditLog({ table: 'audit_log' });
// BEFORE UPDATE: API users cannot change these columns (RLS is row-level, not column-level)
export const freezeOwner = trigger.lockColumns({ columns: ['owner_id', 'org_id'] });
// Lock every column except status/position, unless the SQL condition holds (NEW/OLD available)
export const statusOnly = trigger.lockColumns({
  name: 'assignee_scope', // needed when a table has two lockColumns triggers
  except: ['status', 'position'],
  unless: "EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = OLD.org_id AND m.user_id = (SELECT auth.uid()) AND m.role = 'admin')",
});
// Custom PL/pgSQL; events: before_/after_ + insert/update/delete; forEach: 'row' | 'statement'
export const lowerEmail = trigger.custom({
  name: 'lowercase_email',
  events: ['before_insert', 'before_update'],
  when: 'NEW.email IS NOT NULL',
  functionBody: 'NEW.email = lower(NEW.email); RETURN NEW;',
});
// security: 'definer' runs as the owner and bypasses RLS — only for trusted side effects
export const addCreator = trigger.custom({
  name: 'add_creator_as_owner',
  events: ['after_insert'],
  security: 'definer',
  functionBody: "INSERT INTO public.team_members (team_id, user_id, role) VALUES (NEW.id, NEW.created_by, 'owner'); RETURN NEW;",
  writes: ['team_members'], // React Query: teams.create() also refreshes team_members
});
// The last owner of a team cannot leave or be demoted; deleting the team still cascades.
// SECURITY DEFINER, rows of the scope locked during the check; SQLSTATE 23514.
export const keepOwner = trigger.keepAtLeastOne({ column: 'role', value: 'owner', scope: 'team_id', parent: 'teams.id' });
// Foreign keys ignore RLS: project_id must be a project of the SAME team (NULL allowed); 23503.
export const sameTeam = trigger.sameTenant({ column: 'project_id', references: 'projects', tenantColumn: 'team_id' });
// assignee_id must be a member of the row's team (NULL allowed); 23503.
export const assigneeIsMember = trigger.memberOfTenant({
  column: 'assignee_id',
  tenant: { table: 'team_members', userColumn: 'user_id', tenantColumn: 'team_id' },
});
// On the profiles table: a row per new auth user (AFTER INSERT ON auth.users, definer, ON CONFLICT DO NOTHING).
export const profileOnSignUp = trigger.onAuthUserCreated({
  columns: { id: 'NEW.id', display_name: "split_part(NEW.email, '@', 1)" },
});
```

`sameTenant` / `memberOfTenant` run as the writer (INVOKER): a row they cannot see counts as
missing, so they never reveal other tenants' ids. `validate` warns `TENANT_PARENT_UNCHECKED`
for a tenant row pointing at another tenant-scoped table without `sameTenant` on that column.

`trigger.auditLog` and `trigger.softDelete` functions are `SECURITY DEFINER` with
`SET search_path = pg_catalog, public, pg_temp` and schema-qualified targets: the audit table keeps
`insert: policy.none()` (users cannot forge entries). A soft delete is authorized by the
DELETE policy: the generated guard rejects any plain UPDATE by an API user that sets or
clears the soft-delete column (so the UPDATE policy cannot be used to soft-delete or restore);
restore rows with the service role or a `security: 'definer'` RPC. `trigger.lockColumns`
raises SQLSTATE 42501 when a locked column changes (message `<table>.<column> cannot be
changed`, HINT `accessnexus:locked_column:<table>.<column>`, so the SDK's `isLockedColumn(error)`
tells it from an RLS denial); it never blocks the service role,
SECURITY DEFINER code or columns kept by `trigger.updatedAt`. `updatedAt`, `lockColumns` and
`trigger.custom` run as the writing user (INVOKER, RLS applies to what they read/write)
unless `security: 'definer'`. In a definer body schema-qualify tables (`public.team_members`).

Soft-deleted rows stay visible through RLS (only the SDK filters them). To hide them from raw
API reads too, add the condition to `select`, e.g.
`policy.all([policy.isOwner('author_id'), policy.custom('deleted_at IS NULL')])`.

## rpc (Postgres functions)

Pass RPCs as the second argument of `defineSchema`. With a `body`, AccessNexus emits
`CREATE OR REPLACE FUNCTION` (defaults: `plpgsql`, `SECURITY INVOKER`, volatile, pinned
`search_path`, returns `void` when `returns` is omitted) and a typed `client.rpc.<name>()`.
`rpc({ args, returns })` without body only types the client (no SQL); `rpc()` is a marker for
Database mode.
`returns` is a column type, `'void'`, `{ table: { col: 'type', ... } }` (→ `RETURNS TABLE(...)`,
SDK `Returns: { col: T; ... }[]` like `supabase gen types`; `'text?'` → `string | null`) or
`{ setof: 'table_name' }` (→ `RETURNS SETOF table_name`, SDK `Returns: Row[]` of that table) /
`{ setof: 'uuid' }` (a column type → `string[]`). Without `returns` the SDK type is `unknown`.
Bad shapes are `INVALID_RPC_RETURNS`. Postgres cannot change a function's result type or
argument names with `CREATE OR REPLACE`, so each generated function is preceded by a guard
that `DROP FUNCTION`s it (no CASCADE) when they differ; an unchanged function is never
dropped. It runs inside push's transaction: if a policy, view or function depends on it the
DROP fails and nothing is applied (change the dependent first, or give the new version
another name); the live plan reports it as a changed function (`returns`), not a drop.
Changing argument types creates a new overload (the old one stays). `security: 'definer'` bypasses RLS — check `(SELECT auth.uid())` yourself
(and reject anonymous callers). For definer RPCs AccessNexus revokes EXECUTE from `PUBLIC` and
`anon` and grants it to `authenticated` and `service_role`; pass `allowAnon: true` to keep
anon. Invoker RPCs keep Supabase's default (callable by `anon` and `authenticated`; RLS
applies inside). `validate` warns `UNWRAPPED_AUTH_CALL` for a bare `auth.uid()` in a body.
An argument is a type or `{ type, default }` with a raw SQL default
(`args: { p_limit: { type: 'int', default: '20' } }` → `p_limit INTEGER DEFAULT 20`; callers may
omit it, the client type marks it optional). After one argument with a default, every following
one needs a default too (`INVALID_DEFAULT`).
`volatility: 'volatile' | 'stable' | 'immutable'` (default volatile; `immutable: true` is an
alias, a contradicting pair is `RPC_VOLATILITY_CONFLICT`). Declare read-only helpers used in
RLS policies `'stable'`: a VOLATILE function in a policy is re-evaluated per row instead of
once per query. `set: { row_security: 'off', work_mem: '64MB' }` emits `SET key = 'value'`
(keys must be GUC names, values strings, `INVALID_FUNCTION_SET` otherwise). `search_path`
is always pinned to `pg_catalog, public, pg_temp`; a different `set.search_path` is ignored
(`SEARCH_PATH_PINNED` warning). `trigger.custom` accepts the same `set`.

```ts
import { defineSchema, policy, rpc, table } from 'accessnexus';

export default defineSchema({
  todos: table({
    columns: { id: 'uuid', user_id: 'uuid', done: 'boolean' },
    primaryKey: 'id',
    references: { user_id: 'auth.users.id' },
    policies: {
      select: policy.isOwner('user_id'),
      insert: policy.isOwner('user_id'),
      update: policy.isOwner('user_id'),
      delete: policy.isOwner('user_id'),
    },
  }),
}, {
  rpcs: {
    count_open_todos: rpc({
      returns: 'int',
      language: 'sql',
      body: 'SELECT count(*)::int FROM todos WHERE user_id = (SELECT auth.uid()) AND NOT done;',
    }),
    complete_all: rpc({
      args: { p_user: 'uuid' },
      body: 'UPDATE todos SET done = true WHERE user_id = p_user AND p_user = (SELECT auth.uid());',
    }),
    my_todo_counts: rpc({
      returns: { table: { done: 'boolean', total: 'int' } }, // SDK: { done: boolean; total: number }[]
      language: 'sql',
      volatility: 'stable',
      body: 'SELECT done, count(*)::int FROM todos WHERE user_id = (SELECT auth.uid()) GROUP BY done;',
    }),
    open_todos: rpc({
      returns: { setof: 'todos' }, // SDK: Row[] of todos
      language: 'sql',
      volatility: 'stable',
      body: 'SELECT * FROM todos WHERE user_id = (SELECT auth.uid()) AND NOT done;',
    }),
    reset_my_todos: rpc({
      security: 'definer', // bypasses RLS: check the caller first
      body: `IF (SELECT auth.uid()) IS NULL THEN RAISE EXCEPTION 'sign in first' USING ERRCODE = '42501'; END IF;
             DELETE FROM public.todos WHERE user_id = (SELECT auth.uid());`,
    }),
  },
});
```

## Let a user change only some columns

RLS decides WHICH rows a user may update, never WHICH columns: `update: 'own'` on an
assignee also lets them rewrite the title, the assignee or the tenant. Lock the rest with
`trigger.lockColumns` (BEFORE UPDATE, compares OLD and NEW):

```ts
import { defineSchema, policy, table, trigger } from 'accessnexus';

export default defineSchema({
  tickets: table({
    columns: {
      id: 'uuid',
      org_id: 'uuid',
      reporter_id: 'uuid',
      assignee_id: 'uuid?',
      title: 'text',
      status: { type: "enum('open','doing','done')", default: "'open'" },
    },
    primaryKey: 'id',
    references: { reporter_id: 'auth.users.id', assignee_id: 'auth.users.id' },
    triggers: [
      // Nobody re-attributes a ticket or moves it to another org
      trigger.lockColumns({ name: 'lock_identity', columns: ['reporter_id', 'org_id'] }),
      // The assignee may only change status; the reporter may change anything else
      trigger.lockColumns({
        name: 'assignee_scope',
        except: ['status'],
        unless: 'OLD.reporter_id = (SELECT auth.uid())',
      }),
    ],
    policies: {
      select: policy.any([policy.isOwner('reporter_id'), policy.isOwner('assignee_id')]),
      insert: policy.isOwner('reporter_id'),
      update: policy.any([policy.isOwner('reporter_id'), policy.isOwner('assignee_id')]),
      delete: policy.isOwner('reporter_id'),
    },
  }),
});
```

For a multi-step change that must stay consistent, prefer a `security: 'definer'` RPC that
checks the caller and updates only what it should.

## Audit log

`trigger.auditLog({ table })` inserts `(table_name, operation, old_data, new_data,
changed_at)` into the audit table from a `SECURITY DEFINER` function, so the audit table needs
exactly those columns (others nullable or defaulted) and should block API inserts with
`policy.none()`. `validate` reports `AUDIT_TABLE_MISMATCH` (wrong columns, an error) and
`AUDIT_INSERT_OPEN` (users could forge entries, a warning).

```ts
import { defineSchema, policy, table, trigger } from 'accessnexus';

export default defineSchema({
  invoices: table({
    columns: { id: 'uuid', owner_id: 'uuid', amount: 'decimal' },
    primaryKey: 'id',
    references: { owner_id: 'auth.users.id' },
    triggers: [trigger.auditLog({ table: 'audit_log' })],
    policies: {
      select: policy.isOwner('owner_id'),
      insert: policy.isOwner('owner_id'),
      update: policy.isOwner('owner_id'),
      delete: policy.none(),
    },
  }),
  audit_log: table({
    columns: {
      id: 'bigint',
      table_name: 'text',
      operation: 'text',
      old_data: 'jsonb?',
      new_data: 'jsonb?',
      changed_at: { type: 'timestamptz', default: 'now()' },
    },
    primaryKey: 'id',
    policies: {
      select: policy.hasRole('admin'),   // platform staff (app_metadata.role)
      insert: policy.none(),             // only the trigger writes (SECURITY DEFINER)
      update: policy.none(),             // append-only
      delete: policy.none(),
    },
  }),
});
```
