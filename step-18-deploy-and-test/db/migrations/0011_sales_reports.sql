-- Migration 0011: Tenant-scoped durable sales reports table in Neon with
-- forced Row-Level Security (RLS) and least-privilege `stockroom_app` grants.
-- Runs across every tenant database (shared and dedicated) via `npm run db:migrate:all`.

CREATE TABLE IF NOT EXISTS public.sales_reports (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  report_id TEXT NOT NULL CHECK (btrim(report_id) <> ''),
  initiated_by_user_id TEXT NOT NULL CHECK (btrim(initiated_by_user_id) <> ''),
  approved_by_user_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN (
      'queued',
      'running',
      'awaiting_approval',
      'published',
      'refused',
      'failed'
    )
  ),
  current_step TEXT NOT NULL DEFAULT 'queued' CHECK (btrim(current_step) <> ''),
  period_start DATE NOT NULL,
  period_end DATE NOT NULL CHECK (period_end >= period_start),
  summary JSONB,
  error_message TEXT,
  approved_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, report_id)
);

CREATE INDEX IF NOT EXISTS idx_sales_reports_org_created
  ON public.sales_reports (org_id, created_at DESC);

REVOKE ALL ON TABLE public.sales_reports
  FROM PUBLIC, stockroom_app;

GRANT SELECT, INSERT, UPDATE ON TABLE public.sales_reports
  TO stockroom_app;

DO $$
DECLARE
  owner_role TEXT := CURRENT_USER;
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.sales_reports FROM PUBLIC, stockroom_app, %I',
    owner_role
  );

  DROP TRIGGER IF EXISTS trg_prevent_truncate ON public.sales_reports;
  CREATE TRIGGER trg_prevent_truncate
    BEFORE TRUNCATE ON public.sales_reports
    FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_truncate();

  ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;

  DROP POLICY IF EXISTS tenant_isolation ON public.sales_reports;
  CREATE POLICY tenant_isolation ON public.sales_reports
    FOR ALL
    TO PUBLIC
    USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
    WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
END
$$;
