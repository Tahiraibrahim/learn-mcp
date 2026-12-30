import { StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./shared/widget.css";
import { formatMoney, useStockroomApp } from "./shared/useStockroomApp.ts";

interface MonthBucket {
  month: string;
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

interface ProductBucket {
  productId: string;
  sku: string;
  productName: string;
  unitsSold: number;
  revenue: number;
}

interface CustomerBucket {
  customerId: string;
  customerName: string;
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

interface SalesReportSummary {
  currency: string;
  periodStart: string;
  periodEnd: string;
  pagesRead: number;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  averageOrderValue: number;
  byMonth: MonthBucket[];
  byProduct: ProductBucket[];
  byCustomer: CustomerBucket[];
}

interface TaskStatusPayload {
  companyId: string;
  companyName: string;
  taskId?: string;
  reportId: string;
  status: string;
  taskStatus?: string;
  currentStep: string;
  taskProgressMessage?: string | null;
  periodStart: string;
  periodEnd: string;
  pollInterval?: number;
  confirmationRequired?: boolean;
  confirmationReason?: string | null;
  isFinished?: boolean;
  errorMessage?: string | null;
  summary?: SalesReportSummary | null;
  note?: string;
}

function resolveDisplayStatus(payload: TaskStatusPayload | null): string {
  if (!payload) return "queued";
  return payload.taskStatus ?? payload.status;
}

function isActiveDisplayStatus(displayStatus: string, isFinished?: boolean): boolean {
  if (isFinished) return false;
  return (
    displayStatus === "working" ||
    displayStatus === "queued" ||
    displayStatus === "running" ||
    displayStatus === "input_required" ||
    displayStatus === "awaiting_approval"
  );
}

function getProgressPercent(payload: TaskStatusPayload | null): number | undefined {
  if (!payload) return undefined;
  const display = resolveDisplayStatus(payload);
  if (display === "completed" || payload.status === "published") return 100;
  if (display === "cancelled" || display === "failed") return 100;
  if (display === "input_required") return 15;
  switch (payload.currentStep) {
    case "queued":
      return 10;
    case "load-orders-summary":
      return 40;
    case "compute-report-totals":
      return 70;
    case "save-report-draft":
    case "wait-for-approval":
      return 85;
    case "complete-report-task":
    case "completed":
    case "published":
      return 100;
    default:
      return undefined;
  }
}

function getBadgeClass(displayStatus: string): string {
  switch (displayStatus) {
    case "completed":
    case "published":
      return "sr-badge sr-badge-completed";
    case "working":
    case "running":
    case "queued":
    case "awaiting_approval":
      return "sr-badge sr-badge-shipped";
    case "input_required":
      return "sr-badge sr-badge-processing";
    case "cancelled":
    case "failed":
    case "refused":
      return "sr-badge sr-badge-cancelled";
    default:
      return "sr-badge";
  }
}

function TaskStatusWidget() {
  const {
    isConnected,
    connectionError,
    hostContext,
    payload,
    toolError,
    isLoading,
    callTool,
    setPayload,
  } = useStockroomApp<TaskStatusPayload>("StockroomTaskStatus");

  const [autoRefresh, setAutoRefresh] = useState(true);
  const insets = hostContext?.safeAreaInsets;

  const displayStatus = resolveDisplayStatus(payload);
  const isActive = isActiveDisplayStatus(displayStatus, payload?.isFinished);
  const progressValue = getProgressPercent(payload);
  const taskId = payload?.taskId ?? payload?.reportId;

  const refreshStatus = useCallback(async () => {
    if (!taskId) return;
    const { data } = await callTool<TaskStatusPayload>("get_report_status", {
      reportId: taskId,
    });
    if (data) {
      setPayload(data);
    }
  }, [taskId, callTool, setPayload]);

  useEffect(() => {
    if (!autoRefresh || !isConnected || !taskId || !isActive) {
      return;
    }
    const intervalMs = Math.max(1500, payload?.pollInterval ?? 2500);
    const timer = window.setInterval(() => {
      void refreshStatus();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [autoRefresh, isConnected, taskId, isActive, payload?.pollInterval, refreshStatus]);

  const summary = payload?.summary ?? null;
  const statusAnnouncement = payload
    ? `${payload.companyName} task ${taskId}: ${displayStatus} (${payload.currentStep})`
    : "Waiting for sales report task";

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
          <h1 className="sr-title">Sales Report Task</h1>
          <p className="sr-subtitle">
            {payload
              ? `${payload.companyName} · ${payload.periodStart} to ${payload.periodEnd}`
              : "Waiting for sales report task data…"}
          </p>
        </div>
        {payload ? (
          <span className={getBadgeClass(displayStatus)}>{displayStatus}</span>
        ) : null}
      </header>

      <div className="sr-sr-only" role="status" aria-live="polite">
        {statusAnnouncement}
      </div>

      {connectionError ? (
        <div className="sr-alert sr-alert-error" role="alert">
          Host connection error: {connectionError.message}
        </div>
      ) : null}

      {toolError ? (
        <div className="sr-alert sr-alert-error" role="alert">
          {toolError}
        </div>
      ) : null}

      {payload ? (
        <section className="sr-card">
          <div className="sr-header">
            <div>
              <div className="sr-mono">{taskId}</div>
              <div className="sr-subtitle">Step: {payload.currentStep}</div>
            </div>
            <div className="sr-actions">
              <button
                type="button"
                className="sr-btn"
                disabled={!isConnected || isLoading || !taskId}
                onClick={() => void refreshStatus()}
              >
                {isLoading ? "Refreshing…" : "Refresh Status"}
              </button>
              {isActive ? (
                <button
                  type="button"
                  className={autoRefresh ? "sr-btn sr-btn-active" : "sr-btn"}
                  aria-pressed={autoRefresh}
                  onClick={() => setAutoRefresh((prev) => !prev)}
                >
                  {autoRefresh ? "Auto-poll On" : "Auto-poll Paused"}
                </button>
              ) : null}
            </div>
          </div>

          <div style={{ marginTop: "12px" }}>
            <label
              htmlFor="task-progress-bar"
              style={{
                display: "flex",
                justifyContent: "space-between",
                fontSize: "12px",
                marginBottom: "6px",
              }}
            >
              <span>
                {payload.taskProgressMessage ??
                  payload.note ??
                  "Tracking durable workflow progress…"}
              </span>
              {progressValue !== undefined ? <span>{progressValue}%</span> : null}
            </label>
            <progress
              id="task-progress-bar"
              max={100}
              value={progressValue}
              style={{ width: "100%", height: "10px" }}
            />
          </div>

          {displayStatus === "input_required" ? (
            <div className="sr-alert sr-alert-info" style={{ marginTop: "12px" }}>
              <strong>Confirmation required:</strong>{" "}
              {payload.confirmationReason ??
                "This report covers more than 1 year of orders. Confirm in your client prompt to continue or cancel."}
            </div>
          ) : null}

          {payload.errorMessage ? (
            <div
              className="sr-alert sr-alert-error"
              role="alert"
              style={{ marginTop: "12px" }}
            >
              {payload.errorMessage}
            </div>
          ) : null}
        </section>
      ) : null}

      {summary ? (
        <section className="sr-card">
          <h2 className="sr-title" style={{ fontSize: "14px", marginBottom: "8px" }}>
            Report Summary ({summary.currency})
          </h2>
          <div className="sr-actions" style={{ marginBottom: "12px" }}>
            <span className="sr-pill">
              Orders: <strong>{summary.totalOrders}</strong>
            </span>
            <span className="sr-pill">
              Units: <strong>{summary.totalUnits}</strong>
            </span>
            <span className="sr-pill">
              Revenue: <strong>{formatMoney(summary.totalRevenue, summary.currency)}</strong>
            </span>
            <span className="sr-pill">
              Avg Order:{" "}
              <strong>{formatMoney(summary.averageOrderValue, summary.currency)}</strong>
            </span>
          </div>

          {summary.byMonth.length > 0 ? (
            <div className="sr-table-wrap">
              <table className="sr-table">
                <caption>Monthly Sales Breakdown</caption>
                <thead>
                  <tr>
                    <th scope="col">Month</th>
                    <th scope="col" className="sr-num">
                      Orders
                    </th>
                    <th scope="col" className="sr-num">
                      Units
                    </th>
                    <th scope="col" className="sr-num">
                      Revenue
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {summary.byMonth.map((bucket) => (
                    <tr key={bucket.month}>
                      <td className="sr-mono">{bucket.month}</td>
                      <td className="sr-num">{bucket.orderCount}</td>
                      <td className="sr-num">{bucket.unitsSold}</td>
                      <td className="sr-num">
                        {formatMoney(bucket.revenue, summary.currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="sr-subtitle">
              No non-cancelled orders fell inside {summary.periodStart} to{" "}
              {summary.periodEnd}.
            </p>
          )}
        </section>
      ) : null}

      <footer className="sr-footer">
        <span>MCP Tasks + Cloudflare Workflows</span>
        <span>{isConnected ? "Connected" : "Connecting…"}</span>
      </footer>
    </main>
  );
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <TaskStatusWidget />
    </StrictMode>,
  );
}
