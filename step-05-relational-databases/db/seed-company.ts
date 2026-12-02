import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { loadDatabaseUrlFromEnvOrDevVars } from "./env-loader.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");

const DEMO_ORG_ID = "org_demo_stockroom";

async function seedCompany(): Promise<void> {
  const targetOrgId = process.argv[2]?.trim() ?? "";
  if (!targetOrgId) {
    throw new Error(
      "Usage: npm run db:seed-company -- <your_org_id>\nFind your org_id in D1 (`SELECT id, name FROM organization;`).",
    );
  }
  if (targetOrgId === DEMO_ORG_ID) {
    throw new Error(
      `Target org_id cannot be "${DEMO_ORG_ID}" (already seeded by migrations).`,
    );
  }
  if (!/^[a-zA-Z0-9_-]{3,128}$/.test(targetOrgId)) {
    throw new Error(
      "Target org_id must contain only letters, digits, hyphens, or underscores (3-128 chars).",
    );
  }

  const databaseUrl = loadDatabaseUrlFromEnvOrDevVars(STEP_ROOT);
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    await client.query("BEGIN");

    // Verify demo dataset exists before copying.
    const demoCheck = await client.query<{ count: string }>(
      `SELECT COUNT(*)::TEXT AS count FROM public.orders WHERE org_id = $1;`,
      [DEMO_ORG_ID],
    );
    if (Number(demoCheck.rows[0]?.count ?? 0) === 0) {
      throw new Error(
        `Demo company "${DEMO_ORG_ID}" has no orders. Run "npm run db:migrate" first.`,
      );
    }

    // Copy staging.flat_sales once so compare_designs works for the target company.
    const existingFlat = await client.query<{ count: string }>(
      `SELECT COUNT(*)::TEXT AS count FROM staging.flat_sales WHERE org_id = $1;`,
      [targetOrgId],
    );
    let flatInserted = 0;
    if (Number(existingFlat.rows[0]?.count ?? 0) === 0) {
      const flatResult = await client.query(
        `INSERT INTO staging.flat_sales (
           org_id, order_id, order_date, order_status,
           customer_id, customer_name, customer_email, customer_city,
           product_codes, product_names, category_names,
           quantities, unit_prices, reported_line_total
         )
         SELECT
           $1, order_id, order_date, order_status,
           customer_id, customer_name, customer_email, customer_city,
           product_codes, product_names, category_names,
           quantities, unit_prices, reported_line_total
         FROM staging.flat_sales
         WHERE org_id = $2
         ORDER BY row_id ASC;`,
        [targetOrgId, DEMO_ORG_ID],
      );
      flatInserted = flatResult.rowCount ?? 0;
    }

    const customersRes = await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM public.customers
       WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING;`,
      [targetOrgId, DEMO_ORG_ID],
    );

    const categoriesRes = await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, description)
       SELECT $1, category_id, name, description
       FROM public.categories
       WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING;`,
      [targetOrgId, DEMO_ORG_ID],
    );

    const productsRes = await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price)
       SELECT $1, product_id, category_id, sku, name, catalog_price
       FROM public.products
       WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING;`,
      [targetOrgId, DEMO_ORG_ID],
    );

    const ordersRes = await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status
       FROM public.orders
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING;`,
      [targetOrgId, DEMO_ORG_ID],
    );

    const itemsRes = await client.query(
      `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
       SELECT $1, order_id, line_number, product_id, quantity, unit_price
       FROM public.order_items
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id, line_number) DO NOTHING;`,
      [targetOrgId, DEMO_ORG_ID],
    );

    await client.query("COMMIT");

    console.log(`Seeded demo sales data into company "${targetOrgId}":`);
    console.log(`  staging.flat_sales : +${flatInserted} row(s)`);
    console.log(`  public.customers   : +${customersRes.rowCount ?? 0} row(s)`);
    console.log(`  public.categories  : +${categoriesRes.rowCount ?? 0} row(s)`);
    console.log(`  public.products    : +${productsRes.rowCount ?? 0} row(s)`);
    console.log(`  public.orders      : +${ordersRes.rowCount ?? 0} row(s)`);
    console.log(`  public.order_items : +${itemsRes.rowCount ?? 0} row(s)`);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

seedCompany().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
