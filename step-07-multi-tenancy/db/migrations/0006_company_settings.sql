-- Migration 0006: Per-company settings table in Neon with forced Row-Level Security.
-- Runs across every tenant database (shared and dedicated) via `npm run db:migrate:all`.

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY CHECK (btrim(org_id) <> ''),
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (
    fiscal_year_start_month BETWEEN 1 AND 12
  ),
  sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 1000.00 CHECK (
    sales_threshold >= 0
  ),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

REVOKE ALL ON TABLE public.company_settings FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.company_settings TO stockroom_app;

DO $$
DECLARE
  owner_role TEXT := CURRENT_USER;
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.company_settings FROM PUBLIC, stockroom_app, %I',
    owner_role
  );
END
$$;

DROP TRIGGER IF EXISTS trg_prevent_truncate ON public.company_settings;
CREATE TRIGGER trg_prevent_truncate
  BEFORE TRUNCATE ON public.company_settings
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.prevent_truncate();

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
  FOR ALL
  TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Seed default settings for the demo company when running migrations.
INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
VALUES ('org_demo_stockroom', 'USD', 1, 1000.00)
ON CONFLICT (org_id) DO NOTHING;
