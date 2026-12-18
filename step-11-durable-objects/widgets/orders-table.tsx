import { StrictMode, useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import "./shared/widget.css";
import { formatMoney, useStockroomApp } from "./shared/useStockroomApp.ts";

interface OrderRow {
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  customerCity: string;
  lineCount: number;
  orderTotal: number;
}

interface ListOrdersPayload {
  companyId: string;
  companyName: string;
  count: number;
  hasMore: boolean;
  nextCursor: string | null;
  orders: OrderRow[];
  note?: string;
}

const STATUS_OPTIONS = ["", "processing", "shipped", "completed", "cancelled"] as const;

function getStatusBadgeClass(status: string): string {
  switch (status) {
    case "completed":
      return "sr-badge sr-badge-completed";
    case "shipped":
      return "sr-badge sr-badge-shipped";
    case "processing":
      return "sr-badge sr-badge-processing";
    case "cancelled":
      return "sr-badge sr-badge-cancelled";
    default:
      return "sr-badge";
  }
}

interface OrdersFilterState {
  status: string;
  startDate: string;
  endDate: string;
}

const EMPTY_FILTERS: OrdersFilterState = {
  status: "",
  startDate: "",
  endDate: "",
};

function OrdersTableWidget() {
  const {
    isConnected,
    connectionError,
    hostContext,
    toolInput,
    payload,
    toolError,
    isLoading,
    callTool,
    setPayload,
  } = useStockroomApp<ListOrdersPayload>("StockroomOrdersTable");

  const [statusFilter, setStatusFilter] = useState<string>("");
  const [startDate, setStartDate] = useState<string>("");
  const [endDate, setEndDate] = useState<string>("");
  const [appliedFilters, setAppliedFilters] = useState<OrdersFilterState>(EMPTY_FILTERS);
  const [pageNumber, setPageNumber] = useState<number>(1);
  const [validationError, setValidationError] = useState<string | null>(null);

  const insets = hostContext?.safeAreaInsets;

  useEffect(() => {
    if (!toolInput) return;
    const nextStatus =
      typeof toolInput.status === "string" ? toolInput.status.trim().toLowerCase() : "";
    const nextStart =
      typeof toolInput.startDate === "string"
        ? toolInput.startDate.trim()
        : typeof toolInput.fromDate === "string"
          ? toolInput.fromDate.trim()
          : "";
    const nextEnd =
      typeof toolInput.endDate === "string"
        ? toolInput.endDate.trim()
        : typeof toolInput.toDate === "string"
          ? toolInput.toDate.trim()
          : "";
    const synced: OrdersFilterState = {
      status: nextStatus,
      startDate: nextStart,
      endDate: nextEnd,
    };
    setStatusFilter(synced.status);
    setStartDate(synced.startDate);
    setEndDate(synced.endDate);
    setAppliedFilters(synced);
    setPageNumber(1);
  }, [toolInput]);

  async function fetchOrders(options: {
    filters: OrdersFilterState;
    cursor?: string | null;
    nextPage: number;
  }) {
    if (
      options.filters.startDate &&
      options.filters.endDate &&
      options.filters.startDate > options.filters.endDate
    ) {
      setValidationError("Start date must be on or before end date.");
      return;
    }
    setValidationError(null);

    const args: Record<string, unknown> = { limit: 10 };
    if (options.filters.status) args.status = options.filters.status;
    if (options.filters.startDate) args.startDate = options.filters.startDate;
    if (options.filters.endDate) args.endDate = options.filters.endDate;
    if (options.cursor) args.cursor = options.cursor;

    const { data } = await callTool<ListOrdersPayload>("list_orders", args);
    if (data) {
      setAppliedFilters(options.filters);
      setPayload(data);
      setPageNumber(options.nextPage);
    }
  }

  function handleApplyFilters(e: FormEvent) {
    e.preventDefault();
    void fetchOrders({
      filters: { status: statusFilter, startDate, endDate },
      cursor: null,
      nextPage: 1,
    });
  }

  function handleResetFilters() {
    setStatusFilter("");
    setStartDate("");
    setEndDate("");
    setValidationError(null);
    void fetchOrders({
      filters: EMPTY_FILTERS,
      cursor: null,
      nextPage: 1,
    });
  }

  const orders = payload?.orders ?? [];
  const totalShownValue = orders.reduce((sum, order) => sum + order.orderTotal, 0);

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
          <h1 className="sr-title">Sales Orders</h1>
          <p className="sr-subtitle">
            {payload ? `${payload.companyName} — newest orders first` : "Waiting for order results…"}
          </p>
        </div>
        {payload ? (
          <span className="sr-pill">
            <span>{payload.count} shown</span>
            <span aria-hidden="true">·</span>
            <span>{formatMoney(totalShownValue)}</span>
          </span>
        ) : null}
      </header>

      {connectionError ? (
        <div className="sr-alert sr-alert-error" role="alert">
          Host connection failed: {connectionError.message}
        </div>
      ) : null}

      <form className="sr-card sr-toolbar" onSubmit={handleApplyFilters} aria-label="Order filters">
        <div className="sr-field">
          <label htmlFor="orders-status">Status</label>
          <select
            id="orders-status"
            className="sr-select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            disabled={!isConnected || isLoading}
          >
            {STATUS_OPTIONS.map((opt) => (
              <option key={opt || "all"} value={opt}>
                {opt ? opt.charAt(0).toUpperCase() + opt.slice(1) : "All statuses"}
              </option>
            ))}
          </select>
        </div>

        <div className="sr-field">
          <label htmlFor="orders-start-date">From date</label>
          <input
            id="orders-start-date"
            type="date"
            className="sr-input"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            disabled={!isConnected || isLoading}
          />
        </div>

        <div className="sr-field">
          <label htmlFor="orders-end-date">To date</label>
          <input
            id="orders-end-date"
            type="date"
            className="sr-input"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            disabled={!isConnected || isLoading}
          />
        </div>

        <div className="sr-actions">
          <button
            type="submit"
            className="sr-btn sr-btn-primary"
            disabled={!isConnected || isLoading}
          >
            {isLoading ? "Loading…" : "Apply"}
          </button>
          <button
            type="button"
            className="sr-btn"
            onClick={handleResetFilters}
            disabled={!isConnected || isLoading}
          >
            Reset
          </button>
        </div>
      </form>

      <div aria-live="polite">
        {validationError ? (
          <div className="sr-alert sr-alert-error" role="alert">
            {validationError}
          </div>
        ) : null}
        {toolError ? (
          <div className="sr-alert sr-alert-error" role="alert">
            {toolError}
          </div>
        ) : null}
      </div>

      {!payload && !toolError ? (
        <div className="sr-alert sr-alert-info">
          {isConnected ? "Loading company orders…" : "Connecting to host…"}
        </div>
      ) : orders.length === 0 ? (
        <div className="sr-alert sr-alert-info">
          {payload?.note ?? "No orders matched the current filters."}
        </div>
      ) : (
        <div className="sr-table-wrap">
          <table className="sr-table">
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">Status</th>
                <th scope="col" className="sr-num">
                  Lines
                </th>
                <th scope="col" className="sr-num">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.orderId}>
                  <td className="sr-mono">{order.orderId}</td>
                  <td>{order.orderDate}</td>
                  <td>
                    <div>{order.customerName}</div>
                    <div className="sr-subtitle">{order.customerCity}</div>
                  </td>
                  <td>
                    <span className={getStatusBadgeClass(order.status)}>{order.status}</span>
                  </td>
                  <td className="sr-num">{order.lineCount}</td>
                  <td className="sr-num">{formatMoney(order.orderTotal)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {payload ? (
        <footer className="sr-footer">
          <span>
            Page {pageNumber} · {payload.hasMore ? "More orders available" : "End of results"}
          </span>
          <div className="sr-actions">
            {pageNumber > 1 ? (
              <button
                type="button"
                className="sr-btn"
                onClick={() =>
                  void fetchOrders({
                    filters: appliedFilters,
                    cursor: null,
                    nextPage: 1,
                  })
                }
                disabled={!isConnected || isLoading}
              >
                First page
              </button>
            ) : null}
            <button
              type="button"
              className="sr-btn"
              onClick={() =>
                void fetchOrders({
                  filters: appliedFilters,
                  cursor: payload.nextCursor,
                  nextPage: pageNumber + 1,
                })
              }
              disabled={!isConnected || isLoading || !payload.hasMore || !payload.nextCursor}
            >
              Next page
            </button>
          </div>
        </footer>
      ) : null}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTableWidget />
  </StrictMode>,
);
