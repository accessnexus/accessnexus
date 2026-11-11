-- AccessNexus opt-in telemetry collector. Written only by the `collect` Edge Function (service role).
-- No IP address and no user agent are ever stored.

CREATE TABLE public.audit_events (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  received_at      timestamptz NOT NULL DEFAULT now(),
  install_id       uuid NOT NULL,
  cli_version      text NOT NULL CHECK (char_length(cli_version) <= 32),
  command          text NOT NULL CHECK (command IN ('audit', 'init')),
  mode             text NOT NULL CHECK (mode ~ '^(unknown|[ABC](\+[ABC])*)$'),
  finding_counts   jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(finding_counts) = 'object'),
  init_after_audit boolean NOT NULL DEFAULT false
);

CREATE INDEX audit_events_install_received_idx ON public.audit_events (install_id, received_at DESC);
CREATE INDEX audit_events_received_idx ON public.audit_events (received_at DESC);

-- Deny-all for API roles: RLS on, forced, no policies. The service role bypasses RLS.
ALTER TABLE public.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_events FORCE ROW LEVEL SECURITY;

-- Phase 0 gate: >= 50 distinct installs with audit runs, >= 10 distinct installs with init after audit.
CREATE VIEW public.audit_gate_metrics WITH (security_invoker = true) AS
SELECT
  (SELECT count(DISTINCT install_id) FROM public.audit_events WHERE command = 'audit')           AS audit_installs,
  50                                                                                              AS audit_installs_target,
  (SELECT count(DISTINCT install_id) FROM public.audit_events WHERE init_after_audit)             AS init_after_audit_installs,
  10                                                                                              AS init_after_audit_target,
  (SELECT count(DISTINCT install_id) FROM public.audit_events WHERE command = 'audit') >= 50
    AND (SELECT count(DISTINCT install_id) FROM public.audit_events WHERE init_after_audit) >= 10 AS gate_met,
  COALESCE((
    SELECT jsonb_object_agg(t.finding_id, t.total ORDER BY t.total DESC, t.finding_id)
    FROM (
      SELECT kv.key AS finding_id, sum((kv.value)::bigint) AS total
      FROM public.audit_events e, LATERAL jsonb_each_text(e.finding_counts) AS kv
      WHERE e.command = 'audit'
      GROUP BY kv.key
    ) t
  ), '{}'::jsonb)                                                                                 AS findings_by_type;

REVOKE ALL ON TABLE public.audit_events FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.audit_gate_metrics FROM PUBLIC, anon, authenticated;
