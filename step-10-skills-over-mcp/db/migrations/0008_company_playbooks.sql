-- Migration 0008: Per-company sales playbook table in Neon with forced Row-Level Security.
-- Stores plain tenant-owned playbook data (sales targets, product terms, sign-off steps)
-- rendered into the per-company `company-playbook` MCP skill as quoted data.
-- Runs across every tenant database (shared and dedicated) via `npm run db:migrate:all`.

CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id TEXT PRIMARY KEY CHECK (btrim(org_id) <> ''),
  sales_targets TEXT NOT NULL DEFAULT '',
  product_terms TEXT NOT NULL DEFAULT '',
  sign_off_steps TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

REVOKE ALL ON TABLE public.company_playbooks FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.company_playbooks TO stockroom_app;

DO $$
DECLARE
  owner_role TEXT := CURRENT_USER;
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.company_playbooks FROM PUBLIC, stockroom_app, %I',
    owner_role
  );
END
$$;

DROP TRIGGER IF EXISTS trg_prevent_truncate ON public.company_playbooks;
CREATE TRIGGER trg_prevent_truncate
  BEFORE TRUNCATE ON public.company_playbooks
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.prevent_truncate();

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_playbooks;
CREATE POLICY tenant_isolation ON public.company_playbooks
  FOR ALL
  TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Seed a default playbook for the demo company when running migrations.
INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps)
VALUES (
  'org_demo_stockroom',
  'Monthly recurring B2B wholesale target: $12,000 non-cancelled revenue with >= 65% repeat-customer order share.',
  'Chilled items (Cold Brew, Dairy) ship in insulated crates; standard wholesale payment is Net 14 unless pre-approved.',
  '1. Sales rep compiles monthly summary and flags orders above salesThreshold. 2. Regional manager signs off on discounts > 10%.'
)
ON CONFLICT (org_id) DO NOTHING;
