import { StrictMode, useEffect, useMemo, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import "./shared/widget.css";
import {
  formatMoney,
  useStockroomApp,
  type ToolResultLike,
} from "./shared/useStockroomApp.ts";

interface CustomerOption {
  customerId: string;
  name: string;
  email: string;
  city: string;
}

interface ProductOption {
  productId: string;
  sku: string;
  name: string;
  categoryName: string;
  catalogPrice: number;
}

interface OpenOrderFormPayload {
  kind?: "form";
  companyId: string;
  companyName: string;
  currency: string;
  canWriteOrders: boolean;
  customers: CustomerOption[];
  products: ProductOption[];
  preselectedCustomerId?: string;
  preselectedProductId?: string;
  note?: string;
}

interface CreatedOrderLine {
  lineNumber: number;
  productId: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

interface CreatedOrderPayload {
  kind?: "created";
  companyId: string;
  companyName: string;
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  lineCount: number;
  orderTotal: number;
  items: CreatedOrderLine[];
}

type OrderWidgetPayload =
  | ({ kind: "form" } & OpenOrderFormPayload)
  | ({ kind: "created" } & CreatedOrderPayload);

interface DraftLine {
  rowKey: number;
  productId: string;
  quantity: string;
}

function todayUtcIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function parseOrderWidgetPayload(raw: ToolResultLike): OrderWidgetPayload | null {
  const sc = raw.structuredContent as Record<string, unknown> | undefined;
  const candidate =
    sc && typeof sc === "object"
      ? sc
      : (() => {
          const txt = raw.content?.find((c) => c.type === "text")?.text?.trim();
          if (txt && txt.startsWith("{")) {
            try {
              return JSON.parse(txt) as Record<string, unknown>;
            } catch {
              return undefined;
            }
          }
          return undefined;
        })();

  if (!candidate) return null;

  if (Array.isArray(candidate.customers) && Array.isArray(candidate.products)) {
    return {
      kind: "form",
      ...(candidate as unknown as OpenOrderFormPayload),
    };
  }
  if (typeof candidate.orderId === "string" && Array.isArray(candidate.items)) {
    return {
      kind: "created",
      ...(candidate as unknown as CreatedOrderPayload),
    };
  }
  return null;
}

function OrderFormWidget() {
  const {
    isConnected,
    connectionError,
    hostContext,
    payload,
    toolError,
    isLoading,
    callTool,
    setPayload,
    setToolError,
  } = useStockroomApp<OrderWidgetPayload>("StockroomOrderForm", parseOrderWidgetPayload);

  const [customerId, setCustomerId] = useState<string>("");
  const [orderDate, setOrderDate] = useState<string>(todayUtcIso);
  const [status, setStatus] = useState<"processing" | "completed" | "shipped">("processing");
  const [lines, setLines] = useState<DraftLine[]>([
    { rowKey: 1, productId: "", quantity: "1" },
  ]);
  const [nextRowKey, setNextRowKey] = useState<number>(2);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [createdOrder, setCreatedOrder] = useState<CreatedOrderPayload | null>(null);
  const [formContext, setFormContext] = useState<OpenOrderFormPayload | null>(null);

  const insets = hostContext?.safeAreaInsets;

  useEffect(() => {
    if (!payload) return;
    if (payload.kind === "form") {
      setFormContext(payload);
      setCreatedOrder(null);
      setCustomerId(
        payload.preselectedCustomerId ?? payload.customers[0]?.customerId ?? "",
      );
      const initialProductId =
        payload.preselectedProductId ?? payload.products[0]?.productId ?? "";
      setLines([{ rowKey: 1, productId: initialProductId, quantity: "1" }]);
      setNextRowKey(2);
      setValidationError(null);
    } else if (payload.kind === "created") {
      setCreatedOrder(payload);
    }
  }, [payload]);

  const productMap = useMemo(() => {
    const map = new Map<string, ProductOption>();
    for (const product of formContext?.products ?? []) {
      map.set(product.productId, product);
    }
    return map;
  }, [formContext]);

  const estimatedTotal = useMemo(() => {
    let total = 0;
    for (const line of lines) {
      const product = productMap.get(line.productId);
      const qty = Number(line.quantity);
      if (product && Number.isInteger(qty) && qty > 0) {
        total += product.catalogPrice * qty;
      }
    }
    return total;
  }, [lines, productMap]);

  function handleAddLine() {
    const usedIds = new Set(lines.map((l) => l.productId));
    const unusedProduct =
      formContext?.products.find((p) => !usedIds.has(p.productId)) ??
      formContext?.products[0];
    setLines((prev) => [
      ...prev,
      {
        rowKey: nextRowKey,
        productId: unusedProduct?.productId ?? "",
        quantity: "1",
      },
    ]);
    setNextRowKey((k) => k + 1);
  }

  function handleRemoveLine(rowKey: number) {
    setLines((prev) => (prev.length > 1 ? prev.filter((l) => l.rowKey !== rowKey) : prev));
  }

  function handleLineChange(
    rowKey: number,
    patch: Partial<Pick<DraftLine, "productId" | "quantity">>,
  ) {
    setLines((prev) =>
      prev.map((line) => (line.rowKey === rowKey ? { ...line, ...patch } : line)),
    );
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setValidationError(null);
    setToolError(null);

    if (!customerId.trim()) {
      setValidationError("Please choose a customer.");
      return;
    }

    const seen = new Set<string>();
    const items: Array<{ productId: string; quantity: number }> = [];

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (!line.productId.trim()) {
        setValidationError(`Line ${i + 1}: please select a product.`);
        return;
      }
      if (seen.has(line.productId)) {
        setValidationError(
          "Each product can appear only once per order. Combine quantities onto one line.",
        );
        return;
      }
      seen.add(line.productId);

      const qty = Number(line.quantity);
      if (!Number.isInteger(qty) || qty < 1 || qty > 10_000) {
        setValidationError(`Line ${i + 1}: quantity must be a whole number from 1 to 10,000.`);
        return;
      }
      items.push({ productId: line.productId, quantity: qty });
    }

    const { data } = await callTool<CreatedOrderPayload>("create_order", {
      customerId,
      orderDate,
      status,
      items,
    });
    if (data) {
      setCreatedOrder(data);
    }
  }

  async function handleStartNewOrder() {
    if (formContext) {
      setCreatedOrder(null);
      setValidationError(null);
      setToolError(null);
      setOrderDate(todayUtcIso());
      setStatus("processing");
      setLines([
        {
          rowKey: nextRowKey,
          productId: formContext.products[0]?.productId ?? "",
          quantity: "1",
        },
      ]);
      setNextRowKey((k) => k + 1);
      return;
    }

    const { data } = await callTool<OpenOrderFormPayload>("open_order_form", {});
    if (data) {
      setPayload({ kind: "form", ...data });
    }
  }

  const currency = formContext?.currency ?? "USD";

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
          <h1 className="sr-title">New Sales Order</h1>
          <p className="sr-subtitle">
            {formContext?.companyName ??
              createdOrder?.companyName ??
              "Waiting for company catalog…"}
          </p>
        </div>
        <span className="sr-pill">{currency}</span>
      </header>

      {connectionError ? (
        <div className="sr-alert sr-alert-error" role="alert">
          Host connection failed: {connectionError.message}
        </div>
      ) : null}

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

      {createdOrder ? (
        <section className="sr-card" aria-label="Created order confirmation">
          <div className="sr-alert sr-alert-success" role="status">
            Created order <span className="sr-mono">{createdOrder.orderId}</span> for{" "}
            <strong>{createdOrder.customerName}</strong> ({createdOrder.orderDate},{" "}
            {createdOrder.status}) — Total{" "}
            <strong>{formatMoney(createdOrder.orderTotal, currency)}</strong>.
          </div>

          <div className="sr-table-wrap" style={{ marginTop: "10px" }}>
            <table className="sr-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Product</th>
                  <th scope="col" className="sr-num">
                    Qty
                  </th>
                  <th scope="col" className="sr-num">
                    Unit Price
                  </th>
                  <th scope="col" className="sr-num">
                    Line Total
                  </th>
                </tr>
              </thead>
              <tbody>
                {createdOrder.items.map((item) => (
                  <tr key={item.lineNumber}>
                    <td>{item.lineNumber}</td>
                    <td>{item.productName}</td>
                    <td className="sr-num">{item.quantity}</td>
                    <td className="sr-num">{formatMoney(item.unitPrice, currency)}</td>
                    <td className="sr-num">{formatMoney(item.lineTotal, currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="sr-actions" style={{ marginTop: "12px" }}>
            <button
              type="button"
              className="sr-btn sr-btn-primary"
              disabled={!isConnected || isLoading}
              onClick={() => void handleStartNewOrder()}
            >
              Create another order
            </button>
          </div>
        </section>
      ) : !formContext ? (
        <div className="sr-alert sr-alert-info">
          {isConnected ? "Loading company customers and products…" : "Connecting to host…"}
        </div>
      ) : formContext.customers.length === 0 || formContext.products.length === 0 ? (
        <div className="sr-alert sr-alert-info">
          {formContext.note ??
            "This company has no seeded customers or products yet to place an order."}
        </div>
      ) : (
        <form className="sr-card" onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {!formContext.canWriteOrders ? (
            <div className="sr-alert sr-alert-info" role="note">
              Your connection lacks write permission or an active member/admin role; submitting
              will be rejected by the server.
            </div>
          ) : null}

          <div className="sr-toolbar">
            <div className="sr-field" style={{ flex: "2 1 200px" }}>
              <label htmlFor="order-customer">Customer</label>
              <select
                id="order-customer"
                className="sr-select"
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
                disabled={!isConnected || isLoading}
                required
              >
                {formContext.customers.map((c) => (
                  <option key={c.customerId} value={c.customerId}>
                    {c.name} ({c.city})
                  </option>
                ))}
              </select>
            </div>

            <div className="sr-field">
              <label htmlFor="order-date">Order date</label>
              <input
                id="order-date"
                type="date"
                className="sr-input"
                value={orderDate}
                onChange={(e) => setOrderDate(e.target.value)}
                disabled={!isConnected || isLoading}
                required
              />
            </div>

            <div className="sr-field">
              <label htmlFor="order-status">Initial status</label>
              <select
                id="order-status"
                className="sr-select"
                value={status}
                onChange={(e) =>
                  setStatus(e.target.value as "processing" | "completed" | "shipped")
                }
                disabled={!isConnected || isLoading}
              >
                <option value="processing">Processing</option>
                <option value="completed">Completed</option>
                <option value="shipped">Shipped</option>
              </select>
            </div>
          </div>

          <fieldset
            style={{
              border: "1px solid var(--sr-border)",
              borderRadius: "8px",
              padding: "10px",
              margin: 0,
              display: "flex",
              flexDirection: "column",
              gap: "10px",
            }}
          >
            <legend style={{ fontSize: "12px", fontWeight: 600, color: "var(--sr-muted)", padding: "0 4px" }}>
              Order line items
            </legend>

            {lines.map((line, index) => {
              const selectedProduct = productMap.get(line.productId);
              const qtyNum = Number(line.quantity);
              const lineTotal =
                selectedProduct && Number.isFinite(qtyNum) && qtyNum > 0
                  ? selectedProduct.catalogPrice * qtyNum
                  : 0;

              return (
                <div key={line.rowKey} className="sr-toolbar" style={{ alignItems: "flex-end" }}>
                  <div className="sr-field" style={{ flex: "3 1 220px" }}>
                    <label htmlFor={`line-product-${line.rowKey}`}>
                      Product #{index + 1}
                    </label>
                    <select
                      id={`line-product-${line.rowKey}`}
                      className="sr-select"
                      value={line.productId}
                      onChange={(e) =>
                        handleLineChange(line.rowKey, { productId: e.target.value })
                      }
                      disabled={!isConnected || isLoading}
                      required
                    >
                      {formContext.products.map((p) => (
                        <option key={p.productId} value={p.productId}>
                          {p.name} — {formatMoney(p.catalogPrice, currency)} ({p.sku})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="sr-field" style={{ width: "96px", minWidth: "96px" }}>
                    <label htmlFor={`line-qty-${line.rowKey}`}>Quantity</label>
                    <input
                      id={`line-qty-${line.rowKey}`}
                      type="number"
                      min={1}
                      max={10000}
                      step={1}
                      className="sr-input"
                      value={line.quantity}
                      onChange={(e) =>
                        handleLineChange(line.rowKey, { quantity: e.target.value })
                      }
                      disabled={!isConnected || isLoading}
                      required
                    />
                  </div>

                  <div className="sr-field" style={{ minWidth: "90px" }}>
                    <span className="sr-subtitle">Line subtotal</span>
                    <span style={{ fontWeight: 600, minHeight: "32px", display: "inline-flex", alignItems: "center" }}>
                      {formatMoney(lineTotal, currency)}
                    </span>
                  </div>

                  {lines.length > 1 ? (
                    <button
                      type="button"
                      className="sr-btn"
                      onClick={() => handleRemoveLine(line.rowKey)}
                      disabled={!isConnected || isLoading}
                      aria-label={`Remove line ${index + 1}`}
                    >
                      Remove
                    </button>
                  ) : null}
                </div>
              );
            })}

            <div>
              <button
                type="button"
                className="sr-btn"
                onClick={handleAddLine}
                disabled={!isConnected || isLoading || lines.length >= 50}
              >
                + Add line item
              </button>
            </div>
          </fieldset>

          <footer className="sr-footer">
            <div>
              Estimated total: <strong>{formatMoney(estimatedTotal, currency)}</strong>
            </div>
            <button
              type="submit"
              className="sr-btn sr-btn-primary"
              disabled={!isConnected || isLoading}
            >
              {isLoading ? "Submitting order…" : "Submit order"}
            </button>
          </footer>
        </form>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderFormWidget />
  </StrictMode>,
);
