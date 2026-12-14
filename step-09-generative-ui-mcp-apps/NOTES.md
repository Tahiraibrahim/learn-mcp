# Step 09 Notes: Generative UI with MCP Apps

**Live MCP URL:** `https://learn-mcp-step-09.tahiraibrahim.workers.dev/mcp`

---

## React MCP App Widgets & `ui://` Resources

All three widgets are built with React 19 and standard `@modelcontextprotocol/ext-apps` (`@modelcontextprotocol/ext-apps/react` + `@modelcontextprotocol/ext-apps/server`) APIs—with no client-specific `window.openai` calls and no external CDN scripts. `scripts/build-widgets.mjs` bundles each entry via Vite + `vite-plugin-singlefile` into self-contained HTML strings in `src/widgets/generated/widget-bundles.ts`, registered via `registerAppResource` with `mimeType: "text/html;profile=mcp-app"` and `_meta.ui: { prefersBorder: true, csp: {} }`:

| Widget | `ui://` Resource | Linked Tool(s) (`_meta.ui.resourceUri`) | Bundle Size | Interactive `app.callServerTool` Flow |
| --- | --- | --- | --- | --- |
| **OrdersTable** (`widgets/orders-table.tsx`) | `ui://stockroom/orders-table` | `list_orders` | ~540.9 KB (`553,882` bytes) | Filters by `status`, `startDate`/`fromDate`, and `endDate`/`toDate`, and paginates via `cursor` calling `list_orders` while keeping `appliedFilters` pinned to the active cursor. |
| **SalesChart** (`widgets/sales-chart.tsx`) | `ui://stockroom/sales-chart` | `get_sales_summary` | ~540.3 KB (`553,251` bytes) | Self-contained SVG bar chart + accessible breakdown table with `month` / `product` / `customer` switcher calling `get_sales_summary`. |
| **OrderForm** (`widgets/order-form.tsx`) | `ui://stockroom/order-form` | `open_order_form`, `create_order` | ~544.1 KB (`557,138` bytes) | Loads verified company customers, catalog products, and currency from `open_order_form` (plus `list_customers` support) and submits multi-line orders to `create_order` with live totals, validation, and confirmation states. |

Every widget-linked tool keeps `z.strictObject` input validation, derives `orgId` solely from the verified `TenantContext` (re-checked live in D1 on every request and enforced by Neon forced RLS), and returns a concise text summary alongside `structuredContent` within the ~130 KB payload budget so non-UI clients degrade gracefully.

---

## Verification

- **Widget bundle & TypeScript checks:** `npm run build:widgets` produced all three self-contained HTML bundles with zero external script/asset references; `npm run typecheck` (`wrangler types && tsc && tsc -p widgets/tsconfig.json`) passed with zero errors.
- **Static SQL tenant-filter check:** `npm run db:check-queries` passed across all **38/38** business SQL queries (`org_id = $1` verified on every query, including `list_orders.from_to_status`, `list_customers.select`, and `open_order_form.list_products`).
- **Workers runtime & cross-tenant tests:** `npm test` passed **31/31** tests in Miniflare (`test/server.test.ts`: **25/25** covering `ui://` MIME/CSP checks, `_meta.ui.resourceUri` linkage, payload budgets, `open_order_form`/`create_order` flow, and `status` + `fromDate`/`toDate` + `startDate`/`endDate` + cursor filtering; `test/tenancy/tenancy.test.ts`: **6/6** covering shared vs. dedicated cross-tenant isolation).
- **Live-Neon RLS suite:** `npm run test:rls` passed **7/7** tests against Neon (`test-rls/rls.test.ts`), verifying `stockroom_app` `NOBYPASSRLS` permissions, `FORCE ROW LEVEL SECURITY`, Lesson 19.12 data matrix across tables/tools, and planted-bug detection.
- **Live Claude & ChatGPT verification:** Verified all three widgets rendering and calling tools back in both clients:
  - **Claude Desktop (`claude.png`, `claude-2.png`, `claude-3.png`, `claude-4.png`):** Rendered `OrdersTable` (`list_orders`), `SalesChart` (`get_sales_summary` by product), and `OrderForm` (`open_order_form` + live `create_order` submission creating order `ord_b9c4930da1494166a047c066a6ea0485`).
  - **ChatGPT (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`, `chatgpt-4.png`):** Rendered `OrdersTable` (`list_orders`), `SalesChart` (`get_sales_summary` by product), and `OrderForm` (`open_order_form` + live `create_order` submission creating order `ord_a86ad4670c1749cf80feeba5729cc6d1`).

---

## Reflection

- **What I learned:** I learned how to bundle self-contained React MCP App widgets with `@modelcontextprotocol/ext-apps` and `vite-plugin-singlefile` so a single stateless Cloudflare Worker can serve interactive `ui://` screens (`text/html;profile=mcp-app`) across both Claude and ChatGPT without external CDN dependencies.
- **What was hard and how I got past it:** Live ChatGPT testing surfaced `list_orders` filter errors and expired-branch Hyperdrive failures, which I resolved by adding explicit PostgreSQL `($n::TEXT)::DATE` and `::INTEGER` casts, case-insensitive `status` and `fromDate`/`toDate` normalization, `appliedFilters`-pinned pagination in `OrdersTable`, and updated Hyperdrive bindings after refreshing the Neon branch.
- **What I will learn next on my own:** Next, I will learn how to build and serve tenant-scoped Skills over MCP in Step 10 so reusable company workflows travel alongside our tools and widgets.
