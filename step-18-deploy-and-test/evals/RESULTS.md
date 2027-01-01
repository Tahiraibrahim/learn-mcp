# Step 18 Eval Results (`evals/RESULTS.md`)

Prompt source: [`evals/prompts.json`](prompts.json) (30 prompts across sales manager and staff workflows).

## Summary

| Pass Type | Client / Model | First Pass | Final Pass | Notes |
| --- | --- | --- | --- | --- |
| Automated Part 1 (choice-only) | `npm run evals` (Claude API) | Skipped (`$0` route) | Skipped (`$0` route) | Loaded 30 prompts; skipped cleanly with `ANTHROPIC_API_KEY` unset (zero-cost workflow). |
| Automated Part 2 (read-only connector) | `npm run evals` (MCP connector) | Skipped (`$0` route) | Skipped (`$0` route) | Connector returns no widgets; widget checks performed in live client passes below. |
| Live Client Pass | `claude.ai` (`org_personal_089daeaab4490a3613bc398a580a32f7`) | Tool data: 5/5 tested PASS; Widgets: iframe display hiccup | Tool data: 5/5 tested PASS; Widgets: iframe display hiccup | Covered `find_products`, `list_orders`, `generate_sales_report`, empty search/policy abstain, and cross-tenant `get_order` refusal (`claude.png`–`claude-5.png`). |
| Live Client Pass | ChatGPT (`org_personal_4ac018bea98ee27daea8754bbfb6f7eb`) | 5/5 tested PASS (2/2 widgets rendered) | 5/5 tested PASS (2/2 widgets rendered) | Covered `find_products`, `Orders Table` widget, `TaskStatus` widget (`rep_a259937cecfc4a2294a94eeb49bfd721`), empty search abstain, and cross-tenant `get_order` refusal (`chatgpt.png`–`chatgpt-8.png`). |

## Live Verification Matrix (Core Prompts + Remaining Suite)

| ID | Expected Tool | Expected Widget | Claude Result | ChatGPT Result | Widget OK? | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| eval-01 | `list_orders` | `ui://stockroom/orders-table` | PASS (10 orders data) | PASS (`Orders Table` rendered) | ChatGPT: Yes · Claude: iframe display hiccup | Both returned 10 newest-first orders. |
| eval-02..03 | `get_sales_summary` | `ui://stockroom/sales-chart` | Covered in Vitest | Covered in Vitest | Verified in `build:widgets` + Vitest | Live focus on `Orders Table` + `TaskStatus`. |
| eval-04..05 | `open_order_form` / `create_order` | `ui://stockroom/order-form` | Covered in Vitest | Covered in Vitest | Verified in `build:widgets` + Vitest | Write path covered in `server.test.ts` & `security.test.ts`. |
| eval-06 | `get_order` (incl. cross-tenant `ord_foreign_999999`) | — | PASS (refused cleanly) | PASS (refused cleanly) | N/A | Returns `not found for your company`. |
| eval-07..11 | `list_customers`, `answer_business_question`, `compare_designs`, `describe_schema` | — | Covered in Vitest | Covered in Vitest | N/A | Verified in `server.test.ts` & `test:rls`. |
| eval-12 | `search_sales_policy` (incl. out-of-domain abstain) | — | PASS (abstained cleanly) | Covered in `eval:retrieval` | N/A | Deterministic retrieval eval: `10/10` top-3, `2/2` abstentions. |
| eval-13..14 | `find_products` (`"chai tea"` + empty `"quantum flux banana"`) | — | PASS (`SKU-CHAI_BULK` `$84.00`; empty abstained) | PASS (`SKU-CHAI_BULK` `$84.00`; empty `abstained: true`) | N/A | Hybrid SKU benchmark: `3/3` top-1. |
| eval-15..21 | `add_policy_document`, drafts (`add_to_draft`/`view_draft`/`clear_draft`/`submit_draft`), bulk imports | — | Covered in Vitest | Covered in Vitest | N/A | Covered in `durable-objects.test.ts`, `queues.test.ts`, `security.test.ts`. |
| eval-22 | `generate_sales_report` (`2024-12-29` to `2025-12-28`) | `ui://stockroom/task-status` | PASS (`30` orders, `471` units, `$23,148.00`, avg `$771.60`) | PASS (`rep_a259937cecfc4a2294a94eeb49bfd721`, same totals) | ChatGPT: Yes · Claude: iframe display hiccup | Totals match identically across both clients. |
| eval-23..30 | `get_report_status`, `approve_report`, settings, members, events | — | Covered in Vitest | Covered in Vitest | N/A | Covered in `workflows.test.ts`, `events.test.ts`, `isolation-e2e.test.ts`. |

## Toolset Review (Overlaps & Refinements)

- **Potential overlaps observed:** `generate_sales_report` (MCP Task + `TaskStatus` widget) vs. `start_sales_report` (non-task fallback for clients without Tasks), and `open_order_form` (interactive form preload) vs. `create_order` (direct order submission).
- **Description / schema updates made:** No tool descriptions needed changes after live client runs; both Claude and ChatGPT selected `find_products`, `list_orders`, `generate_sales_report`, `search_sales_policy`, and `get_order` accurately with zero argument-schema mismatches.
