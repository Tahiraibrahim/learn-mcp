-- Migration 0014: Append-only per-company MCP audit log in Neon with forced
-- Row-Level Security (RLS), zero UPDATE/DELETE for `stockroom_app`, and TRUNCATE prevention.
-- Never store secrets, tokens, connection strings, or full PII in `metadata_json`.

CREATE TABLE IF NOT EXISTS public.audit_log (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  audit_id TEXT NOT NULL CHECK (btrim(audit_id) <> ''),
  user_id TEXT NOT NULL CHECK (btrim(user_id) <> ''),
  tool_name TEXT NOT NULL CHECK (btrim(tool_name) <> ''),
  action_result TEXT NOT NULL CHECK (
    action_result IN ('success', 'error', 'refused', 'confirmation_required', 'rate_limited')
  ),
  metadata_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX IF NOT EXISTS idx_audit_log_org_created
  ON public.audit_log (org_id, created_at DESC, audit_id DESC);

CREATE INDEX IF NOT EXISTS idx_audit_log_org_tool_created
  ON public.audit_log (org_id, tool_name, created_at DESC);

REVOKE ALL ON TABLE public.audit_log
  FROM PUBLIC, stockroom_app;

-- Append-only: zero UPDATE and zero DELETE grants for the runtime role.
GRANT SELECT, INSERT ON TABLE public.audit_log
  TO stockroom_app;

DO $$
DECLARE
  owner_role TEXT := CURRENT_USER;
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.audit_log FROM PUBLIC, stockroom_app, %I',
    owner_role
  );

  DROP TRIGGER IF EXISTS trg_prevent_truncate ON public.audit_log;
  CREATE TRIGGER trg_prevent_truncate
    BEFORE TRUNCATE ON public.audit_log
    FOR EACH STATEMENT
    EXECUTE FUNCTION public.prevent_truncate();

  ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.audit_log FORCE ROW LEVEL SECURITY;

  DROP POLICY IF EXISTS tenant_isolation ON public.audit_log;
  CREATE POLICY tenant_isolation ON public.audit_log
    FOR ALL
    TO PUBLIC
    USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
    WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
END
$$;
