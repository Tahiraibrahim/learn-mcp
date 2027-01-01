---
name: monthly-sales-review
description: Guide a structured monthly sales review for the signed-in Stockroom company using get_sales_summary, list_orders, MCP App widgets, and a concise narrative summary with recommendations. Use when the user asks for a monthly sales review, revenue performance report, or period close summary.
---

# Monthly Sales Review Playbook

Follow this procedure to prepare a clear, accurate monthly sales review for the currently connected company. Never ask for or pass an `orgId` or `companyId`; every Stockroom tool scopes data automatically from the caller's verified token.

## 1. Check Company Context

1. Call `get_company_settings` to load the company's reporting `currency`, `fiscalYearStartMonth`, and `salesThreshold`.
2. If the `company-playbook` skill is available for this company, load it to check the company's specific sales targets, product terms, and sign-off steps before writing the final summary.

## 2. Pull Aggregated Revenue & Trends (Sales Chart Widget)

1. Call `get_sales_summary` with `groupBy: "month"` (and `limit: 12`). This renders the interactive **Sales Chart** widget (`ui://stockroom/sales-chart`) and returns exact monthly non-cancelled totals.
2. Call `get_sales_summary` with `groupBy: "product"` (`limit: 5`) and/or `groupBy: "customer"` (`limit: 5`) to identify top-performing SKUs and key accounts.
3. Optionally call `answer_business_question` with `question: "order_status_breakdown"` or `"average_order_value"` if the user wants cancellation rates or AOV metrics.
4. Always report the exact figures returned by the tools—never recalculate sums by hand.

## 3. Inspect Period Orders (Orders Table Widget)

1. Call `list_orders` with `startDate` and `endDate` (`YYYY-MM-DD`) covering the review month (and `limit: 25`) to display the interactive **Orders Table** widget (`ui://stockroom/orders-table`).
2. Highlight any orders meeting or exceeding `salesThreshold`, and note any `processing` or `cancelled` orders that need follow-up.

## 4. Write the Narrative Summary & Recommendations

Structure your final response concisely using the company's reporting currency:

- **Headline Metrics:** Total non-cancelled revenue, order count, and units sold for the period compared with the prior month (and the company's target from `company-playbook` if available).
- **Top Drivers:** Top products and customers contributing to revenue.
- **Exceptions & Risk:** Cancelled or stalled `processing` orders, or orders above `salesThreshold`.
- **Recommendations & Next Steps:** 2–3 concrete actions for the next month, plus any required sign-off steps from `company-playbook`.
