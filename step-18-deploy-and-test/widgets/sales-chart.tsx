import { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "./shared/widget.css";
import { formatMoney, useStockroomApp } from "./shared/useStockroomApp.ts";

type GroupBy = "month" | "product" | "customer";

interface SalesSummaryPayload {
  companyId: string;
  companyName: string;
  groupBy: GroupBy;
  description: string;
  rowCount: number;
  hasMore: boolean;
  rows: Array<Record<string, string | number | boolean | null>>;
  note?: string;
}

interface ChartPoint {
  key: string;
  label: string;
  shortLabel: string;
  value: number;
  detail: string;
}

const DIMENSIONS: ReadonlyArray<{ id: GroupBy; label: string }> = [
  { id: "month", label: "By Month" },
  { id: "product", label: "By Product" },
  { id: "customer", label: "By Customer" },
];

function truncateLabel(value: string, maxLen = 14): string {
  return value.length > maxLen ? `${value.slice(0, maxLen - 1)}…` : value;
}

function normalizeRows(payload: SalesSummaryPayload | null): ChartPoint[] {
  if (!payload || !Array.isArray(payload.rows)) {
    return [];
  }
  return payload.rows.map((row, index) => {
    if (payload.groupBy === "month") {
      const month = String(row.month ?? `M${index + 1}`);
      const revenue = Number(row.revenue ?? 0);
      const orders = Number(row.order_count ?? 0);
      const units = Number(row.units_sold ?? 0);
      return {
        key: month,
        label: month,
        shortLabel: month,
        value: revenue,
        detail: `${orders} order(s), ${units} unit(s)`,
      };
    }
    if (payload.groupBy === "product") {
      const name = String(row.product_name ?? row.sku ?? `Product ${index + 1}`);
      const revenue = Number(row.revenue ?? 0);
      const units = Number(row.units_sold ?? 0);
      const category = String(row.category_name ?? "");
      return {
        key: String(row.product_id ?? index),
        label: name,
        shortLabel: truncateLabel(name, 14),
        value: revenue,
        detail: `${units} unit(s)${category ? ` · ${category}` : ""}`,
      };
    }
    const name = String(row.customer_name ?? `Customer ${index + 1}`);
    const spend = Number(row.total_spend ?? 0);
    const orders = Number(row.order_count ?? 0);
    const city = String(row.city ?? "");
    return {
      key: String(row.customer_id ?? index),
      label: name,
      shortLabel: truncateLabel(name, 14),
      value: spend,
      detail: `${orders} order(s)${city ? ` · ${city}` : ""}`,
    };
  });
}

function SalesChartWidget() {
  const {
    isConnected,
    connectionError,
    hostContext,
    payload,
    toolError,
    isLoading,
    callTool,
    setPayload,
  } = useStockroomApp<SalesSummaryPayload>("StockroomSalesChart");

  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const insets = hostContext?.safeAreaInsets;

  const points = useMemo(() => normalizeRows(payload), [payload]);
  const maxValue = useMemo(
    () => Math.max(1, ...points.map((point) => point.value)),
    [points],
  );
  const totalRevenue = useMemo(
    () => points.reduce((sum, point) => sum + point.value, 0),
    [points],
  );

  const activePoint = points[selectedIndex] ?? points[0] ?? null;

  async function switchDimension(nextGroupBy: GroupBy) {
    const { data } = await callTool<SalesSummaryPayload>("get_sales_summary", {
      groupBy: nextGroupBy,
      limit: 12,
    });
    if (data) {
      setPayload(data);
      setSelectedIndex(0);
    }
  }

  const chartWidth = Math.max(420, points.length * 56);
  const chartHeight = 200;
  const padTop = 22;
  const padBottom = 38;
  const plotHeight = chartHeight - padTop - padBottom;
  const slotWidth = points.length > 0 ? chartWidth / points.length : chartWidth;
  const barWidth = Math.max(18, Math.min(40, slotWidth * 0.58));

  return (
    <main
      className="sr-shell"
      style={
        insets
          ? {
              paddingTop: `${Math.max(14, insets.top)}px`,
              paddingRight: `${Math.max(14, insets.right)}px`,
              paddingBottom: `${Math.max(14, insets.bottom)}px`,
              paddingLeft: `${Math.max(14, insets.left)}px`,
            }
          : undefined
      }
    >
      <header className="sr-header">
        <div className="sr-title-group">
          <h1 className="sr-title">Sales Summary</h1>
          <p className="sr-subtitle">
            {payload
              ? `${payload.companyName} — ${payload.description}`
              : "Waiting for sales summary data…"}
          </p>
        </div>
        {payload ? (
          <span className="sr-pill">
            <span>{points.length} group(s)</span>
            <span aria-hidden="true">·</span>
            <span>{formatMoney(totalRevenue)}</span>
          </span>
        ) : null}
      </header>

      {connectionError ? (
        <div className="sr-alert sr-alert-error" role="alert">
          Host connection failed: {connectionError.message}
        </div>
      ) : null}

      <div className="sr-toolbar" role="group" aria-label="Summary grouping">
        {DIMENSIONS.map((dim) => {
          const active = payload?.groupBy === dim.id;
          return (
            <button
              key={dim.id}
              type="button"
              className={`sr-btn ${active ? "sr-btn-active" : ""}`}
              aria-pressed={active}
              disabled={!isConnected || isLoading}
              onClick={() => void switchDimension(dim.id)}
            >
              {dim.label}
            </button>
          );
        })}
      </div>

      <div aria-live="polite">
        {toolError ? (
          <div className="sr-alert sr-alert-error" role="alert">
            {toolError}
          </div>
        ) : null}
      </div>

      {!payload && !toolError ? (
        <div className="sr-alert sr-alert-info">
          {isConnected ? "Loading sales summary…" : "Connecting to host…"}
        </div>
      ) : points.length === 0 ? (
        <div className="sr-alert sr-alert-info">
          {payload?.note ?? "No non-cancelled sales data available yet."}
        </div>
      ) : (
        <div className="sr-card" style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          {activePoint ? (
            <div
              className="sr-alert sr-alert-info"
              aria-live="polite"
              style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}
            >
              <strong>{activePoint.label}</strong>
              <span>
                {formatMoney(activePoint.value)} ({activePoint.detail})
              </span>
            </div>
          ) : null}

          <div style={{ overflowX: "auto" }}>
            <svg
              viewBox={`0 0 ${chartWidth} ${chartHeight}`}
              role="img"
              aria-label={`Bar chart of non-cancelled sales grouped by ${payload?.groupBy ?? "month"}`}
              style={{ width: "100%", minWidth: `${Math.min(chartWidth, 420)}px`, height: "auto", display: "block" }}
            >
              <line
                x1={0}
                y1={padTop + plotHeight}
                x2={chartWidth}
                y2={padTop + plotHeight}
                stroke="var(--sr-border)"
                strokeWidth={1}
              />
              {points.map((point, index) => {
                const barHeight = Math.max(4, (point.value / maxValue) * plotHeight);
                const x = index * slotWidth + (slotWidth - barWidth) / 2;
                const y = padTop + plotHeight - barHeight;
                const isSelected = index === selectedIndex;

                return (
                  <g key={point.key}>
                    <rect
                      x={x}
                      y={y}
                      width={barWidth}
                      height={barHeight}
                      rx={4}
                      fill="var(--sr-accent)"
                      opacity={isSelected ? 1 : 0.72}
                      tabIndex={0}
                      role="button"
                      aria-label={`${point.label}: ${formatMoney(point.value)}, ${point.detail}`}
                      onClick={() => setSelectedIndex(index)}
                      onFocus={() => setSelectedIndex(index)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedIndex(index);
                        }
                      }}
                      style={{ cursor: "pointer" }}
                    />
                    <text
                      x={x + barWidth / 2}
                      y={y - 6}
                      textAnchor="middle"
                      fontSize="10"
                      fill="var(--sr-muted)"
                    >
                      {point.value >= 1000
                        ? `$${(point.value / 1000).toFixed(1)}k`
                        : `$${Math.round(point.value)}`}
                    </text>
                    <text
                      x={x + barWidth / 2}
                      y={padTop + plotHeight + 16}
                      textAnchor="middle"
                      fontSize="10"
                      fill="var(--sr-ink)"
                    >
                      {point.shortLabel}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>

          <div className="sr-table-wrap">
            <table className="sr-table">
              <thead>
                <tr>
                  <th scope="col">
                    {payload?.groupBy === "month"
                      ? "Month"
                      : payload?.groupBy === "product"
                        ? "Product"
                        : "Customer"}
                  </th>
                  <th scope="col">Details</th>
                  <th scope="col" className="sr-num">
                    Amount
                  </th>
                </tr>
              </thead>
              <tbody>
                {points.map((point, index) => (
                  <tr key={point.key}>
                    <td>
                      <button
                        type="button"
                        className="sr-btn"
                        style={{ padding: "2px 8px", minHeight: "26px" }}
                        onClick={() => setSelectedIndex(index)}
                      >
                        {point.label}
                      </button>
                    </td>
                    <td className="sr-subtitle">{point.detail}</td>
                    <td className="sr-num">{formatMoney(point.value)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChartWidget />
  </StrictMode>,
);
