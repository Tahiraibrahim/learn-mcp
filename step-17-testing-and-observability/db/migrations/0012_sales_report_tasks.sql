-- Migration 0012: Extend public.sales_reports with MCP Tasks lifecycle states
-- ('input_required', 'cancelled') and task progress, confirmation, and
-- cancellation metadata under forced Row-Level Security (RLS).
-- Runs across every tenant database (shared and dedicated) via `npm run db:migrate:all`.

ALTER TABLE public.sales_reports
  ADD COLUMN IF NOT EXISTS task_progress_message TEXT,
  ADD COLUMN IF NOT EXISTS confirmation_required BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS confirmation_reason TEXT,
  ADD COLUMN IF NOT EXISTS confirmed_by TEXT,
  ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_by TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

DO $$
DECLARE
  constraint_name TEXT;
  owner_role TEXT := CURRENT_USER;
BEGIN
  FOR constraint_name IN
    SELECT c.conname
    FROM pg_constraint AS c
    WHERE c.conrelid = 'public.sales_reports'::regclass
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.sales_reports DROP CONSTRAINT IF EXISTS %I',
      constraint_name
    );
  END LOOP;

  ALTER TABLE public.sales_reports
    ADD CONSTRAINT sales_reports_status_check CHECK (
      status IN (
        'queued',
        'running',
        'input_required',
        'awaiting_approval',
        'published',
        'refused',
        'cancelled',
        'failed'
      )
    );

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
END
$$;

REVOKE ALL ON TABLE public.sales_reports
  FROM PUBLIC, stockroom_app;

GRANT SELECT, INSERT, UPDATE ON TABLE public.sales_reports
  TO stockroom_app;
