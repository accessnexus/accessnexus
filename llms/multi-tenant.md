# AccessNexus: Orgs, teams, roles and invitations

> Part of the agent reference. Read `../llms.txt` first: it has the rules, the workflow and the index of these files.

## Multi-tenant building blocks (defineEnum, tenantInvitations)

`defineEnum(name, values)` declares ONE Postgres enum shared by columns and RPCs (no casts
between per-column `enum(...)` types). Register it in `defineSchema(tables, { enums: [e] })`;
use `e.type` / `e.nullable` (the strings `'enum:<name>'` / `'enum:<name>?'`) as column types,
RPC `args` and `returns.table` types. The SDK types it as a union and `Database['public']
['Enums'][<name>]`. RPC types may also be `'table.column'` (that column's type, enum union
included). `validate`: `UNKNOWN_ENUM` for an undeclared name.

`tenantInvitations({ tenant, tenantTable, tenantNameColumn?, roles, inviterRoles,
requireConfirmedEmail? = true, table? = 'invitations', rpcNames? })` returns `{ table, rpcs }`:
- table `invitations(id, <tenantColumn>, email, role, invited_by, created_at)`, unique
  (tenant, email). Policies: inviters (keys of `inviterRoles`) insert invites in their own
  name for the roles they may hand out, read and revoke their tenant's invites; the invitee
  (JWT e-mail) reads and declines theirs; nobody updates.
- `accept_invitation(p_invitation uuid) → uuid` (definer): signed-in, e-mail confirmed
  (`auth.users.email_confirmed_at`), matching e-mail → joins with the invited role, consumes
  the invite, returns the tenant id. Errors: 42501 (anon / unconfirmed), P0002 (not found).
- `my_invitations()` (definer, stable): the caller's invites with `tenant_name` (rename it with
  `tenantNameAlias: 'org_name'` to keep an existing RPC's result shape; they cannot
  read the tenant yet).

```ts
import { defineEnum, defineSchema, policy, table, tenantInvitations } from 'accessnexus';

export const memberRole = defineEnum('member_role', ['owner', 'admin', 'member', 'viewer']);

const invites = tenantInvitations({
  tenant: { table: 'org_members', userColumn: 'user_id', tenantColumn: 'org_id', roleColumn: 'role' },
  tenantTable: 'orgs',
  tenantNameColumn: 'name',
  roles: memberRole,
  inviterRoles: { owner: ['admin', 'member', 'viewer'], admin: ['member', 'viewer'] },
});

export default defineSchema({
  orgs: table({ columns: { id: 'uuid', name: 'text' }, primaryKey: 'id', policies: { select: policy.isAuthenticated() } }),
  org_members: table({
    columns: { id: 'uuid', org_id: 'uuid', user_id: 'uuid', role: { type: memberRole.type, default: "'member'" } },
    primaryKey: 'id',
    references: { org_id: 'orgs.id', user_id: 'auth.users.id' },
    indexes: [{ columns: ['org_id', 'user_id'], unique: true }],
    policies: { select: policy.isOwner('user_id'), insert: policy.none() },
  }),
  invitations: invites.table,
}, { enums: [memberRole], rpcs: { ...invites.rpcs } });
```

A complete multi-tenant schema built from these pieces (and its RLS test suite) ships in the
repository as `examples/saas-teams/` (it imports `'accessnexus'`: copy it as is).

## Multi-tenant with roles (teams)

Roles live in the membership table (`team_members.role`). The team creator becomes its first
owner through a `security: 'definer'` AFTER INSERT trigger on `teams` — not through an INSERT
rule on `team_members`, which a creator removed by the other owners could replay to rejoin.
Owners add anyone, editors may only add plain members (so nobody can promote themselves).
`definePermissions` pins writes: `projects.created_by` must be the creator and a project can
never move to a team the user is not in; `lockColumns` keeps who/where a row belongs fixed.

```ts
import { definePermissions, defineSchema, policy, table, trigger } from 'accessnexus';

const permissions = definePermissions({
  roles: ['owner', 'editor', 'member'],
  tenant: { table: 'team_members', userColumn: 'user_id', tenantColumn: 'team_id', roleColumn: 'role' },
  resources: {
    teams: {
      ownerColumn: 'created_by',
      tenantColumn: 'id',                          // the row IS the tenant
      read: { any: ['own', { scope: 'tenant' }] },  // creator sees it before joining
      create: '*',                                  // + created_by = auth.uid()
      update: { scope: 'tenant', roles: ['owner'] },
      delete: { scope: 'tenant', roles: ['owner'] },
    },
    projects: {
      ownerColumn: 'created_by',
      tenantColumn: 'team_id',
      read: { scope: 'tenant' },
      create: { scope: 'tenant', roles: ['owner', 'editor'] },
      update: { any: ['own', { scope: 'tenant', roles: ['owner'] }] },
      delete: { scope: 'tenant', roles: ['owner'] },
    },
  },
});

/** Current user is a member of the row's team (optionally with one of `roles`). */
function teamMember(roles?: string[]) {
  return policy.belongsTo('team_id', {
    table: 'team_members', foreignKey: 'team_id', localKey: 'user_id',
    ...(roles ? { where: { role: roles } } : {}),
  });
}

export default defineSchema({
  teams: table({
    columns: { id: 'uuid', name: 'text', created_by: 'uuid' },
    primaryKey: 'id',
    references: { created_by: 'auth.users.id' },
    triggers: [
      // The creator becomes the first owner (runs as the table owner, bypassing RLS)
      trigger.custom({
        name: 'add_creator_as_owner',
        events: ['after_insert'],
        security: 'definer',
        functionBody: "INSERT INTO public.team_members (team_id, user_id, role) VALUES (NEW.id, NEW.created_by, 'owner'); RETURN NEW;",
      }),
      trigger.lockColumns({ columns: ['created_by'] }),
    ],
    policies: permissions.policiesFor('teams'),
  }),
  team_members: table({
    columns: { id: 'uuid', team_id: 'uuid', user_id: 'uuid', role: "enum('owner','editor','member')" },
    primaryKey: 'id',
    references: { team_id: 'teams.id', user_id: 'auth.users.id' },
    onDelete: { team_id: 'cascade' },                     // deleting a team removes its memberships
    indexes: [{ columns: ['team_id', 'user_id'], unique: true }],
    triggers: [trigger.lockColumns({ columns: ['team_id', 'user_id'] })], // owners change roles only
    policies: {
      // Own rows too: INSERT ... RETURNING (what the SDK's create does) must see the new row
      select: policy.any([teamMember(), policy.isOwner('user_id')]),
      insert: policy.any([
        teamMember(['owner']),                                                     // owners add anyone
        policy.all([teamMember(['editor']), policy.custom("role = 'member'")]),    // editors add members only
      ]),
      update: teamMember(['owner']),
      delete: policy.any([teamMember(['owner']), policy.isOwner('user_id')]),     // owners remove, anyone leaves
    },
  }),
  projects: table({
    columns: { id: 'uuid', team_id: 'uuid', created_by: 'uuid', name: 'text' },
    primaryKey: 'id',
    references: { team_id: 'teams.id', created_by: 'auth.users.id' },
    onDelete: { team_id: 'cascade' },
    triggers: [trigger.lockColumns({ columns: ['created_by', 'team_id'] })],
    policies: permissions.policiesFor('projects'),
  }),
});
```

App flow: `db.teams.create({ name, created_by: user.id })` — the creator is now an owner.
Then owners add people with `db.team_members.create({ team_id, user_id, role })`.
This direct add is fine here because co-members see nothing personal about each other. If
co-members can read each other's profiles (email, name), switch to invitations — see
"Visibility derived from sharing a tenant" in the RLS rules of `../llms.txt`.

Trade-off: `teams.read` includes `'own'` so the creator can read the row the SDK's `create`
returns (`INSERT ... RETURNING` is checked before the AFTER INSERT membership exists). A
creator later removed from the team therefore still sees that one `teams` row (its name),
never its projects or members. If the team name itself is sensitive, drop `'own'` from
`read` and create teams with `db.teams.create(...)` ignoring the returned row (or through a
`security: 'definer'` RPC that inserts and returns the id).

## Child of a tenant resource (tasks under projects)

RLS checks each row against its OWN tenant column, and foreign keys are checked without
RLS. So `tasks` needs its own `org_id` (denormalized, so `belongsTo` can check it), and
something must keep `tasks.org_id` equal to the project's `org_id` — otherwise a member of
org A can create a task in A that points at org B's project (probing B's ids, attaching
rows that cascade with B's data). `validate` warns `TENANT_PARENT_UNCHECKED` when the guard
is missing. Guard it with `trigger.sameTenant` (BEFORE INSERT/UPDATE) and freeze both columns:

```ts
import { defineSchema, policy, table, trigger } from 'accessnexus';

const member = policy.belongsTo('org_id', { table: 'org_members', foreignKey: 'org_id', localKey: 'user_id' });
const memberPolicies = { select: member, insert: member, update: member, delete: member };

export default defineSchema({
  orgs: table({
    columns: { id: 'uuid', name: 'text' },
    primaryKey: 'id',
    policies: { select: policy.belongsTo('id', { table: 'org_members', foreignKey: 'org_id', localKey: 'user_id' }) },
  }),
  org_members: table({
    columns: { id: 'uuid', org_id: 'uuid', user_id: 'uuid', role: "enum('admin','member')" },
    primaryKey: 'id',
    references: { org_id: 'orgs.id', user_id: 'auth.users.id' },
    indexes: [{ columns: ['org_id', 'user_id'], unique: true }],
    policies: { select: policy.isOwner('user_id') }, // writes: service role / definer RPCs only
  }),
  projects: table({
    columns: { id: 'uuid', org_id: 'uuid', name: 'text' },
    primaryKey: 'id',
    references: { org_id: 'orgs.id' },
    triggers: [trigger.lockColumns({ columns: ['org_id'] })],
    policies: memberPolicies,
  }),
  tasks: table({
    columns: { id: 'uuid', org_id: 'uuid', project_id: 'uuid', title: 'text' },
    primaryKey: 'id',
    references: { org_id: 'orgs.id', project_id: 'projects.id' },
    onDelete: { project_id: 'cascade' },
    triggers: [
      // Runs as the writing user (INVOKER): a project of another org is invisible
      // through RLS, so it is reported exactly like a project that does not exist (23503).
      trigger.sameTenant({ column: 'project_id', references: 'projects', tenantColumn: 'org_id' }),
      trigger.lockColumns({ name: 'lock_tenant', columns: ['org_id', 'project_id'] }),
    ],
    policies: memberPolicies,
  }),
});
```

The same applies to any deeper level (comments under tasks: check `tasks.org_id`).

## Required column on a table with data (e.g. a new tenant column)

`ALTER TABLE ... ADD COLUMN x NOT NULL` fails on a table with rows (`generate`/`diff` warn
`NOT_NULL_COLUMN_ADDED`; the live plan blocks with `NOT_NULL_ON_NON_EMPTY_TABLE` and the row
count). Do it in steps, in ONE push:
1. Add the column nullable (`org_id: 'uuid?'`) and run `generate`.
2. `npx accessnexus migration data backfill_task_org` and write the backfill in the created
   file, e.g. `UPDATE public.tasks t SET org_id = (SELECT m.org_id FROM public.org_members m
   WHERE m.user_id = t.user_id LIMIT 1) WHERE t.org_id IS NULL;` (runs as the push user, RLS
   bypassed).
3. Make it required (`org_id: 'uuid'`) and run `generate` (a `SET NOT NULL` migration;
   `riskyChanges` shows `column_nullability_tightened` against a database that has the column).
4. `diff --against-db`, then `push`: nullable → backfill → NOT NULL apply in timestamp order.
Already generated the NOT NULL migration and not pushed it? `npx accessnexus migration discard`
(checks the database never applied it), change the schema, `generate` again — or change the
schema first and run `migration amend` (discard + generate in one step).

## Workspace list for a user (orgs they belong to)

With `orgs.read: { any: ['own', { scope: 'tenant' }] }` the creator keeps reading the org row
even after being removed (`own`). List workspaces through memberships, not `orgs` alone:
`db.org_members.findMany({ user_id: me }, { include: { org: true } })` (org_members needs a
select policy that shows the user's own rows: `policy.isOwner('user_id')`).

## The invitee sees the org name before joining

They cannot read `orgs` yet. Use `tenantInvitations({ ..., tenantNameColumn: 'name' })`:
`db.rpc.my_invitations()` returns `{ id, org_id, tenant_name, role, created_at }[]`, and
`db.rpc.accept_invitation({ p_invitation })` joins (see "Multi-tenant building blocks" above).
