-- Migration 0007: Enable pgvector, add tenant-scoped policy_documents &
-- policy_passages tables with forced RLS (zero DELETE privileges for
-- stockroom_app via is_active versioning), add product descriptions & embeddings,
-- and create HNSW cosine similarity indexes.

-- 1. Enable pgvector inside the system-of-record database.
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. Policy documents metadata table (one row per active/historical document per company).
CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  document_id TEXT NOT NULL CHECK (btrim(document_id) <> ''),
  title TEXT NOT NULL CHECK (btrim(title) <> ''),
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id)
);

-- 3. Policy passages table: one row per rule/line with 1,024-dim bge-m3 embedding.
--    Uses (org_id, document_id, version, line) + is_active so stockroom_app can
--    replace a document atomically (UPDATE is_active = FALSE + INSERT new version)
--    without needing DELETE privileges.
CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  document_id TEXT NOT NULL CHECK (btrim(document_id) <> ''),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  line INTEGER NOT NULL CHECK (line > 0),
  content TEXT NOT NULL CHECK (btrim(content) <> ''),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  embedding vector(1024) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id, version, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
);

CREATE INDEX IF NOT EXISTS idx_policy_passages_org_active
  ON public.policy_passages (org_id, is_active, document_id, line);

-- HNSW cosine index for fast nearest-neighbor retrieval on policy passages.
CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

-- 4. Least-privilege grants + TRUNCATE prevention + forced RLS on new tables.
REVOKE ALL ON TABLE public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.policy_documents, public.policy_passages TO stockroom_app;

DO $$
DECLARE
  target_table RECORD;
  owner_role TEXT := CURRENT_USER;
BEGIN
  FOR target_table IN
    SELECT schemaname, tablename
    FROM (VALUES
      ('public', 'policy_documents'),
      ('public', 'policy_passages')
    ) AS t(schemaname, tablename)
  LOOP
    EXECUTE format(
      'REVOKE TRUNCATE ON TABLE %I.%I FROM PUBLIC, stockroom_app, %I',
      target_table.schemaname,
      target_table.tablename,
      owner_role
    );

    EXECUTE format(
      'DROP TRIGGER IF EXISTS trg_prevent_truncate ON %I.%I',
      target_table.schemaname,
      target_table.tablename
    );
    EXECUTE format(
      'CREATE TRIGGER trg_prevent_truncate BEFORE TRUNCATE ON %I.%I FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_truncate()',
      target_table.schemaname,
      target_table.tablename
    );

    EXECUTE format(
      'ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY',
      target_table.schemaname,
      target_table.tablename
    );
    EXECUTE format(
      'ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY',
      target_table.schemaname,
      target_table.tablename
    );

    EXECUTE format(
      'DROP POLICY IF EXISTS tenant_isolation ON %I.%I',
      target_table.schemaname,
      target_table.tablename
    );
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I.%I FOR ALL TO PUBLIC USING (org_id = NULLIF(current_setting(''app.tenant_id'', true), '''')) WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      target_table.schemaname,
      target_table.tablename
    );
  END LOOP;
END
$$;

-- 5. Add plain-language descriptions and 1,024-dim embeddings to public.products.
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Populate concise one-sentence descriptions for the 10 sample Stockroom products
-- (executed under the active tenant context in db/migrate.ts for org_demo_stockroom).
UPDATE public.products
SET description = CASE product_id
  WHEN 'prod_chai_bulk' THEN 'Full-bodied Assam loose-leaf black tea packed in moisture-sealed 250g pouches for grocery retail and hospitality tea service.'
  WHEN 'prod_basmati_25kg' THEN 'Extra-long grain aged basmati rice in woven 25kg wholesale sacks suited for dry pantry storage and bulk restaurant kitchens.'
  WHEN 'prod_cooking_oil' THEN 'Refined neutral-flavor canola cooking oil in tamper-evident 1L bottles for high-volume frying and commercial food prep.'
  WHEN 'prod_kraft_boxes' THEN 'Heavy-duty double-wall corrugated kraft shipping cartons designed to protect wholesale goods during warehouse stacking and parcel transit.'
  WHEN 'prod_mineral_water' THEN 'Purified natural spring drinking water palletized in 48 recyclable 1.5L bottles for retail shelves and event catering.'
  WHEN 'prod_lentils_10kg' THEN 'Cleaned split red masoor lentils in breathable 10kg bulk poly bags for fast-cooking institutional and neighborhood grocery supply.'
  WHEN 'prod_cold_brew' THEN 'Smooth slow-steeped dark-roast cold brew coffee concentrate requiring chilled refrigeration between 2C and 6C for iced beverage bars.'
  WHEN 'prod_thermal_labels' THEN 'Direct-thermal adhesive barcode label rolls engineered to stay legible in humid warehouses and cold-storage distribution rooms.'
  WHEN 'prod_sanitizer_gal' THEN 'Food-contact-safe quaternary ammonium surface sanitizer concentrate in 5L refill jugs for commercial kitchens and prep counters.'
  WHEN 'prod_gloves_box' THEN 'Powder-free food-safe disposable nitrile examination and prep gloves offering puncture resistance for cold-room and hygiene handling.'
  ELSE description
END
WHERE description = ''
  AND product_id IN (
    'prod_chai_bulk',
    'prod_basmati_25kg',
    'prod_cooking_oil',
    'prod_kraft_boxes',
    'prod_mineral_water',
    'prod_lentils_10kg',
    'prod_cold_brew',
    'prod_thermal_labels',
    'prod_sanitizer_gal',
    'prod_gloves_box'
  );

-- HNSW cosine index for semantic product catalog search.
CREATE INDEX IF NOT EXISTS idx_products_description_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops);
