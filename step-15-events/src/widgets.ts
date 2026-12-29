import type { McpServer } from "@modelcontextprotocol/server";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
} from "@modelcontextprotocol/ext-apps/server";
import {
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
  TASK_STATUS_HTML,
} from "./widgets/generated/widget-bundles.js";

export const UI_RESOURCE_URIS = {
  ORDERS_TABLE: "ui://stockroom/orders-table",
  SALES_CHART: "ui://stockroom/sales-chart",
  ORDER_FORM: "ui://stockroom/order-form",
  TASK_STATUS: "ui://stockroom/task-status",
} as const;

export interface WidgetResourceDefinition {
  key: string;
  title: string;
  uri: string;
  description: string;
  html: string;
}

export const STOCKROOM_WIDGET_RESOURCES: readonly WidgetResourceDefinition[] = [
  {
    key: "orders_table_widget",
    title: "Orders Table",
    uri: UI_RESOURCE_URIS.ORDERS_TABLE,
    description:
      "Interactive React table of company sales orders with status badges, formatted totals, date/status filters, and keyset pagination via list_orders.",
    html: ORDERS_TABLE_HTML,
  },
  {
    key: "sales_chart_widget",
    title: "Sales Chart",
    uri: UI_RESOURCE_URIS.SALES_CHART,
    description:
      "Interactive React SVG bar chart of non-cancelled sales with month, product, and customer dimension switching via get_sales_summary.",
    html: SALES_CHART_HTML,
  },
  {
    key: "order_form_widget",
    title: "Order Entry Form",
    uri: UI_RESOURCE_URIS.ORDER_FORM,
    description:
      "Interactive React order-entry form preloaded with the company's customers and products that submits create_order through the host.",
    html: ORDER_FORM_HTML,
  },
  {
    key: "task_status_widget",
    title: "Task Status",
    uri: UI_RESOURCE_URIS.TASK_STATUS,
    description:
      "Interactive React task-status view displaying sales report progress, >1-year confirmation prompts, and finished report totals.",
    html: TASK_STATUS_HTML,
  },
];

// Empty CSP declares no external origins (default block-all); all React/CSS/ext-apps
// code is bundled inline inside each self-contained HTML string.
const WIDGET_UI_META = {
  ui: {
    prefersBorder: true,
    csp: {},
  },
} as const;

export function registerStockroomUiResources(server: McpServer): void {
  for (const widget of STOCKROOM_WIDGET_RESOURCES) {
    registerAppResource(
      server,
      widget.key,
      widget.uri,
      {
        title: widget.title,
        description: widget.description,
        mimeType: RESOURCE_MIME_TYPE,
        _meta: WIDGET_UI_META,
      },
      async (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: RESOURCE_MIME_TYPE,
            text: widget.html,
            _meta: WIDGET_UI_META,
          },
        ],
      }),
    );
  }
}
