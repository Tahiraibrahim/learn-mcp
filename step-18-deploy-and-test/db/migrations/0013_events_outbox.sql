-- Migration 0013: Transactional event outbox and per-company event subscriptions
-- in Neon with forced Row-Level Security (RLS) and least-privilege `stockroom_app` grants.
-- Runs across every tenant database (shared and dedicated) via `npm run db:migrate:all`.

CREATE TABLE IF NOT EXISTS public.event_outbox (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  event_id TEXT NOT NULL CHECK (btrim(event_id) <> ''),
  event_type TEXT NOT NULL CHECK (
    event_type IN ('order.created', 'sales.threshold_reached')
  ),
  payload JSONB NOT NULL,
  actor_user_id TEXT NOT NULL CHECK (btrim(actor_user_id) <> ''),
  request_id TEXT NOT NULL CHECK (btrim(request_id) <> ''),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'published', 'failed')
  ),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  dedup_key TEXT CHECK (dedup_key IS NULL OR btrim(dedup_key) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, event_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_event_outbox_org_dedup
  ON public.event_outbox (org_id, dedup_key)
  WHERE dedup_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_event_outbox_org_created
  ON public.event_outbox (org_id, created_at DESC, event_id DESC);

CREATE INDEX IF NOT EXISTS idx_event_outbox_org_status_created
  ON public.event_outbox (org_id, status, created_at ASC);

CREATE TABLE IF NOT EXISTS public.event_subscriptions (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  subscription_id TEXT NOT NULL CHECK (btrim(subscription_id) <> ''),
  subscriber_user_id TEXT NOT NULL CHECK (btrim(subscriber_user_id) <> ''),
  delivery_mode TEXT NOT NULL CHECK (
    delivery_mode IN ('poll', 'push', 'webhook')
  ),
  event_types TEXT[] NOT NULL CHECK (cardinality(event_types) > 0),
  webhook_url TEXT CHECK (
    (delivery_mode = 'webhook' AND webhook_url IS NOT NULL AND btrim(webhook_url) <> '')
    OR (delivery_mode <> 'webhook' AND webhook_url IS NULL)
  ),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, subscription_id)
);

CREATE INDEX IF NOT EXISTS idx_event_subscriptions_org_active
  ON public.event_subscriptions (org_id, active, updated_at DESC);

REVOKE ALL ON TABLE public.event_outbox, public.event_subscriptions
  FROM PUBLIC, stockroom_app;

GRANT SELECT, INSERT, UPDATE ON TABLE public.event_outbox, public.event_subscriptions
  TO stockroom_app;

DO $$
DECLARE
  target_table TEXT;
  owner_role TEXT := CURRENT_USER;
BEGIN
  FOREACH target_table IN ARRAY ARRAY['event_outbox', 'event_subscriptions']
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
