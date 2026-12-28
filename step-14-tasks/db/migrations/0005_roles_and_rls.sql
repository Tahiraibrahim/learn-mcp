-- Migration 0005: Least-privilege connector role, forced Row-Level Security (RLS),
-- and Lesson 19.10 gap closures.
--
-- Why this migration exists:
-- 1. Roles created in the Neon Console/API join `neon_superuser` and receive
--    `BYPASSRLS`, which silently skips every RLS policy. Creating `stockroom_app`
--    in SQL with `NOBYPASSRLS` guarantees Postgres enforces tenant policies.
-- 2. Every business and staging table enables AND forces RLS (`FORCE ROW LEVEL
--    SECURITY`) with one policy for all roles (`TO PUBLIC`) comparing `org_id`
--    against `NULLIF(current_setting('app.tenant_id', true), '')` in both
--    `USING` and `WITH CHECK` so queries without a transaction-local company fail
--    closed (see zero rows and reject cross-company writes).
-- 3. Lesson 19.10 gap closures:
--    - Least privilege: `stockroom_app` gets SELECT/INSERT/UPDATE on public
--      business tables (no DELETE, no DDL, no schema_migrations access) and
--      SELECT-only on `staging.flat_sales` for `compare_designs`.
--    - No TRUNCATE for either role: RLS does not apply to TRUNCATE, so we revoke
--      TRUNCATE from PUBLIC, `stockroom_app`, and the table owner, and attach a
--      `BEFORE TRUNCATE` trigger (`SECURITY INVOKER`) to every tenant table.
--    - No SECURITY DEFINER functions, non-security_invoker views, or
--      materialized views reachable by `stockroom_app` or `PUBLIC`.

-- 1. Create the least-privilege connector role in SQL (password is set out-of-band
--    by the database owner via ALTER ROLE / psql, never committed in migrations).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      NOBYPASSRLS;
  ELSE
    ALTER ROLE stockroom_app
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      NOBYPASSRLS;
  END IF;
END
$$;

-- 2. Lock down default PUBLIC privileges across schemas, tables, sequences, and
--    functions so future objects fail closed instead of inheriting PUBLIC grants.
REVOKE ALL ON SCHEMA public, staging FROM PUBLIC;
REVOKE CREATE ON SCHEMA public, staging FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public, staging FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC;

ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging
  REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging
  REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging
  REVOKE ALL ON FUNCTIONS FROM PUBLIC;

-- 3. Grant `stockroom_app` only what the MCP Worker needs (no DDL, no DELETE,
--    no TRUNCATE, no access to `schema_migrations` or 1NF/2NF staging tables).
REVOKE ALL ON SCHEMA public, staging FROM stockroom_app;
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;

REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, stockroom_app;

REVOKE ALL ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
FROM stockroom_app;

GRANT SELECT, INSERT, UPDATE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
TO stockroom_app;

REVOKE ALL ON TABLE
  staging.flat_sales,
  staging.sales_1nf,
  staging.orders_2nf,
  staging.products_2nf,
  staging.order_items_2nf
FROM stockroom_app;

GRANT SELECT ON TABLE staging.flat_sales TO stockroom_app;

-- 4. Guard against TRUNCATE for BOTH roles (RLS does not apply to TRUNCATE).
CREATE OR REPLACE FUNCTION public.prevent_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  RAISE EXCEPTION 'TRUNCATE is disabled on tenant-scoped table %.% (RLS bypass prevention)',
    TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_truncate() FROM PUBLIC;

DO $$
DECLARE
  target_table RECORD;
  owner_role TEXT := CURRENT_USER;
BEGIN
  FOR target_table IN
    SELECT schemaname, tablename
    FROM (VALUES
      ('public', 'customers'),
      ('public', 'categories'),
      ('public', 'products'),
      ('public', 'orders'),
      ('public', 'order_items'),
      ('staging', 'flat_sales'),
      ('staging', 'sales_1nf'),
      ('staging', 'orders_2nf'),
      ('staging', 'products_2nf'),
      ('staging', 'order_items_2nf')
    ) AS t(schemaname, tablename)
  LOOP
    -- Revoke TRUNCATE from PUBLIC, connector role, and current owner role.
    EXECUTE format(
      'REVOKE TRUNCATE ON TABLE %I.%I FROM PUBLIC, stockroom_app, %I',
      target_table.schemaname,
      target_table.tablename,
      owner_role
    );

    -- Enforce at trigger level so even an owner or future grant cannot TRUNCATE.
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

    -- Enable and FORCE Row-Level Security for all roles (including table owner).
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

    -- Single fail-closed policy covering SELECT, INSERT, UPDATE, and DELETE.
    -- NULLIF(..., '''') ensures unset or empty app.tenant_id always evaluates to NULL.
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
