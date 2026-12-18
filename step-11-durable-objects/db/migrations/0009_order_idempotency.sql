-- Migration 0009: Idempotency key on `public.orders` for safe draft submission retries.
-- Runs across every tenant database (shared and dedicated) via `npm run db:migrate:all`.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_idempotency_key_nonempty;

ALTER TABLE public.orders
  ADD CONSTRAINT orders_idempotency_key_nonempty
  CHECK (idempotency_key IS NULL OR btrim(idempotency_key) <> '');

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_org_idempotency_key
  ON public.orders (org_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
