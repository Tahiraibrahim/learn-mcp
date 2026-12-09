import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { loadOwnerDatabaseUrl } from "./env-loader.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");

const DEMO_ORG_ID = "org_demo_stockroom";

/**
 * Copies the `org_demo_stockroom` dataset into a target company (`org_id`).
 * Because `FORCE ROW LEVEL SECURITY` applies to the table owner too, we run in
 * two explicit tenant phases inside one transaction:
 *   1. `set_config('app.tenant_id', DEMO_ORG_ID, true)` to read demo rows.
 *   2. `set_config('app.tenant_id', targetOrgId, true)` to insert target rows.
 */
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

  const databaseUrl = loadOwnerDatabaseUrl(STEP_ROOT);
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    await client.query("BEGIN");

    // Phase 1: Read demo rows under DEMO_ORG_ID tenant context.
    await client.query(`SELECT set_config('app.tenant_id', $1, true);`, [
      DEMO_ORG_ID,
    ]);

    const demoFlat = await client.query<{
      order_id: string;
      order_date: string;
      order_status: string;
      customer_id: string;
      customer_name: string;
      customer_email: string;
      customer_city: string;
      product_codes: string;
      product_names: string;
      category_names: string;
      quantities: string;
      unit_prices: string;
      reported_line_total: string;
    }>(
      `SELECT order_id, order_date::TEXT AS order_date, order_status,
              customer_id, customer_name, customer_email, customer_city,
              product_codes, product_names, category_names,
              quantities, unit_prices, reported_line_total::TEXT AS reported_line_total
       FROM staging.flat_sales
       WHERE org_id = $1
       ORDER BY row_id ASC;`,
      [DEMO_ORG_ID],
    );

    const demoCustomers = await client.query<{
      customer_id: string;
      name: string;
      email: string;
      city: string;
    }>(
      `SELECT customer_id, name, email, city
       FROM public.customers
       WHERE org_id = $1
       ORDER BY customer_id ASC;`,
      [DEMO_ORG_ID],
    );

    const demoCategories = await client.query<{
      category_id: string;
      name: string;
      description: string;
    }>(
      `SELECT category_id, name, description
       FROM public.categories
       WHERE org_id = $1
       ORDER BY category_id ASC;`,
      [DEMO_ORG_ID],
    );

    const demoProducts = await client.query<{
      product_id: string;
      category_id: string;
      sku: string;
      name: string;
      catalog_price: string;
      description: string;
      description_embedding: string | null;
    }>(
      `SELECT product_id, category_id, sku, name, catalog_price::TEXT AS catalog_price,
              description, description_embedding::TEXT AS description_embedding
       FROM public.products
       WHERE org_id = $1
       ORDER BY product_id ASC;`,
      [DEMO_ORG_ID],
    );

    const demoOrders = await client.query<{
      order_id: string;
      customer_id: string;
      order_date: string;
      status: string;
    }>(
      `SELECT order_id, customer_id, order_date::TEXT AS order_date, status
       FROM public.orders
       WHERE org_id = $1
       ORDER BY order_id ASC;`,
      [DEMO_ORG_ID],
    );

    const demoItems = await client.query<{
      order_id: string;
      line_number: number;
      product_id: string;
      quantity: number;
      unit_price: string;
    }>(
      `SELECT order_id, line_number, product_id, quantity, unit_price::TEXT AS unit_price
       FROM public.order_items
       WHERE org_id = $1
       ORDER BY order_id ASC, line_number ASC;`,
      [DEMO_ORG_ID],
    );

    if (demoOrders.rows.length === 0) {
      throw new Error(
        `Demo company "${DEMO_ORG_ID}" has no orders. Run "npm run db:migrate" first.`,
      );
    }

    // Phase 2: Switch transaction-local tenant to targetOrgId and insert idempotently.
    await client.query(`SELECT set_config('app.tenant_id', $1, true);`, [
      targetOrgId,
    ]);

    const existingFlat = await client.query<{ count: string }>(
      `SELECT COUNT(*)::TEXT AS count FROM staging.flat_sales WHERE org_id = $1;`,
      [targetOrgId],
    );
    let flatInserted = 0;
    if (Number(existingFlat.rows[0]?.count ?? 0) === 0) {
      for (const row of demoFlat.rows) {
        const res = await client.query(
          `INSERT INTO staging.flat_sales (
             org_id, order_id, order_date, order_status,
             customer_id, customer_name, customer_email, customer_city,
             product_codes, product_names, category_names,
             quantities, unit_prices, reported_line_total
           ) VALUES ($1, $2, $3::DATE, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::NUMERIC(12, 2));`,
          [
            targetOrgId,
            row.order_id,
            row.order_date,
            row.order_status,
            row.customer_id,
            row.customer_name,
            row.customer_email,
            row.customer_city,
            row.product_codes,
            row.product_names,
            row.category_names,
            row.quantities,
            row.unit_prices,
            row.reported_line_total,
          ],
        );
        flatInserted += res.rowCount ?? 0;
      }
    }

    let customersInserted = 0;
    for (const row of demoCustomers.rows) {
      const res = await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, customer_id) DO NOTHING;`,
        [targetOrgId, row.customer_id, row.name, row.email, row.city],
      );
      customersInserted += res.rowCount ?? 0;
    }

    let categoriesInserted = 0;
    for (const row of demoCategories.rows) {
      const res = await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, description)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, category_id) DO NOTHING;`,
        [targetOrgId, row.category_id, row.name, row.description],
      );
      categoriesInserted += res.rowCount ?? 0;
    }

    let productsInserted = 0;
    for (const row of demoProducts.rows) {
      const res = await client.query(
        `INSERT INTO public.products (
           org_id, product_id, category_id, sku, name, catalog_price, description, description_embedding
         )
         VALUES ($1, $2, $3, $4, $5, $6::NUMERIC(10, 2), $7, $8::vector)
         ON CONFLICT (org_id, product_id) DO NOTHING;`,
        [
          targetOrgId,
          row.product_id,
          row.category_id,
          row.sku,
          row.name,
          row.catalog_price,
          row.description ?? "",
          row.description_embedding,
        ],
      );
      productsInserted += res.rowCount ?? 0;
    }

    let ordersInserted = 0;
    for (const row of demoOrders.rows) {
      const res = await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         VALUES ($1, $2, $3, $4::DATE, $5)
         ON CONFLICT (org_id, order_id) DO NOTHING;`,
        [targetOrgId, row.order_id, row.customer_id, row.order_date, row.status],
      );
      ordersInserted += res.rowCount ?? 0;
    }

    let itemsInserted = 0;
    for (const row of demoItems.rows) {
      const res = await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6::NUMERIC(10, 2))
         ON CONFLICT (org_id, order_id, line_number) DO NOTHING;`,
        [
          targetOrgId,
          row.order_id,
          row.line_number,
          row.product_id,
          row.quantity,
          row.unit_price,
        ],
      );
      itemsInserted += res.rowCount ?? 0;
    }

    await client.query("COMMIT");

    console.log(`Seeded demo sales data into company "${targetOrgId}":`);
    console.log(`  staging.flat_sales : +${flatInserted} row(s)`);
    console.log(`  public.customers   : +${customersInserted} row(s)`);
    console.log(`  public.categories  : +${categoriesInserted} row(s)`);
    console.log(`  public.products    : +${productsInserted} row(s)`);
    console.log(`  public.orders      : +${ordersInserted} row(s)`);
    console.log(`  public.order_items : +${itemsInserted} row(s)`);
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
