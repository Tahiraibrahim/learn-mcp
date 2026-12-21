-- Migration 0010: Tenant-scoped bulk order import tracking tables in Neon with
-- forced Row-Level Security (RLS) and least-privilege `stockroom_app` grants.
-- Runs across every tenant database (shared and dedicated) via `npm run db:migrate:all`.

CREATE TABLE IF NOT EXISTS public.bulk_imports (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  import_id TEXT NOT NULL CHECK (btrim(import_id) <> ''),
  initiated_by_user_id TEXT NOT NULL CHECK (btrim(initiated_by_user_id) <> ''),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN ('queued', 'processing', 'completed', 'refused')
  ),
  total_rows INTEGER NOT NULL CHECK (total_rows > 0),
  processed_rows INTEGER NOT NULL DEFAULT 0 CHECK (processed_rows >= 0),
  failed_rows INTEGER NOT NULL DEFAULT 0 CHECK (failed_rows >= 0),
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS public.bulk_import_errors (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  import_id TEXT NOT NULL CHECK (btrim(import_id) <> ''),
  row_number INTEGER NOT NULL CHECK (row_number > 0),
  reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
  raw_preview TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.bulk_imports (org_id, import_id)
);

CREATE INDEX IF NOT EXISTS idx_bulk_imports_org_created
  ON public.bulk_imports (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_bulk_import_errors_org_import
  ON public.bulk_import_errors (org_id, import_id, row_number ASC);

REVOKE ALL ON TABLE public.bulk_imports, public.bulk_import_errors
  FROM PUBLIC, stockroom_app;

GRANT SELECT, INSERT, UPDATE ON TABLE public.bulk_imports, public.bulk_import_errors
  TO stockroom_app;

DO $$
DECLARE
  target_table TEXT;
  owner_role TEXT := CURRENT_USER;
BEGIN
  FOREACH target_table IN ARRAY ARRAY['bulk_imports', 'bulk_import_errors']
  LOOP
    EXECUTE format(
      'REVOKE TRUNCATE ON TABLE public.%I FROM PUBLIC, stockroom_app, %I',
      target_table,
      owner_role
    );

    EXECUTE format(
      'DROP TRIGGER IF EXISTS trg_prevent_truncate ON public.%I',
      target_table
    );
    EXECUTE format(
      'CREATE TRIGGER trg_prevent_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_truncate()',
      target_table
    );

    EXECUTE format(
      'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',
      target_table
    );
    EXECUTE format(
      'ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',
      target_table
    );

    EXECUTE format(
      'DROP POLICY IF EXISTS tenant_isolation ON public.%I',
      target_table
    );
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I FOR ALL TO PUBLIC USING (org_id = NULLIF(current_setting(''app.tenant_id'', true), '''')) WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      target_table
    );
  END LOOP;
END
$$;
