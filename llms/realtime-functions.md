# AccessNexus: Realtime and Edge Functions

> Part of the agent reference. Read `../llms.txt` first: it has the rules, the workflow and the index of these files.

## Realtime (Postgres Changes, Broadcast, Presence)

- Table option `realtime: true` adds the table to the `supabase_realtime` publication (push
  applies `generated/policies/realtime.sql`); `realtime: false` removes it; leaving the key out
  leaves the publication alone (dashboard settings survive). Realtime delivers a row change
  only to users whose SELECT policy shows the row. `{ replicaIdentity: 'full' }` only helps on
  `enableRLS: false` tables: with RLS, `old` holds just the primary key anyway.
- Supabase does NOT apply RLS to DELETE events: every subscriber of a published table gets
  them, with the primary key only. Filters do not apply to DELETE either.
- `defineSchema(tables, { channels: { <name>: channel({...}) } })` declares PRIVATE
  Broadcast/Presence channels; each rule becomes an RLS policy on `realtime.messages`
  (`receive` = SELECT, `send` = INSERT), named `<prefix>_rt_<channel>_<broadcast|presence>_<receive|send>`.
  Push drops `<prefix>_rt_*` policies the schema no longer declares and never touches others;
  `channels: {}` removes all of them.
- `topic`: fixed (`'lobby'`) or prefix + one trailing parameter (`'project:{id}'`). With
  `table: 'projects'` the parameter is that table's primary key and EVERY rule also requires
  that the user can SELECT that row (checked as the user, so the table's RLS decides; a
  malformed key is denied, not an error).
- Rules: `true` (any signed-in user), `false`/omitted/`policy.none()` (nobody),
  `policy.isAuthenticated()`, `policy.public()` (anon too), `policy.hasRole(role)`,
  `policy.custom(sql)` (`{param}` = topic parameter as text, `realtime.topic()` = whole topic),
  `policy.any`/`policy.all`. Row rules (`isOwner`, `belongsTo`, `matchesField`, `withCheck`)
  are rejected (`CHANNEL_RULE_NOT_SUPPORTED`).

```ts
import { channel, defineSchema, policy, table } from 'accessnexus';

export default defineSchema({
  projects: table({
    columns: { id: 'uuid', owner_id: 'uuid', name: 'text' },
    primaryKey: 'id',
    policies: { select: policy.isOwner('owner_id'), insert: policy.isOwner('owner_id') },
    realtime: true, // client.projects.subscribe(...)
  }),
}, {
  channels: {
    project_room: channel({            // client.channels.project_room(projectId)
      topic: 'project:{id}',
      table: 'projects',               // only users who can read that project row
      broadcast: { receive: true, send: true },
      presence: { receive: true, send: true },
    }),
    announcements: channel({           // client.channels.announcements()
      topic: 'announcements',
      broadcast: { receive: policy.public(), send: policy.hasRole('admin') },
    }),
    inbox: channel({                   // client.channels.inbox(userId)
      topic: 'inbox:{user_id}',
      broadcast: { receive: policy.custom('{user_id} = (SELECT auth.uid())::text') },
    }),
  },
});
```

SDK: `client.<table>.subscribe(listener, { event?, filter?, onStatus? })` (realtime tables only)
returns an unsubscribe function; `change` is typed from the row (`eventType`, `new`, `old`
= primary key). `event: 'INSERT'|'UPDATE'|'DELETE'|'*'` narrows `change`. `filter` names
exactly ONE column (Realtime limit): `{ project_id: id }` (eq), `{ status: ['a','b'] }` (in),
`{ views: { gt: 10 } }` (`eq|neq|lt|lte|gt|gte|in`); two columns or `null` throw.
`client.channels.<name>(param)` returns the supabase-js `RealtimeChannel` created with
`{ config: { private: true } }` — use `.on('broadcast'|'presence', ...)`, `.subscribe()`,
`.send()`, `.track()`, `supabase.removeChannel(ch)`. A provider without `channel` throws.
`init --db-url` imports published tables as `realtime: true` and lists (does not import)
existing `realtime.messages` policies.

## Edge Functions (typed, validated handlers)

`defineSchema(tables, { functions: { '<name>': edgeFunction({ auth, input, output }) } })`.
`generate` writes (folder `output.functions`, default `./supabase/functions`):
- `_shared/accessnexus.ts` (DERIVED — never edit): per function `<Name>Input`, `<Name>Output` and a
  wrapper `<camelName>(handler)` built on `withSupabase` from `npm:@supabase/server@1`: it rejects
  callers without the credential `auth` requires (401), answers CORS, requires POST + a JSON object
  of exactly the `input` fields (400 `invalid_json` / `invalid_input` with `issues[]`), then calls
  `handler(input, ctx, req)`. `ctx.supabase` runs AS THE CALLER (RLS applies); `ctx.supabaseAdmin`
  bypasses RLS (filter by `ctx.userClaims` yourself). Return the output (JSON; nothing → 204) or a
  `Response`; `throw new FunctionError(status, code, message)`; other exceptions → 500 with a
  generic message.
- `<name>/index.ts` scaffold, written ONCE when missing (answers 501); then it is the user's code.
- `supabase/config.toml` (only if it exists): managed block `[functions.<name>] verify_jwt = ...`
  (`false` only when `auth` accepts `'none'`); the rest of the file is untouched.
Deploy with `supabase functions deploy` (push never deploys).
- `auth`: `'user'` (default; signed-in JWT), `'publishable'`, `'secret'` (servers/cron), `'none'`
  (anyone — webhooks verifying their own signature; `validate` warns `EDGE_FUNCTION_PUBLIC`), or an
  array (`'none'` last).
- `input`: field → column type (`'uuid'`, `'text?'`, `"enum('a','b')"`, `'varchar(20)'`, `'jsonb'`,
  `'int[]'`, ...; `?` = optional/nullable). `{}` = empty body. OMITTED = body left unread for the
  handler (`input` is undefined; read `await req.text()`, e.g. webhook signatures).
- `output`: fields, one column type, or `'void'`; omitted = unknown.
- Names: lowercase letters/digits joined by `-` or `_` (`invite-member`); SDK/wrapper name is
  camelCase (`inviteMember`).

```ts
import { defineSchema, edgeFunction, policy, table } from 'accessnexus';

export default defineSchema({
  invitations: table({
    columns: { id: 'uuid', org_id: 'uuid', email: 'text' },
    primaryKey: 'id',
    policies: { select: policy.isAuthenticated(), insert: policy.isAuthenticated() },
  }),
}, {
  functions: {
    'invite-member': edgeFunction({
      auth: 'user',
      input: { org_id: 'uuid', email: 'text', role: "enum('admin','member')", message: 'text?' },
      output: { invitation_id: 'uuid' },
    }),
    'stripe-webhook': edgeFunction({ auth: 'none', output: 'void' }), // reads the raw body itself
  },
});
```

Implement `supabase/functions/invite-member/index.ts`:
`export default { fetch: inviteMember(async (input, ctx) => { ...; return { invitation_id } }) }`
(import `{ FunctionError, inviteMember } from '../_shared/accessnexus.ts'`).
SDK: `db.functions.inviteMember(input, { headers?, region? }?)` → `{ data: Output | null, error }`
via `supabase.functions.invoke(name, { body, method: 'POST' })` (sends the user's JWT); on failure
`await error.context.json()` is `{ error: { code, message, issues? } }`. React Query:
`q.functions.<name>.query(input)` / `.mutation()` (invalidates every query).
