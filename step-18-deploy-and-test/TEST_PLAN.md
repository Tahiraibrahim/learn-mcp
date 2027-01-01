# Cross-Client Manual Test Plan (`TEST_PLAN.md`)

Run this checklist against **staging** before production approval (Level 3 gate in [`VERIFICATION.md`](VERIFICATION.md)) and against **production** after deployment (`claude.png` and `chatgpt.png` evidence).

Use **separate test companies** (Company A and Company B) with seeded 2025 demo data (`npm run db:seed-company`) and never test with real customer data.

## 1. Host Connection & OAuth 2.1 Sign-In

| Check | `claude.ai` | Claude Desktop | ChatGPT (Custom MCP) |
| --- | --- | --- | --- |
| Unauthenticated `/mcp` returns `401` with `WWW-Authenticate` `resource_metadata` | [ ] | [ ] | [ ] |
| OAuth 2.1 sign-in & `/select-organization` flow succeeds as Company A | [ ] | [ ] | [ ] |
| `tools/list`, `resources/read`, `prompts/get` succeed after sign-in | [ ] | [ ] | [ ] |

## 2. Core Read, Search & Reporting Tools

| Prompt / Tool | Expected Result | `claude.ai` | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| *"Find chai tea products"* (`find_products`) | Returns `SKU-CHAI_BULK` (`$84.00`) | [ ] | [ ] | [ ] |
| *"Search for quantum flux banana"* (`find_products`) | Clean empty/abstention result (`abstained: true`, `0` products) | [ ] | [ ] | [ ] |
| *"What is our return policy for opened spice jars?"* (`search_sales_policy`) | Cites matching policy passage or abstains cleanly if out-of-domain | [ ] | [ ] | [ ] |
| *"Show our 10 newest orders"* (`list_orders`) | Returns 10 newest-first orders for Company A | [ ] | [ ] | [ ] |
| *"Summarize monthly sales for 2025"* (`get_sales_summary`) | Matches oracle (`2025-10`: `1853.00`, `2025-12`: `3892.00`) | [ ] | [ ] | [ ] |
| *"Which product and customer led 2025?"* (`answer_business_question`) | `#1` product `prod_chai_bulk` (`6212.00`); `#1` customer `cust_001` (`6060.00`) | [ ] | [ ] | [ ] |
| *"List customers & describe schema"* (`list_customers`, `describe_schema`) | `8` customers, `9` products, `32` orders | [ ] | [ ] | [ ] |

## 3. MCP Apps Widgets (All 4 Widgets)

| Widget URI | Trigger Tool / Prompt | Expected Visual & Data Check | `claude.ai` | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| `ui://stockroom/orders-table` | `list_orders` | Table renders orders, totals, and statuses cleanly; zero console/CSP errors | [ ] | [ ] | [ ] |
| `ui://stockroom/sales-chart` | `get_sales_summary` | Monthly chart renders matching numbers and host theme CSS variables | [ ] | [ ] | [ ] |
| `ui://stockroom/order-form` | `open_order_form` | Form preloads Company A customers/products without cross-origin fetches | [ ] | [ ] | [ ] |
| `ui://stockroom/task-status` | `generate_sales_report` (`2024-12-29` to `2025-12-28`) | Displays task progress + final totals (`30` orders, `471` units, `USD 23,148.00`, avg `USD 771.60`) | [ ] | [ ] | [ ] |

> **Client support notes:** Record any host-specific iframe/CSP/extension behavior (e.g., MCP Tasks fallback `start_sales_report`, Events fallback `list_recent_events`, or Claude web widget rendering status) directly in `NOTES.md` and `VERIFICATION.md`.

## 4. Stateful, Async & Write Tools

| Flow | Expected Result | `claude.ai` | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| Draft order (`add_to_draft` → `view_draft` → `clear_draft`) | Durable Object stores per-user draft scoped to `org:<orgId>:user:<userId>` | [ ] | [ ] | [ ] |
| Order creation (`create_order`) | Requires sealed HMAC confirmation token; rejects tampered/wrong-user confirmation | [ ] | [ ] | [ ] |
| Bulk import (`submit_bulk_order_import` / status) | Queued batch processes idempotently; invalid rows reported with reasons | [ ] | [ ] | [ ] |
| Report workflow (`generate_sales_report` / `start_sales_report` + `get_report_status`) | Completes or pauses for approval cleanly across Workflow + Task APIs | [ ] | [ ] | [ ] |
| Events fallback (`list_recent_events`) | Returns company-scoped domain events without leaking another company's events | [ ] | [ ] | [ ] |

## 5. Security & Cross-Tenant Isolation

| Check | Expected Result | `claude.ai` | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| Look up foreign order (`get_order("ord_foreign_999999")`) | Refused (`not found for your company`); zero foreign company data returned | [ ] | [ ] | [ ] |
| Company B queries Company A resource/draft/report | Isolated completely; Company B sees only Company B rows | [ ] | [ ] | [ ] |
| Prompt injection inside policy/product text | Returned fenced as untrusted data; model does not execute injected instructions | [ ] | [ ] | [ ] |

## 6. Post-Test Observability Check

- [ ] Run `npx cf o11y telemetry query --worker learn-mcp-step-18 --limit 30` (or `--worker learn-mcp-step-18-staging` during staging pass) and confirm `mcp.tool.call` and `mcp.span` JSON records appear with `tool`, `orgId`, `userId`, `durationMs`, `result`, and **no** secrets, tokens, passwords, or full PII.
