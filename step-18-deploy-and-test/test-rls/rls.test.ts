import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  loadAppDatabaseUrlOptional,
  loadOwnerDatabaseUrlOptional,
} from "../db/env-loader.js";
import { listNumberedMigrations } from "../db/migrate.js";
import { forTenant, runTenantTransaction, type SqlExecutor } from "../src/db.js";
import {
  BUSINESS_QUESTIONS,
  COMPARE_SCENARIOS,
  SalesValidationError,
  createOrder,
  describeSalesSchema,
  getCompanyPlaybook,
  getCompanySettings,
  getOrder,
  getSalesSummary,
  listOrders,
  runBusinessQuestion,
  runCompareDesigns,
  validateAllBusinessQueriesTenantFilter,
  validateBusinessQueryHasOrgFilter,
} from "../src/sales.js";
import { deterministicEmbed } from "../src/embeddings.js";
import {
  findProductsWithVector,
  replacePolicyDocumentWithVectors,
  searchSalesPolicyWithVector,
} from "../src/retrieval.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");

const ownerUrl = loadOwnerDatabaseUrlOptional(STEP_ROOT);
const appUrl = loadAppDatabaseUrlOptional(STEP_ROOT);
const hasNeonEnv = Boolean(ownerUrl && appUrl);

const ORG_A = "org_rls_matrix_a";
const ORG_B = "org_rls_matrix_b";

const TENANT_TABLES = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
  "public.company_settings",
  "public.company_playbooks",
  "public.policy_documents",
  "public.policy_passages",
  "public.bulk_imports",
  "public.bulk_import_errors",
  "public.sales_reports",
  "public.event_outbox",
  "public.event_subscriptions",
  "public.audit_log",
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.order_items_2nf",
] as const;

describe("Static SQL tenant-filter check (always runs)", () => {
  it("verifies every exported business SQL query explicitly filters org_id = $1", () => {
    validateAllBusinessQueriesTenantFilter();
  });

  it("catches a planted tool query that omits org_id from its WHERE clause", () => {
    expect(() =>
      validateBusinessQueryHasOrgFilter({
        name: "planted_missing_where_org_id",
        sql: "SELECT order_id, order_date FROM public.orders ORDER BY order_date DESC LIMIT 10;",
      }),
    ).toThrow(/missing an explicit org_id = \$1/i);
  });

  it("includes 0013_events_outbox.sql in numbered Neon migrations", () => {
    const migrations = listNumberedMigrations();
    expect(migrations).toContain("0006_company_settings.sql");
    expect(migrations).toContain("0007_pgvector_and_policies.sql");
    expect(migrations).toContain("0008_company_playbooks.sql");
    expect(migrations).toContain("0009_order_idempotency.sql");
    expect(migrations).toContain("0010_bulk_imports.sql");
    expect(migrations).toContain("0011_sales_reports.sql");
    expect(migrations).toContain("0012_sales_report_tasks.sql");
    expect(migrations).toContain("0013_events_outbox.sql");
    expect(migrations).toContain("0014_audit_log.sql");
    expect(migrations.at(-1)).toBe("0014_audit_log.sql");
  });
});

describe.skipIf(!hasNeonEnv)(
  "Real Neon step-18 RLS, pgvector policies, company playbooks, idempotent orders, bulk imports, sales report tasks, events outbox, and Lesson 19.12 data matrix",
  () => {
    let ownerClient: Client;
    let appClient: Client;

    async function cleanupOrgAsOwner(orgId: string): Promise<void> {
      await runTenantTransaction(ownerClient, orgId, async (tx) => {
        await tx.query(`DELETE FROM public.audit_log WHERE org_id = $1`, [orgId]);
        await tx.query(`DELETE FROM public.event_subscriptions WHERE org_id = $1`, [orgId]);
        await tx.query(`DELETE FROM public.event_outbox WHERE org_id = $1`, [orgId]);
        await tx.query(`DELETE FROM public.sales_reports WHERE org_id = $1`, [orgId]);
        await tx.query(`DELETE FROM public.bulk_import_errors WHERE org_id = $1`, [orgId]);
        await tx.query(`DELETE FROM public.bulk_imports WHERE org_id = $1`, [orgId]);
        await tx.query(`DELETE FROM public.policy_passages WHERE org_id = $1`, [
          orgId,
        ]);
        await tx.query(`DELETE FROM public.policy_documents WHERE org_id = $1`, [
          orgId,
        ]);
        await tx.query(`DELETE FROM public.company_playbooks WHERE org_id = $1`, [
          orgId,
        ]);
        await tx.query(`DELETE FROM public.company_settings WHERE org_id = $1`, [
          orgId,
        ]);
        await tx.query(`DELETE FROM public.order_items WHERE org_id = $1`, [orgId]);
        await tx.query(`DELETE FROM public.orders WHERE org_id = $1`, [orgId]);
        await tx.query(`DELETE FROM public.products WHERE org_id = $1`, [orgId]);
        await tx.query(`DELETE FROM public.categories WHERE org_id = $1`, [orgId]);
        await tx.query(`DELETE FROM public.customers WHERE org_id = $1`, [orgId]);
        await tx.query(`DELETE FROM staging.flat_sales WHERE org_id = $1`, [orgId]);
      });
    }

    async function seedTestOrgAsOwner(
      orgId: string,
      suffix: string,
    ): Promise<void> {
      await cleanupOrgAsOwner(orgId);
      await runTenantTransaction(ownerClient, orgId, async (tx) => {
        await tx.query(
          `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
           VALUES ($1, $2, $3, $4);`,
          [
            orgId,
            suffix === "a" ? "USD" : "PKR",
            suffix === "a" ? 1 : 7,
            suffix === "a" ? "1000.00" : "5000.00",
          ],
        );
        await tx.query(
          `INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps)
           VALUES ($1, $2, $3, $4);`,
          [
            orgId,
            `Company ${suffix.toUpperCase()} monthly target`,
            `Company ${suffix.toUpperCase()} product terms`,
            `Company ${suffix.toUpperCase()} sign-off`,
          ],
        );
        await tx.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ($1, $2, $3, $4, $5);`,
          [
            orgId,
            `cust_${suffix}`,
            `Customer ${suffix}`,
            `orders-${suffix}@example.test`,
            suffix === "a" ? "Karachi" : "Lahore",
          ],
        );
        await tx.query(
          `INSERT INTO public.categories (org_id, category_id, name, description)
           VALUES ($1, $2, $3, $4);`,
          [orgId, `cat_${suffix}`, `Category ${suffix}`, "RLS test category"],
        );
        await tx.query(
          `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price, description, description_embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector);`,
          [
            orgId,
            `prod_${suffix}`,
            `cat_${suffix}`,
            `SKU-${suffix.toUpperCase()}`,
            `Product ${suffix}`,
            suffix === "a" ? "100.00" : "55.00",
            suffix === "a"
              ? "Chilled vaccine cold-storage carrier box for clinic delivery."
              : "Bulk dry rice sack for neighborhood grocery supply.",
            `[${deterministicEmbed(
              suffix === "a"
                ? "Chilled vaccine cold-storage carrier box for clinic delivery."
                : "Bulk dry rice sack for neighborhood grocery supply.",
            ).join(",")}]`,
          ],
        );
        const policyLine =
          suffix === "a"
            ? "1. Company A allows up to 15% new customer discounts."
            : "1. Company B caps discounts strictly at 5% maximum.";
        await replacePolicyDocumentWithVectors(
          tx,
          orgId,
          `Company ${suffix.toUpperCase()}`,
          {
            documentId: "discounts.md",
            title: "Discounts Policy",
            passages: [{ line: 3, content: policyLine }],
          },
          [deterministicEmbed(policyLine)],
        );
        await tx.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, $2, $3, $4::DATE, $5);`,
          [orgId, `ord_${suffix}_1`, `cust_${suffix}`, "2026-01-10", "completed"],
        );
        await tx.query(
          `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
           VALUES ($1, $2, 1, $3, 2, $4);`,
          [
            orgId,
            `ord_${suffix}_1`,
            `prod_${suffix}`,
            suffix === "a" ? "100.00" : "55.00",
          ],
        );
        await tx.query(
          `INSERT INTO public.bulk_imports (org_id, import_id, initiated_by_user_id, status, total_rows, processed_rows, failed_rows)
           VALUES ($1, $2, $3, 'completed', 2, 1, 1);`,
          [orgId, `imp_${suffix}_1`, `usr_${suffix}_1`],
        );
        await tx.query(
          `INSERT INTO public.bulk_import_errors (org_id, import_id, row_number, reason, raw_preview)
           VALUES ($1, $2, 2, 'Customer not found', 'row2');`,
          [orgId, `imp_${suffix}_1`],
        );
        await tx.query(
          `INSERT INTO public.sales_reports (
             org_id, report_id, initiated_by_user_id, status, current_step,
             period_start, period_end, summary
           ) VALUES ($1, $2, $3, 'awaiting_approval', 'wait-for-approval', '2026-01-01'::DATE, '2026-12-31'::DATE, '{"totalRevenue":200}'::JSONB);`,
          [orgId, `rep_${suffix}_1`, `usr_${suffix}_1`],
        );
        await tx.query(
          `INSERT INTO public.event_outbox (
             org_id, event_id, event_type, payload, actor_user_id, request_id, status, dedup_key
           ) VALUES ($1, $2, 'order.created', '{"orderId":"ord_1","total":200,"customerName":"Test"}'::JSONB, $3, $4, 'published', $5);`,
          [orgId, `evt_${suffix}_1`, `usr_${suffix}_1`, `req_${suffix}_1`, `order.created:ord_${suffix}_1`],
        );
        await tx.query(
          `INSERT INTO public.event_subscriptions (
             org_id, subscription_id, subscriber_user_id, delivery_mode, event_types, webhook_url, active
           ) VALUES ($1, $2, $3, 'poll', ARRAY['order.created', 'sales.threshold_reached']::TEXT[], NULL, TRUE);`,
          [orgId, `sub_${suffix}_1`, `usr_${suffix}_1`],
        );
        await tx.query(
          `INSERT INTO public.audit_log (
             org_id, audit_id, user_id, tool_name, action_result, metadata_json
           ) VALUES ($1, $2, $3, 'list_orders', 'success', '{"count":1}'::JSONB);`,
          [orgId, `aud_${suffix}_1`, `usr_${suffix}_1`],
        );
        await tx.query(
          `INSERT INTO staging.flat_sales (
             org_id, order_id, order_date, order_status,
             customer_id, customer_name, customer_email, customer_city,
             product_codes, product_names, category_names,
             quantities, unit_prices, reported_line_total
           ) VALUES (
             $1, $2, '2026-01-10'::DATE, 'completed',
             $3, $4, $5, 'Karachi',
             $6, $7, $8, '2', '100.00', 200.00
           );`,
          [
            orgId,
            `ord_${suffix}_1`,
            `cust_${suffix}`,
            `Customer ${suffix}`,
            `orders-${suffix}@example.test`,
            `prod_${suffix}`,
            `Product ${suffix}`,
            `Category ${suffix}`,
          ],
        );
      });
    }

    beforeAll(async () => {
      ownerClient = new Client({ connectionString: ownerUrl! });
      appClient = new Client({ connectionString: appUrl! });
      await ownerClient.connect();
      await appClient.connect();

      await seedTestOrgAsOwner(ORG_A, "a");
      await seedTestOrgAsOwner(ORG_B, "b");
    });

    afterAll(async () => {
      if (ownerClient) {
        await cleanupOrgAsOwner(ORG_A).catch(() => {});
        await cleanupOrgAsOwner(ORG_B).catch(() => {});
        await ownerClient.end().catch(() => {});
      }
      if (appClient) {
        await appClient.end().catch(() => {});
      }
    });

    it("verifies stockroom_app has NOBYPASSRLS, no superuser/DDL rights, and no DELETE/TRUNCATE", async () => {
      const roleRes = await ownerClient.query<{
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolbypassrls: boolean;
        rolcanlogin: boolean;
      }>(
        `SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolcanlogin
         FROM pg_roles
         WHERE rolname = 'stockroom_app';`,
      );
      expect(roleRes.rows).toHaveLength(1);
      const role = roleRes.rows[0]!;
      expect(role.rolbypassrls).toBe(false);
      expect(role.rolsuper).toBe(false);
      expect(role.rolcreatedb).toBe(false);
      expect(role.rolcreaterole).toBe(false);
      expect(role.rolcanlogin).toBe(true);

      // Cannot alter schema or read schema_migrations.
      await expect(
        appClient.query(`SELECT version FROM public.schema_migrations;`),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        appClient.query(`CREATE TABLE public.unauthorized_ddl (id INT);`),
      ).rejects.toThrow(/permission denied/i);

      // No DELETE or TRUNCATE privilege for stockroom_app on business tables,
      // and zero UPDATE privilege on append-only public.audit_log.
      const forbiddenGrants = await ownerClient.query<{
        table_name: string;
        privilege_type: string;
      }>(
        `SELECT table_name, privilege_type
         FROM information_schema.role_table_grants
         WHERE grantee = 'stockroom_app'
           AND (
             privilege_type IN ('DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
             OR (table_name = 'audit_log' AND privilege_type = 'UPDATE')
           );`,
      );
      expect(forbiddenGrants.rows).toEqual([]);
    });

    it("enforces FORCE RLS on every tenant table and closes all Lesson 19.10 gaps", async () => {
      const rlsRows = await ownerClient.query<{
        full_name: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT n.nspname || '.' || c.relname AS full_name,
                c.relrowsecurity,
                c.relforcerowsecurity
         FROM pg_class AS c
         INNER JOIN pg_namespace AS n ON n.oid = c.relnamespace
         WHERE n.nspname || '.' || c.relname = ANY($1::TEXT[]);`,
        [TENANT_TABLES],
      );
      expect(rlsRows.rows).toHaveLength(TENANT_TABLES.length);
      for (const row of rlsRows.rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
      }

      // Every policy must check app.tenant_id and never allow WITH CHECK (true).
      const policies = await ownerClient.query<{
        schemaname: string;
        tablename: string;
        qual: string | null;
        with_check: string | null;
      }>(
        `SELECT schemaname, tablename, qual, with_check
         FROM pg_policies
         WHERE schemaname || '.' || tablename = ANY($1::TEXT[]);`,
        [TENANT_TABLES],
      );
      expect(policies.rows.length).toBeGreaterThanOrEqual(TENANT_TABLES.length);
      for (const p of policies.rows) {
        expect(p.qual).toContain("app.tenant_id");
        expect(p.with_check).toContain("app.tenant_id");
        expect(p.with_check?.trim().toLowerCase()).not.toBe("true");
      }

      // Neither stockroom_app nor owner may TRUNCATE any tenant table.
      await expect(
        appClient.query(`TRUNCATE TABLE public.orders;`),
      ).rejects.toThrow();

      await ownerClient.query("BEGIN");
      await expect(
        ownerClient.query(`TRUNCATE TABLE public.orders;`),
      ).rejects.toThrow();
      await ownerClient.query("ROLLBACK");

      // Zero SECURITY DEFINER functions executable by stockroom_app or PUBLIC.
      const secDef = await ownerClient.query<{ proname: string }>(
        `SELECT p.proname
         FROM pg_proc AS p
         INNER JOIN pg_namespace AS n ON n.oid = p.pronamespace
         WHERE n.nspname IN ('public', 'staging')
           AND p.prosecdef = true
           AND (
             has_function_privilege('stockroom_app', p.oid, 'EXECUTE')
             OR has_function_privilege('public', p.oid, 'EXECUTE')
           );`,
      );
      expect(secDef.rows).toEqual([]);

      // Zero non-security_invoker views or materialized views reachable by stockroom_app.
      const unsafeViews = await ownerClient.query<{ view_name: string }>(
        `SELECT n.nspname || '.' || c.relname AS view_name
         FROM pg_class AS c
         INNER JOIN pg_namespace AS n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind IN ('v', 'm')
           AND (
             c.relkind = 'm'
             OR NOT COALESCE('security_invoker=true' = ANY(c.reloptions), false)
           )
           AND (
             has_table_privilege('stockroom_app', c.oid, 'SELECT')
             OR has_table_privilege('public', c.oid, 'SELECT')
           );`,
      );
      expect(unsafeViews.rows).toEqual([]);
    });

    it("passes the Lesson 19.12 data matrix across every table and every MCP tool", async () => {
      // 1. Fail-closed when no company is set (app.tenant_id unset or empty).
      for (const table of [
        "public.customers",
        "public.categories",
        "public.products",
        "public.orders",
        "public.order_items",
        "public.company_settings",
        "public.company_playbooks",
        "public.policy_documents",
        "public.policy_passages",
        "public.bulk_imports",
        "public.bulk_import_errors",
        "public.sales_reports",
        "public.audit_log",
        "staging.flat_sales",
      ]) {
        const res = await appClient.query(`SELECT COUNT(*)::INT AS cnt FROM ${table};`);
        expect(res.rows[0]?.cnt).toBe(0);
      }

      // 2. Acting as ORG_B across every table: sees 0 rows of ORG_A and cannot write ORG_A rows.
      await runTenantTransaction(appClient, ORG_B, async (tx) => {
        for (const table of [
          "public.customers",
          "public.categories",
          "public.products",
          "public.orders",
          "public.order_items",
          "public.company_settings",
          "public.company_playbooks",
          "public.policy_documents",
          "public.policy_passages",
          "public.bulk_imports",
          "public.bulk_import_errors",
          "public.sales_reports",
          "staging.flat_sales",
        ]) {
          const leaked = await tx.query<{ cnt: number }>(
            `SELECT COUNT(*)::INT AS cnt FROM ${table} WHERE org_id = $1;`,
            [ORG_A],
          );
          expect(leaked[0]?.cnt).toBe(0);
        }
      });

      // Cross-company INSERT as ORG_B into ORG_A is rejected by RLS WITH CHECK (including company_settings).
      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(
            `INSERT INTO public.customers (org_id, customer_id, name, email, city)
             VALUES ($1, 'cust_evil', 'Evil', 'evil@example.test', 'Lahore');`,
            [ORG_A],
          );
        }),
      ).rejects.toThrow(/row-level security/i);

      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(
            `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
             VALUES ($1, 'ord_evil', 'cust_a', '2026-01-12', 'processing');`,
            [ORG_A],
          );
        }),
      ).rejects.toThrow(/row-level security/i);

      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(
            `INSERT INTO public.bulk_imports (org_id, import_id, initiated_by_user_id, status, total_rows)
             VALUES ($1, 'imp_evil', 'usr_evil', 'queued', 1);`,
            [ORG_A],
          );
        }),
      ).rejects.toThrow(/row-level security/i);

      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(
            `INSERT INTO public.bulk_import_errors (org_id, import_id, row_number, reason, raw_preview)
             VALUES ($1, 'imp_a_1', 99, 'Evil', 'evil');`,
            [ORG_A],
          );
        }),
      ).rejects.toThrow(/row-level security/i);

      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(
            `INSERT INTO public.sales_reports (
               org_id, report_id, initiated_by_user_id, status, current_step,
               period_start, period_end
             ) VALUES ($1, 'rep_evil', 'usr_evil', 'queued', 'queued', '2026-01-01'::DATE, '2026-12-31'::DATE);`,
            [ORG_A],
          );
        }),
      ).rejects.toThrow(/row-level security/i);

      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(
            `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
             VALUES ($1, 'EUR', 1, 999.00)
             ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency;`,
            [ORG_A],
          );
        }),
      ).rejects.toThrow(/row-level security/i);

      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(
            `INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps)
             VALUES ($1, 'Tampered', 'Tampered', 'Tampered')
             ON CONFLICT (org_id) DO UPDATE SET sales_targets = EXCLUDED.sales_targets;`,
            [ORG_A],
          );
        }),
      ).rejects.toThrow(/row-level security/i);

      // Cross-company UPDATE as ORG_B affects 0 rows of ORG_A and cannot rewrite org_id to ORG_A.
      await runTenantTransaction(appClient, ORG_B, async (tx) => {
        const updated = await tx.query<{ order_id: string }>(
          `UPDATE public.orders SET status = 'cancelled' WHERE org_id = $1 RETURNING order_id;`,
          [ORG_A],
        );
        expect(updated).toEqual([]);
      });

      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(
            `UPDATE public.orders SET org_id = $1 WHERE org_id = $2;`,
            [ORG_A, ORG_B],
          );
        }),
      ).rejects.toThrow(/row-level security/i);

      // DELETE is denied outright for the least-privilege connector role (orders & company_settings).
      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(`DELETE FROM public.orders WHERE org_id = $1;`, [ORG_B]);
        }),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(`DELETE FROM public.company_settings WHERE org_id = $1;`, [ORG_B]);
        }),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(`DELETE FROM public.company_playbooks WHERE org_id = $1;`, [ORG_B]);
        }),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(`DELETE FROM public.bulk_imports WHERE org_id = $1;`, [ORG_B]);
        }),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(`DELETE FROM public.bulk_import_errors WHERE org_id = $1;`, [ORG_B]);
        }),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        runTenantTransaction(appClient, ORG_B, async (tx) => {
          await tx.query(`DELETE FROM public.sales_reports WHERE org_id = $1;`, [ORG_B]);
        }),
      ).rejects.toThrow(/permission denied/i);

      // 3. Reusing the exact same pooled pg.Client across companies never leaks app.tenant_id.
      const seenA = await runTenantTransaction(appClient, ORG_A, (tx) =>
        tx.query<{ order_id: string }>(`SELECT order_id FROM public.orders;`),
      );
      expect(seenA.map((r) => r.order_id)).toEqual(["ord_a_1"]);

      const seenB = await runTenantTransaction(appClient, ORG_B, (tx) =>
        tx.query<{ order_id: string }>(`SELECT order_id FROM public.orders;`),
      );
      expect(seenB.map((r) => r.order_id)).toEqual(["ord_b_1"]);

      const afterCommit = await appClient.query<{ cnt: number }>(
        `SELECT COUNT(*)::INT AS cnt FROM public.orders;`,
      );
      expect(afterCommit.rows[0]?.cnt).toBe(0);

      // 4. Every MCP sales tool through forTenant(HYPERDRIVE, ORG_B) sees only ORG_B.
      const fakeHyperdriveEnv = {
        HYPERDRIVE: { connectionString: appUrl! },
      };

      const settingsB = await forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
        getCompanySettings(tx, ORG_B, "Company B"),
      );
      expect(settingsB.currency).toBe("PKR");
      expect(settingsB.fiscalYearStartMonth).toBe(7);

      const playbookB = await forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
        getCompanyPlaybook(tx, ORG_B, "Company B"),
      );
      expect(playbookB.salesTargets).toContain("Company B");
      expect(playbookB.salesTargets).not.toContain("Company A");

      const orderB = await forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
        getOrder(tx, ORG_B, "Company B", "ord_b_1"),
      );
      expect(orderB.orderId).toBe("ord_b_1");

      await expect(
        forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
          getOrder(tx, ORG_B, "Company B", "ord_a_1"),
        ),
      ).rejects.toThrow(/was not found for your company/i);

      const schemaB = await forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
        describeSalesSchema(tx, ORG_B, "Company B"),
      );
      expect(schemaB.tables.find((t) => t.name === "orders")?.rowCount).toBe(1);

      for (const question of BUSINESS_QUESTIONS) {
        const res = await forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
          runBusinessQuestion(tx, ORG_B, "Company B", question),
        );
        expect(JSON.stringify(res)).not.toContain("Customer a");
        expect(JSON.stringify(res)).not.toContain("ord_a_1");
      }

      for (const scenario of COMPARE_SCENARIOS) {
        const res = await forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
          runCompareDesigns(tx, ORG_B, "Company B", scenario),
        );
        expect(JSON.stringify(res)).not.toContain("ord_a_1");
      }

      const ordersB = await forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
        listOrders(tx, ORG_B, "Company B", {}),
      );
      expect(ordersB.orders.map((o) => o.orderId)).toEqual(["ord_b_1"]);

      const summaryB = await forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
        getSalesSummary(tx, ORG_B, "Company B", "customer", 10),
      );
      expect(summaryB.rows).toHaveLength(1);
      expect(summaryB.rows[0]?.customer_id).toBe("cust_b");

      // Identical "not found" error whether customer/product is missing or belongs to ORG_A.
      let crossCustMsg = "";
      let missingCustMsg = "";
      try {
        await forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
          createOrder(tx, ORG_B, "Company B", {
            customerId: "cust_a",
            items: [{ productId: "prod_b", quantity: 1 }],
          }),
        );
      } catch (err) {
        expect(err).toBeInstanceOf(SalesValidationError);
        crossCustMsg = (err as Error).message.replace("cust_a", "<ID>");
      }
      try {
        await forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
          createOrder(tx, ORG_B, "Company B", {
            customerId: "cust_nonexistent",
            items: [{ productId: "prod_b", quantity: 1 }],
          }),
        );
      } catch (err) {
        expect(err).toBeInstanceOf(SalesValidationError);
        missingCustMsg = (err as Error).message.replace("cust_nonexistent", "<ID>");
      }
      expect(crossCustMsg).toBe(missingCustMsg);

      // Semantic policy & product search through forTenant(HYPERDRIVE, ORG_B) never leaks ORG_A passages/products.
      const policyResB = await forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
        searchSalesPolicyWithVector(
          tx,
          ORG_B,
          "Company B",
          "Can I give a 15% new customer discount?",
          deterministicEmbed("Can I give a 15% new customer discount?"),
          { embedderMode: "deterministic" },
        ),
      );
      expect(JSON.stringify(policyResB.passages)).not.toContain("Company A");
      expect(JSON.stringify(policyResB.passages)).not.toContain("15%");

      const prodResB = await forTenant(fakeHyperdriveEnv, { orgId: ORG_B }, (tx) =>
        findProductsWithVector(
          tx,
          ORG_B,
          "Company B",
          "vaccine cold storage",
          deterministicEmbed("vaccine cold storage"),
        ),
      );
      expect(JSON.stringify(prodResB)).not.toContain("prod_a");
    });

    it("demonstrates all 3 planted bugs: matrix catches WITH CHECK (true) and missing forTenant, while query check catches missing WHERE org_id", async () => {
      // Planted Bug 1: Temporarily relax WITH CHECK to `true` as owner, then prove
      // `stockroom_app` acting as ORG_B can insert an ORG_A row (caught by the
      // data matrix) before restoring the strict WITH CHECK policy in `finally`.
      try {
        await ownerClient.query(`
          ALTER POLICY tenant_isolation ON public.customers
          USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
          WITH CHECK (true);
        `);

        // Note: omit RETURNING so Postgres evaluates only WITH CHECK (true)
        // on the INSERT, rather than checking USING visibility for RETURNING.
        await runTenantTransaction(appClient, ORG_B, (tx) =>
          tx.query(
            `INSERT INTO public.customers (org_id, customer_id, name, email, city)
             VALUES ($1, 'cust_planted_leak', 'Leaked', 'leak@example.test', 'Lahore');`,
            [ORG_A],
          ),
        );
        const leakedVerify = await runTenantTransaction(ownerClient, ORG_A, (tx) =>
          tx.query<{ customer_id: string }>(
            `SELECT customer_id FROM public.customers WHERE org_id = $1 AND customer_id = 'cust_planted_leak';`,
            [ORG_A],
          ),
        );
        expect(leakedVerify).toEqual([{ customer_id: "cust_planted_leak" }]);
      } finally {
        await ownerClient.query(`
          ALTER POLICY tenant_isolation ON public.customers
          USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
          WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
        `);
        await runTenantTransaction(ownerClient, ORG_A, (tx) =>
          tx.query(
            `DELETE FROM public.customers WHERE org_id = $1 AND customer_id = 'cust_planted_leak';`,
            [ORG_A],
          ),
        ).catch(() => {});
      }

      // Planted Bug 2: Running a tool query outside forTenant (no app.tenant_id set)
      // fails the matrix expectation because ORG_B's existing orders disappear (0 rows).
      const directAppExecutor: SqlExecutor = {
        async query(sql, params = []) {
          const res = await appClient.query(sql, [...params]);
          return res.rows;
        },
      };
      const outsideTx = await listOrders(directAppExecutor, ORG_B, "Company B", {});
      expect(outsideTx.count).toBe(0);

      // Planted Bug 3: A query omitting `WHERE org_id = $1` STILL returns only ORG_B rows
      // inside `forTenant` (because forced RLS masks the bug), so the data matrix misses it —
      // whereas `validateBusinessQueryHasOrgFilter` catches it immediately.
      const buggySql = `SELECT order_id FROM public.orders ORDER BY order_date DESC;`;
      const maskedByRls = await runTenantTransaction(appClient, ORG_B, (tx) =>
        tx.query<{ order_id: string }>(buggySql),
      );
      expect(maskedByRls.map((r) => r.order_id)).toEqual(["ord_b_1"]);

      expect(() =>
        validateBusinessQueryHasOrgFilter({
          name: "planted_missing_org_where",
          sql: buggySql,
        }),
      ).toThrow(/missing an explicit org_id = \$1/i);
    });
  },
);
