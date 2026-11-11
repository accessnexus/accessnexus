# AccessNexus telemetry collector

A tiny Supabase project (one table, one view, one Edge Function) that receives the CLI's opt-in
telemetry. It is for maintainers; it is not part of the published `accessnexus` npm package.

## Deploy

Needs the Supabase CLI and a dedicated Supabase project (do not reuse a project with real data).

```bash
cd tools/telemetry-collector
supabase link --project-ref <ref>
supabase db push
supabase functions deploy collect --no-verify-jwt
```

The official collector URL is baked into the CLI as `DEFAULT_TELEMETRY_URL` in `src/cli/telemetry.ts`, so
users who opt in (`telemetry on`) need no configuration. To point a fork or a test deployment elsewhere, change
that constant, or set the override at run time:

```bash
export ACCESSNEXUS_TELEMETRY_URL=https://<ref>.supabase.co/functions/v1/collect
npx accessnexus telemetry on
```

`ACCESSNEXUS_TELEMETRY_URL=off` (or an empty string) disables sending entirely. Telemetry stays opt-in either way.

Smoke test (expects `204`):

```bash
curl -i -X POST "https://<ref>.supabase.co/functions/v1/collect" -H 'content-type: application/json' \
  -d '{"installId":"00000000-0000-4000-8000-000000000000","version":"0.0.0","command":"audit","mode":"B","findings":{"RLS_DISABLED":1},"initAfterAudit":false}'
```

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided by the platform; set no secrets.

## What it accepts

POST `application/json`, at most 4 KB, exactly the fields `buildPayload` produces (`installId` UUID,
`version`, `command` `audit|init`, `mode` such as `B` or `B+C`, `findings` map of finding id to positive
integer, `initAfterAudit` boolean). Unknown fields, bad types or oversize bodies are rejected (400/413).
More than 60 events per install id per hour get 429. Success is `204`. Validation lives in
`supabase/functions/collect/validate.ts` and is unit tested.

## What is stored

Table `audit_events`: install id (random UUID), CLI version, command, mode, finding counts by type,
`init_after_audit`, and the server receive time. The function never reads or stores the IP address or
user agent (Supabase platform request logs are separate; adjust log retention in your project if needed).
The table has RLS enabled and forced with no policies, and everything is revoked from `anon` and
`authenticated`: only the service role (the function) and you, in the dashboard SQL editor, can read it.

## Reading the phase 0 gate

In the SQL editor:

```sql
select * from audit_gate_metrics;
```

Columns: `audit_installs` (target 50), `init_after_audit_installs` (target 10), `gate_met`, and
`findings_by_type` (JSON of finding id to total count, highest first).
