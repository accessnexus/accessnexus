# AccessNexus: The generated SDK

> Part of the agent reference. Read `../llms.txt` first: it has the rules, the workflow and the index of these files.

## Generated SDK

`createAccessNexusClient(supabase)` wraps a supabase-js client (`createClient`, or
`createBrowserClient`/`createServerClient` from @supabase/ssr) with typed per-table accessors:
`findMany(filter?, { columns?, include? })`, `findOne(filter, { columns?, include? })`,
`findById(id, { columns?, include? })`, `create(row)`, `update(id, patch)`, `delete(id)` (a
real DELETE; on soft-delete tables the trigger sets the column instead, so the DELETE policy
decides), `updateOne(filter, patch, { columns? })`, `updateMany(filter, patch, { columns? })`,
`deleteOne(filter, { columns? })`, `deleteMany(filter, { columns? })`, plus
`rpc.<name>(args)` and `auth`. Results are `{ data, error }` like supabase-js. Realtime tables
also get `subscribe(...)` and declared channels `channels.<name>(param)` (see `realtime-functions.md`);
declared Edge Functions are `functions.<camelName>(input)` (see `realtime-functions.md`).
- NO SILENT DENIALS: `update(id)`, `delete(id)`, `updateOne` and `deleteOne` return
  `error.code === 'ACCESSNEXUS_NOT_FOUND_OR_DENIED'` (`{ code, message, details: { table,
  method, id | filter }, hint }`) when no row was changed — the row does not exist, or RLS
  hides it / does not let this user change it. `delete(id)` counts affected rows; on a
  softDelete table it checks the live row before and after (gone = deleted). Helpers exported
  by client.ts: `isNotFoundOrDenied(error)`, `isAccessDenied(error)` (that, or SQLSTATE 42501:
  INSERT/WITH CHECK rejected, definer RPC check), `isLockedColumn(error)` (trigger.lockColumns),
  `NOT_FOUND_OR_DENIED`. `updateMany`/`deleteMany` still return `[]` when nothing matches.
- `updateOne` = `.update(patch).match(filter).select(columns).maybeSingle()`: one round trip
  — update by any unique column (`{ slug }`); more than one match is PGRST116 and nothing is
  written. `updateMany` returns `Row[]`. `deleteOne`/`deleteMany` return the deleted rows
  (DELETE ... RETURNING, so only rows the SELECT policy shows); on a softDelete table
  `deleteOne` returns the row as it was, `deleteMany` returns `[]` (the trigger turns the
  DELETE into an UPDATE). On softDelete tables all four touch live rows only. The filter is REQUIRED: keys must be columns and values their types,
  `{}` does not compile (`RowFilter`), and an empty filter (or all values `undefined`) throws
  `[AccessNexus] <table>.<method>: the filter must name at least one column` before any request.
- `findOne` = `.match(filter).maybeSingle()`, `findById` = `.eq(pk, id).maybeSingle()`: a
  missing/invisible row is `{ data: null, error: null }` (not an error); more than one
  `findOne` match is an error (PGRST116), so filter on a unique column.
- `columns: ['id', 'name']` sends `select('id, name')` and types the rows as
  `Pick<Row, 'id' | 'name'>`; unknown column names do not compile. Empty array = `*`.
- `include` embeds tables declared in `references` (combines with `columns`).
- `auth` is typed as the provider's own `auth` (`TClient['auth']`), so
  `db.auth.signInWithOAuth(...)` typechecks. Name the client type with
  `AccessNexusClient<SupabaseClient<Database>>` (bare `AccessNexusClient` has `auth: unknown`).
- `json`/`jsonb` are typed `Json` (exported; identical to Supabase's `Json`). Manual-mode row
  types are type aliases matching `supabase gen types` for the same table (assignable both
  ways); in Database mode Row/Insert/Update are your `Database['public']['Tables'][t]` types.
RLS still applies: the SDK runs as the signed-in user.
`<Table>Create` types make nullable columns, columns with a `default` and an auto-generated
(uuid/bigint) primary key optional; everything else is required.

```ts
import { createClient } from '@supabase/supabase-js';
import { createAccessNexusClient } from './generated/sdk/client.js';

const db = createAccessNexusClient(createClient('https://xyz.supabase.co', 'public-anon-key'));

export async function example(userId: string) {
  const { data: me } = await db.profiles.findById(userId); // null when missing
  const { data: owner } = await db.profiles.findOne({ email: 'owner@example.com' }, { columns: ['id', 'name'] });
  const { data: projects } = await db.projects.findMany({ org_id: 'some-org-id' }, { include: { org: true } });
  await db.profiles.update(userId, { name: 'New name' });
  const { data: renamed } = await db.projects.updateOne({ id: 'some-project-id', org_id: 'some-org-id' }, { name: 'Renamed' }, { columns: ['id', 'name'] });
  const { data: stats } = await db.rpc.get_org_dashboard({ p_org_id: 'some-org-id' });
  return { me, owner, projects, renamed, stats };
}
```

## TanStack Query helpers (adapterOptions.reactQuery: true)

`generate` also writes `<sdk>/react-query.ts` (needs `@tanstack/react-query` v5 in the app;
same file in manual and Database mode). `createAccessNexusQueries(client, { queryClient? })`:
- `q.<table>.findMany|findOne|findById(...)` → `queryOptions({ queryKey, queryFn })`, same
  args/generics as the client (`columns`/`include` narrow `data`). Use with `useQuery`,
  `useSuspenseQuery`, `prefetchQuery`, `getQueryData(opts.queryKey)`.
- `q.<table>.create|update|delete|updateOne|updateMany|deleteOne|deleteMany()` → mutation
  options. Variables: `create(row)`, `update({ id, data })`, `delete(id)`,
  `updateOne|updateMany({ filter, data })`, `deleteOne|deleteMany(filter)`.
- `q.rpc.<name>.query(args)` (read) / `q.rpc.<name>.mutation()` (write).
- `queryFn`/`mutationFn` throw the Supabase error object as-is (PostgrestError: `code`,
  `message`); lists resolve to `[]`, findOne/findById to `null` when no visible row.
- With `queryClient`, mutations invalidate on success: the table + tables that embed it via
  `include`; RPC mutations invalidate everything (`accessNexusKeys.all` = `['accessnexus']`).
  Without it, nothing is invalidated. Keys: `accessNexusKeys.<table>.all|list|one|byId`.
- Extend by spreading: `useQuery({ ...q.tasks.findById(id), enabled: !!id })`. A spread
  `onSuccess` replaces the generated invalidation.

```tsx
import { QueryClient, useMutation, useQuery } from '@tanstack/react-query';
import { createAccessNexusQueries } from './generated/sdk/react-query.js';
import { accessnexus } from './generated/sdk/index.js';

const q = createAccessNexusQueries(accessnexus, { queryClient: new QueryClient() });
const tasks = useQuery(q.tasks.findMany({ project_id: projectId }, { include: { project: true } }));
const create = useMutation(q.tasks.create());
// RETURNS TABLE / SETOF rpcs: data is Row[] (never null)
// realtime tables: refresh queries on every change (returns the unsubscribe)
useEffect(() => q.tasks.invalidateOnChange({ filter: { project_id: projectId } }), [projectId]);
```

## SupabaseAdapter (programmatic generation)

Pure functions returning `{ path, content }`; the CLI uses them. Useful in tests.

```ts
import { SupabaseAdapter } from 'accessnexus';
import schema from './accessnexus.schema.js';

const adapter = new SupabaseAdapter({ policyPrefix: 'accessnexus', deterministic: true });
const policies = adapter.generatePolicies(schema);   // <table>_rls.sql
const triggers = adapter.generateTriggers(schema);   // <table>_triggers.sql
const migration = adapter.generateMigrations(schema); // 001_initial.sql (full DDL)
const rpcs = adapter.generateRpcs(schema);           // rpcs.sql
const sdk = adapter.generateClient(schema);          // types.ts + client.ts (+ react-query.ts)

export const files = [...policies, ...triggers, ...migration, ...rpcs, ...sdk].map((f) => f.path);
```
