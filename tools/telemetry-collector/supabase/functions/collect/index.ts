// Deno Edge Function: receives AccessNexus opt-in telemetry. Deployed with verify_jwt = false
// (the CLI sends no JWT); all input is validated against a strict allowlist. Stores no IP or user agent.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { MAX_BODY_BYTES, validateBody } from './validate.ts';

declare const Deno: { env: { get(k: string): string | undefined }; serve(h: (req: Request) => Response | Promise<Response>): void };

const MAX_EVENTS_PER_HOUR = 60;

const reply = (status: number, body?: string) =>
  new Response(body ? JSON.stringify({ error: body }) : null, { status, headers: body ? { 'content-type': 'application/json' } : undefined });

Deno.serve(async (req) => {
  if (req.method !== 'POST') return reply(405, 'method not allowed');
  if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return reply(415, 'expected application/json');
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) return reply(413, 'body too large');

  let raw: string;
  try { raw = await req.text(); } catch { return reply(400, 'unreadable body'); }
  const result = validateBody(raw);
  if (!result.ok) return reply(result.error === 'body too large' ? 413 : 400, result.error);
  const e = result.event;

  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) return reply(500, 'server misconfigured');
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

  const since = new Date(Date.now() - 3600_000).toISOString();
  const { count, error: countErr } = await db
    .from('audit_events')
    .select('id', { count: 'exact', head: true })
    .eq('install_id', e.installId)
    .gte('received_at', since);
  if (countErr) return reply(500, 'internal error');
  if ((count ?? 0) >= MAX_EVENTS_PER_HOUR) return reply(429, 'rate limited');

  const { error: insErr } = await db.from('audit_events').insert({
    install_id: e.installId,
    cli_version: e.version,
    command: e.command,
    mode: e.mode,
    finding_counts: e.findings,
    init_after_audit: e.initAfterAudit,
  });
  if (insErr) return reply(500, 'internal error');
  return reply(204);
});
