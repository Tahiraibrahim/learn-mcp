import { createTenantRouter, type SqlExecutor, type TenantRouter } from "./db.js";
import { publishOutboxEventsToQueue } from "./events.js";
import { newSpanId, newTraceId, runWithTraceContext, withSpan } from "./observability.js";
import {
  BULK_IMPORT_STATUSES,
  COUNT_BULK_IMPORT_ERRORS_SQL,
  COUNT_BULK_IMPORT_PROCESSED_SQL,
  CREATE_ORDER_BY_IDEMPOTENCY_KEY_SQL,
  GET_BULK_IMPORT_SQL,
  INSERT_BULK_IMPORT_ERROR_SQL,
  INSERT_BULK_IMPORT_SQL,
  LIST_BULK_IMPORT_ERRORS_SQL,
  REFUSE_BULK_IMPORT_SQL,
  UPDATE_BULK_IMPORT_PROGRESS_SQL,
  CREATE_ORDER_STATUSES,
  SalesValidationError,
  assertValidIsoDate,
  createOrderWithEvents,
  type BulkImportErrorRecord,
  type BulkImportStatus,
  type CreateOrderStatus,
  type EventOutboxRecord,
} from "./sales.js";
import {
  assertValidTenantEnvelope,
  canCreateCompanyOrders,
  createTenantEnvelope,
  getLiveMembership,
  getTenantRouting,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant.js";

export const ORDER_IMPORTS_QUEUE_NAME = "learn-mcp-step-17-order-imports";
export const ORDER_IMPORTS_DLQ_NAME = "learn-mcp-step-17-order-imports-dlq";

export const IMPORT_BATCH_SIZE = 50;
export const MAX_IMPORT_CSV_BYTES = 256 * 1024;
export const MAX_IMPORT_ROWS = 500;
export const DEFAULT_IMPORT_ERROR_LIMIT = 10;
export const MAX_IMPORT_ERROR_LIMIT = 25;
const MAX_RAW_PREVIEW_CHARS = 160;
const MAX_ERROR_REASON_CHARS = 300;

export interface ParsedCsvImportRow {
  rowNumber: number;
  rawLine: string;
  customerId: string;
  productId: string;
  quantity: string;
  orderDate?: string;
  status?: string;
}

export interface OrderImportBatchMessage {
  kind: "order_import_batch";
  importId: string;
  batchIndex: number;
  totalBatches: number;
  envelope: TenantEnvelope;
  rows: ParsedCsvImportRow[];
}

export interface StartBulkImportResult {
  companyId: string;
  companyName: string;
  importId: string;
  status: BulkImportStatus;
  totalRows: number;
  batchCount: number;
  batchSize: number;
  queueName: string;
  note: string;
}

export interface BulkImportStatusResult {
  companyId: string;
  companyName: string;
  importId: string;
  status: BulkImportStatus;
  totalRows: number;
  processedRows: number;
  failedRows: number;
  pendingRows: number;
  isFinished: boolean;
  refusalReason: string | null;
  errors: BulkImportErrorRecord[];
  errorsTruncated: boolean;
  createdAt: string;
  updatedAt: string;
  note?: string;
}

export interface QueueBatchProcessSummary {
  acked: number;
  retried: number;
  refused: number;
  ordersCreated: number;
  ordersReused: number;
  rowsFailed: number;
}

type CanonicalColumn =
  | "customer_id"
  | "product_id"
  | "quantity"
  | "order_date"
  | "status";

const HEADER_ALIASES: Record<string, CanonicalColumn> = {
  customer_id: "customer_id",
  customerid: "customer_id",
  product_id: "product_id",
  productid: "product_id",
  quantity: "quantity",
  qty: "quantity",
  order_date: "order_date",
  orderdate: "order_date",
  status: "status",
};

const REQUIRED_COLUMNS: readonly CanonicalColumn[] = [
  "customer_id",
  "product_id",
  "quantity",
];

const FORBIDDEN_TENANT_COLUMNS = new Set([
  "org_id",
  "orgid",
  "company_id",
  "companyid",
  "company",
  "tenant_id",
  "tenantid",
  "user_id",
  "userid",
]);

function sanitizeSingleLineText(value: string, maxChars: number): string {
  const cleaned = value.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxChars - 3)}...`;
}

/**
 * Parses CSV text following RFC 4180 quoting rules and returns logical lines
 * as arrays of string fields alongside a compact single-line preview.
 */
function parseCsvRecords(csvText: string): Array<{ fields: string[]; preview: string }> {
  const input = csvText.replace(/^\uFEFF/, "");
  const records: Array<{ fields: string[]; preview: string }> = [];

  let currentFields: string[] = [];
  let currentField = "";
  let currentRaw = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (inQuotes) {
      currentRaw += ch;
      if (ch === '"') {
        if (input[i + 1] === '"') {
          currentField += '"';
          currentRaw += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (currentField.length > 0) {
        throw new SalesValidationError(
          `Unexpected quote character in CSV near "${sanitizeSingleLineText(currentRaw, 40)}". Wrap the entire field in double quotes if it contains quotes.`,
        );
      }
      inQuotes = true;
      currentRaw += ch;
      continue;
    }

    if (ch === ",") {
      currentFields.push(currentField.trim());
      currentField = "";
      currentRaw += ch;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") {
        i += 1;
      }
      currentFields.push(currentField.trim());
      const isBlankLine =
        currentFields.length === 1 && currentFields[0] === "";
      if (!isBlankLine) {
        records.push({
          fields: currentFields,
          preview: sanitizeSingleLineText(currentRaw, MAX_RAW_PREVIEW_CHARS),
        });
      }
      currentFields = [];
      currentField = "";
      currentRaw = "";
      continue;
    }

    currentField += ch;
    currentRaw += ch;
  }

  if (inQuotes) {
    throw new SalesValidationError(
      "Malformed CSV: unclosed double-quoted field.",
    );
  }

  if (currentField.length > 0 || currentFields.length > 0) {
    currentFields.push(currentField.trim());
    const isBlankLine =
      currentFields.length === 1 && currentFields[0] === "";
    if (!isBlankLine) {
      records.push({
        fields: currentFields,
        preview: sanitizeSingleLineText(currentRaw, MAX_RAW_PREVIEW_CHARS),
      });
    }
  }

  return records;
}

/**
 * Validates CSV size, header columns, and row count limit without rejecting
 * individual row-level business errors (which are handled and reported per-row
 * by the background queue consumer).
 */
export function parseOrderImportCsv(csvText: string): ParsedCsvImportRow[] {
  const trimmed = csvText.trim();
  if (!trimmed) {
    throw new SalesValidationError(
      "CSV input is empty. Provide a header row (customer_id,product_id,quantity,order_date,status) and at least one order row.",
    );
  }

  const byteLength = new TextEncoder().encode(csvText).byteLength;
  if (byteLength > MAX_IMPORT_CSV_BYTES) {
    throw new SalesValidationError(
      `CSV payload (${byteLength} bytes) exceeds the ${MAX_IMPORT_CSV_BYTES}-byte limit for inline tool imports. Split the file into smaller CSVs under 256 KB.`,
    );
  }

  const records = parseCsvRecords(csvText);
  if (records.length < 2) {
    throw new SalesValidationError(
      "CSV must include a header row and at least one data row.",
    );
  }

  const headerFields = records[0]!.fields;
  const columnIndex = new Map<CanonicalColumn, number>();

  for (let col = 0; col < headerFields.length; col += 1) {
    const rawHeader = headerFields[col]!.trim();
    const normalized = rawHeader.toLowerCase().replace(/\s+/g, "_");
    if (!normalized) {
      throw new SalesValidationError(
        `CSV header column ${col + 1} is empty.`,
      );
    }
    if (FORBIDDEN_TENANT_COLUMNS.has(normalized)) {
      throw new SalesValidationError(
        `CSV header cannot include "${rawHeader}". Imports are always scoped strictly to your signed-in company from your OAuth token.`,
      );
    }
    const canonical = HEADER_ALIASES[normalized];
    if (!canonical) {
      throw new SalesValidationError(
        `Unsupported CSV header column "${rawHeader}". Expected columns: customer_id, product_id, quantity, and optional order_date, status.`,
      );
    }
    if (columnIndex.has(canonical)) {
      throw new SalesValidationError(
        `Duplicate CSV header column for "${canonical}".`,
      );
    }
    columnIndex.set(canonical, col);
  }

  const missingColumns = REQUIRED_COLUMNS.filter(
    (col) => !columnIndex.has(col),
  );
  if (missingColumns.length > 0) {
    throw new SalesValidationError(
      `CSV header is missing required column(s): ${missingColumns.join(", ")}. Required header: customer_id,product_id,quantity (optional: order_date,status).`,
    );
  }

  const dataRecords = records.slice(1);
  if (dataRecords.length > MAX_IMPORT_ROWS) {
    throw new SalesValidationError(
      `CSV contains ${dataRecords.length} data rows, exceeding the maximum of ${MAX_IMPORT_ROWS} rows per import.`,
    );
  }

  const readField = (
    fields: string[],
    col: CanonicalColumn,
  ): string | undefined => {
    const idx = columnIndex.get(col);
    if (idx === undefined || idx >= fields.length) {
      return undefined;
    }
    return fields[idx]?.trim();
  };

  return dataRecords.map((record, index) => {
    const rowNumber = index + 1;
    const customerId = readField(record.fields, "customer_id") ?? "";
    const productId = readField(record.fields, "product_id") ?? "";
    const quantity = readField(record.fields, "quantity") ?? "";
    const orderDate = readField(record.fields, "order_date");
    const status = readField(record.fields, "status");

    return {
      rowNumber,
      rawLine: record.preview,
      customerId,
      productId,
      quantity,
      ...(orderDate !== undefined && orderDate !== "" ? { orderDate } : {}),
      ...(status !== undefined && status !== "" ? { status } : {}),
    };
  });
}

export function chunkImportRows(
  rows: readonly ParsedCsvImportRow[],
  batchSize = IMPORT_BATCH_SIZE,
): ParsedCsvImportRow[][] {
  if (batchSize < 1) {
    throw new Error("batchSize must be at least 1.");
  }
  const chunks: ParsedCsvImportRow[][] = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    chunks.push(rows.slice(i, i + batchSize));
  }
  return chunks;
}

/**
 * Validates and queues a bulk CSV order import in Neon + Cloudflare Queues,
 * returning the `importId` immediately.
 */
export async function startBulkOrderImport(
  salesDb: TenantRouter,
  queue: Queue<OrderImportBatchMessage>,
  caller: TenantContext,
  csvText: string,
): Promise<StartBulkImportResult> {
  const rows = parseOrderImportCsv(csvText);
  const batches = chunkImportRows(rows, IMPORT_BATCH_SIZE);
  const importId = `imp_${crypto.randomUUID().replace(/-/g, "")}`;

  await salesDb.forTenant(caller, (tx) =>
    tx.query(INSERT_BULK_IMPORT_SQL, [
      caller.orgId,
      importId,
      caller.userId,
      rows.length,
    ]),
  );

  const messages: MessageSendRequest<OrderImportBatchMessage>[] = batches.map(
    (batchRows, batchIndex) => ({
      body: {
        kind: "order_import_batch",
        importId,
        batchIndex,
        totalBatches: batches.length,
        envelope: createTenantEnvelope(caller),
        rows: batchRows,
      },
    }),
  );

  try {
    await withSpan(
      "queue.send",
      {
        queue: ORDER_IMPORTS_QUEUE_NAME,
        orgId: caller.orgId,
        importId,
        batchCount: messages.length,
        totalRows: rows.length,
      },
      () => queue.sendBatch(messages),
    );
  } catch (error) {
    const reason = sanitizeSingleLineText(
      `Failed to enqueue import batches: ${error instanceof Error ? error.message : String(error)}`,
      MAX_ERROR_REASON_CHARS,
    );
    await salesDb
      .forTenant(caller, (tx) =>
        tx.query(REFUSE_BULK_IMPORT_SQL, [caller.orgId, importId, reason]),
      )
      .catch(() => {});
    throw new Error("Unable to queue bulk order import batches right now.");
  }

  return {
    companyId: caller.orgId,
    companyName: caller.orgName,
    importId,
    status: "queued",
    totalRows: rows.length,
    batchCount: batches.length,
    batchSize: IMPORT_BATCH_SIZE,
    queueName: ORDER_IMPORTS_QUEUE_NAME,
    note: `Queued ${rows.length} row(s) across ${batches.length} batch(es). Call get_import_status with importId="${importId}" to track progress and inspect any failed rows.`,
  };
}

function normalizeImportRowTimestamp(value: string | Date): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

/**
 * Fetches status, row counts, and capped failed-row details for a single
 * bulk import scoped strictly to `orgId`.
 */
export async function getBulkImportStatus(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  importId: string,
  errorLimit = DEFAULT_IMPORT_ERROR_LIMIT,
): Promise<BulkImportStatusResult> {
  const cleanImportId = importId.trim();
  if (!cleanImportId) {
    throw new SalesValidationError("importId is required.");
  }

  const clampedLimit = Math.max(
    1,
    Math.min(Math.trunc(errorLimit), MAX_IMPORT_ERROR_LIMIT),
  );

  const importRows = await db.query<{
    import_id: string;
    initiated_by_user_id: string;
    status: string;
    total_rows: number;
    processed_rows: number;
    failed_rows: number;
    refusal_reason: string | null;
    created_at: string | Date;
    updated_at: string | Date;
  }>(GET_BULK_IMPORT_SQL, [orgId, cleanImportId]);

  const row = importRows[0];
  if (!row) {
    throw new SalesValidationError(
      `Bulk import "${cleanImportId}" was not found for your company.`,
    );
  }

  const errorRows = await db.query<{
    row_number: number;
    reason: string;
    raw_preview: string;
  }>(LIST_BULK_IMPORT_ERRORS_SQL, [orgId, cleanImportId, clampedLimit + 1]);

  const errorsTruncated = errorRows.length > clampedLimit;
  const visibleErrors: BulkImportErrorRecord[] = (
    errorsTruncated ? errorRows.slice(0, clampedLimit) : errorRows
  ).map((err) => ({
    rowNumber: Number(err.row_number),
    reason: String(err.reason),
    rawPreview: String(err.raw_preview ?? ""),
  }));

  const status = (BULK_IMPORT_STATUSES as readonly string[]).includes(
    String(row.status),
  )
    ? (String(row.status) as BulkImportStatus)
    : "processing";
  const totalRows = Number(row.total_rows);
  const processedRows = Number(row.processed_rows);
  const failedRows = Number(row.failed_rows);
  const pendingRows =
    status === "refused" || status === "completed"
      ? 0
      : Math.max(0, totalRows - processedRows - failedRows);
  const isFinished = status === "completed" || status === "refused";

  let note: string | undefined;
  if (status === "refused") {
    note =
      row.refusal_reason ??
      "Import was refused because runtime authorization checks failed.";
  } else if (errorsTruncated) {
    note = `Showing first ${visibleErrors.length} of ${failedRows} failed row(s).`;
  }

  return {
    companyId: orgId,
    companyName: orgName,
    importId: String(row.import_id),
    status,
    totalRows,
    processedRows,
    failedRows,
    pendingRows,
    isFinished,
    refusalReason: row.refusal_reason ? String(row.refusal_reason) : null,
    errors: visibleErrors,
    errorsTruncated,
    createdAt: normalizeImportRowTimestamp(row.created_at),
    updatedAt: normalizeImportRowTimestamp(row.updated_at),
    ...(note ? { note } : {}),
  };
}

function parseValidatedOrderRow(row: ParsedCsvImportRow): {
  customerId: string;
  productId: string;
  quantity: number;
  orderDate?: string;
  status: CreateOrderStatus;
} {
  const customerId = row.customerId.trim();
  if (!customerId) {
    throw new SalesValidationError("customer_id is required.");
  }
  if (customerId.length > 128) {
    throw new SalesValidationError("customer_id cannot exceed 128 characters.");
  }

  const productId = row.productId.trim();
  if (!productId) {
    throw new SalesValidationError("product_id is required.");
  }
  if (productId.length > 128) {
    throw new SalesValidationError("product_id cannot exceed 128 characters.");
  }

  const rawQty = row.quantity.trim();
  if (!/^\d+$/.test(rawQty)) {
    throw new SalesValidationError(
      `Invalid quantity "${sanitizeSingleLineText(rawQty, 40)}": must be a positive whole number.`,
    );
  }
  const quantity = Number(rawQty);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10_000) {
    throw new SalesValidationError(
      `Quantity ${quantity} must be between 1 and 10000.`,
    );
  }

  let orderDate: string | undefined;
  if (row.orderDate !== undefined && row.orderDate.trim() !== "") {
    orderDate = assertValidIsoDate(row.orderDate, "order_date");
  }

  let status: CreateOrderStatus = "processing";
  if (row.status !== undefined && row.status.trim() !== "") {
    const normalizedStatus = row.status.trim().toLowerCase();
    if (
      !(CREATE_ORDER_STATUSES as readonly string[]).includes(normalizedStatus)
    ) {
      throw new SalesValidationError(
        `Invalid status "${sanitizeSingleLineText(row.status, 40)}". Allowed: ${CREATE_ORDER_STATUSES.join(", ")}.`,
      );
    }
    status = normalizedStatus as CreateOrderStatus;
  }

  return {
    customerId,
    productId,
    quantity,
    ...(orderDate ? { orderDate } : {}),
    status,
  };
}

function validateImportBatchPayload(
  rawBody: unknown,
): OrderImportBatchMessage {
  if (typeof rawBody !== "object" || rawBody === null) {
    throw new SalesValidationError("Queue message body must be an object.");
  }
  const body = rawBody as Partial<OrderImportBatchMessage>;
  if (body.kind !== "order_import_batch") {
    throw new SalesValidationError("Unsupported queue message kind.");
  }
  if (typeof body.importId !== "string" || !body.importId.trim()) {
    throw new SalesValidationError("Queue message is missing importId.");
  }
  if (!body.envelope || typeof body.envelope !== "object") {
    throw new SalesValidationError("Queue message is missing tenant envelope.");
  }
  const envelope = assertValidTenantEnvelope(body.envelope);
  if (!Array.isArray(body.rows) || body.rows.length === 0) {
    throw new SalesValidationError("Queue message has no rows.");
  }

  const rows: ParsedCsvImportRow[] = body.rows.map((entry) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !Number.isInteger(entry.rowNumber) ||
      entry.rowNumber < 1
    ) {
      throw new SalesValidationError("Queue message contains an invalid row entry.");
    }
    return {
      rowNumber: entry.rowNumber,
      rawLine: typeof entry.rawLine === "string" ? entry.rawLine : "",
      customerId: typeof entry.customerId === "string" ? entry.customerId : "",
      productId: typeof entry.productId === "string" ? entry.productId : "",
      quantity: typeof entry.quantity === "string" ? entry.quantity : "",
      ...(typeof entry.orderDate === "string" ? { orderDate: entry.orderDate } : {}),
      ...(typeof entry.status === "string" ? { status: entry.status } : {}),
    };
  });

  return {
    kind: "order_import_batch",
    importId: body.importId.trim(),
    batchIndex: typeof body.batchIndex === "number" ? body.batchIndex : 0,
    totalBatches: typeof body.totalBatches === "number" ? body.totalBatches : 1,
    envelope,
    rows,
  };
}

function isPermanentPgError(error: unknown): boolean {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    const code = (error as { code: string }).code;
    // Class 22 (Data Exception), Class 23 (Integrity Constraint Violation),
    // or 42501 (Insufficient Privilege / RLS violation).
    return (
      code.startsWith("22") || code.startsWith("23") || code === "42501"
    );
  }
  return false;
}

async function syncImportProgress(
  tx: SqlExecutor,
  orgId: string,
  importId: string,
  totalRows: number,
): Promise<void> {
  const processedRes = await tx.query<{ processed_count: number }>(
    COUNT_BULK_IMPORT_PROCESSED_SQL,
    [orgId, `import:${importId}:row:`],
  );
  const failedRes = await tx.query<{ failed_count: number }>(
    COUNT_BULK_IMPORT_ERRORS_SQL,
    [orgId, importId],
  );
  const processedCount = Number(processedRes[0]?.processed_count ?? 0);
  const failedCount = Number(failedRes[0]?.failed_count ?? 0);
  const nextStatus: BulkImportStatus =
    processedCount + failedCount >= totalRows ? "completed" : "processing";

  await tx.query(UPDATE_BULK_IMPORT_PROGRESS_SQL, [
    orgId,
    importId,
    processedCount,
    failedCount,
    nextStatus,
  ]);
}

async function recordRowError(
  tx: SqlExecutor,
  orgId: string,
  importId: string,
  row: ParsedCsvImportRow,
  reason: string,
): Promise<void> {
  await tx.query(INSERT_BULK_IMPORT_ERROR_SQL, [
    orgId,
    importId,
    row.rowNumber,
    sanitizeSingleLineText(reason, MAX_ERROR_REASON_CHARS),
    sanitizeSingleLineText(row.rawLine, MAX_RAW_PREVIEW_CHARS),
  ]);
}

/**
 * Processes a batch of messages from `learn-mcp-step-17-order-imports`.
 *
 * Security & resilience guarantees:
 * - Re-checks live D1 membership and role from `envelope.{orgId,userId}` before
 *   any write (authority at run time); removed or demoted users refuse the import.
 * - Verifies the import record exists for `envelope.orgId` inside `forTenant()`.
 * - Writes each valid row with `idempotencyKey = "import:<importId>:row:<rowNumber>"`
 *   so at-least-once duplicate deliveries never create duplicate orders.
 * - Calls `ack()` on success and permanent validation/auth errors, and `retry()`
 *   only on transient errors so healthy messages are not reprocessed unnecessarily.
 */
export async function handleOrderImportBatch(
  batch: MessageBatch<unknown>,
  workerEnv: Env,
): Promise<QueueBatchProcessSummary> {
  return withSpan(
    "queue.consume",
    { queue: ORDER_IMPORTS_QUEUE_NAME, messageCount: batch.messages.length },
    async () => {
      const salesDb = createTenantRouter(workerEnv);
      const summary: QueueBatchProcessSummary = {
        acked: 0,
        retried: 0,
        refused: 0,
        ordersCreated: 0,
        ordersReused: 0,
        rowsFailed: 0,
      };

      for (const msg of batch.messages) {
        let payload: OrderImportBatchMessage;
        try {
          payload = validateImportBatchPayload(msg.body);
        } catch {
          // Malformed/forged envelope cannot ever succeed on retry.
          msg.ack();
          summary.acked += 1;
          continue;
        }

        const { importId, envelope, rows } = payload;
        await runWithTraceContext(
          { traceId: envelope.traceId ?? newTraceId(), spanId: newSpanId() },
          async () => {
            await withSpan(
              "queue.consume.message",
              {
                queue: ORDER_IMPORTS_QUEUE_NAME,
                orgId: envelope.orgId,
                importId,
                batchIndex: payload.batchIndex,
                rowCount: rows.length,
              },
              async () => {
                // Keep exact existing per-message handling inside this trace span.
                await processSingleImportBatchMessage(
                  msg,
                  payload,
                  salesDb,
                  workerEnv,
                  summary,
                );
              },
            );
          },
        );
      }

      return summary;
    },
  );
}

async function processSingleImportBatchMessage(
  msg: Message<unknown>,
  payload: OrderImportBatchMessage,
  salesDb: TenantRouter,
  workerEnv: Env,
  summary: QueueBatchProcessSummary,
): Promise<void> {
  const { importId, envelope, rows } = payload;

  try {
      const [routing, liveMembership] = await Promise.all([
        getTenantRouting(workerEnv.AUTH_DB, envelope.orgId),
        getLiveMembership(workerEnv.AUTH_DB, envelope.orgId, envelope.userId),
      ]);

      const tenantTarget = {
        orgId: envelope.orgId,
        tier: routing.tier,
        databaseBinding: routing.databaseBinding,
      };

      if (!liveMembership || !canCreateCompanyOrders(liveMembership.role)) {
        const reason = !liveMembership
          ? `User "${envelope.userId}" is no longer an active member of company "${envelope.orgId}".`
          : `User "${envelope.userId}" no longer holds an order-creation role (current role: "${liveMembership.role}").`;

        await salesDb.forTenant(tenantTarget, async (tx) => {
          const existing = await tx.query<{ import_id: string }>(
            GET_BULK_IMPORT_SQL,
            [envelope.orgId, importId],
          );
          if (existing.length > 0) {
            await tx.query(REFUSE_BULK_IMPORT_SQL, [
              envelope.orgId,
              importId,
              reason,
            ]);
          }
        });

        msg.ack();
        summary.acked += 1;
        summary.refused += 1;
        return;
      }

      const activeMembership = liveMembership;
      const outcome = await salesDb.forTenant(tenantTarget, async (tx) => {
        const importRows = await tx.query<{
          import_id: string;
          status: string;
          total_rows: number;
        }>(GET_BULK_IMPORT_SQL, [envelope.orgId, importId]);

        const importRow = importRows[0];
        if (!importRow) {
          return { missing: true as const, refused: false as const, created: 0, reused: 0, failed: 0 };
        }
        if (importRow.status === "refused") {
          return { missing: false as const, refused: true as const, created: 0, reused: 0, failed: 0 };
        }

        let created = 0;
        let reused = 0;
        let failed = 0;
        const outboxEvents: EventOutboxRecord[] = [];

        for (const row of rows) {
          try {
            const parsed = parseValidatedOrderRow(row);
            const { order: result, outboxEvents: rowEvents } =
              await createOrderWithEvents(
                tx,
                envelope.orgId,
                activeMembership.orgName,
                {
                  customerId: parsed.customerId,
                  orderDate: parsed.orderDate,
                  status: parsed.status,
                  items: [
                    { productId: parsed.productId, quantity: parsed.quantity },
                  ],
                  idempotencyKey: `import:${importId}:row:${row.rowNumber}`,
                },
                {
                  actorUserId: envelope.userId,
                  requestId: envelope.requestId,
                },
              );
            if (result.reused) {
              reused += 1;
            } else {
              created += 1;
              outboxEvents.push(...rowEvents);
            }
          } catch (error) {
            if (error instanceof SalesValidationError) {
              await recordRowError(
                tx,
                envelope.orgId,
                importId,
                row,
                error.message,
              );
              failed += 1;
              continue;
            }
            throw error;
          }
        }

        await syncImportProgress(
          tx,
          envelope.orgId,
          importId,
          Number(importRow.total_rows),
        );

        return {
          missing: false as const,
          refused: false as const,
          created,
          reused,
          failed,
          outboxEvents,
        };
      });

      if (
        "outboxEvents" in outcome &&
        outcome.outboxEvents &&
        outcome.outboxEvents.length > 0
      ) {
        await publishOutboxEventsToQueue(
          workerEnv,
          { orgId: envelope.orgId, userId: envelope.userId },
          outcome.outboxEvents,
        );
      }

      if (outcome.refused) {
        summary.refused += 1;
      }
      summary.ordersCreated += outcome.created;
      summary.ordersReused += outcome.reused;
      summary.rowsFailed += outcome.failed;
      msg.ack();
      summary.acked += 1;
    } catch (error) {
      if (isPermanentPgError(error)) {
        // Permanent database constraint/RLS rejection: record row errors cleanly and ack.
        try {
          const routing = await getTenantRouting(
            workerEnv.AUTH_DB,
            envelope.orgId,
          );
          const tenantTarget = {
            orgId: envelope.orgId,
            tier: routing.tier,
            databaseBinding: routing.databaseBinding,
          };
          const reason = sanitizeSingleLineText(
            error instanceof Error ? error.message : String(error),
            MAX_ERROR_REASON_CHARS,
          );
          await salesDb.forTenant(tenantTarget, async (tx) => {
            const importRows = await tx.query<{
              import_id: string;
              status: string;
              total_rows: number;
            }>(GET_BULK_IMPORT_SQL, [envelope.orgId, importId]);
            const importRow = importRows[0];
            if (!importRow || importRow.status === "refused") {
              return;
            }
            for (const row of rows) {
              await recordRowError(tx, envelope.orgId, importId, row, reason);
            }
            await syncImportProgress(
              tx,
              envelope.orgId,
              importId,
              Number(importRow.total_rows),
            );
          });
          summary.rowsFailed += rows.length;
        } catch {
          // Even if error recording fails, avoid infinite retry on permanent failure.
        }
        msg.ack();
        summary.acked += 1;
        return;
      }

      // Transient error (e.g., temporary Hyperdrive/Neon outage): retry the message.
      msg.retry();
      summary.retried += 1;
    }
}

/**
 * Dead-letter queue consumer for `learn-mcp-step-17-order-imports-dlq`.
 * Marks any exhausted batch's rows as failed with a clear reason in Neon so
 * imports finish rather than waiting indefinitely until DLQ expiry.
 */
export async function handleOrderImportDlqBatch(
  batch: MessageBatch<unknown>,
  workerEnv: Env,
): Promise<QueueBatchProcessSummary> {
  const salesDb = createTenantRouter(workerEnv);
  const summary: QueueBatchProcessSummary = {
    acked: 0,
    retried: 0,
    refused: 0,
    ordersCreated: 0,
    ordersReused: 0,
    rowsFailed: 0,
  };

  for (const msg of batch.messages) {
    let payload: OrderImportBatchMessage;
    try {
      payload = validateImportBatchPayload(msg.body);
    } catch {
      msg.ack();
      summary.acked += 1;
      continue;
    }

    const { importId, envelope, rows } = payload;

    try {
      const routing = await getTenantRouting(
        workerEnv.AUTH_DB,
        envelope.orgId,
      );
      const tenantTarget = {
        orgId: envelope.orgId,
        tier: routing.tier,
        databaseBinding: routing.databaseBinding,
      };

      await salesDb.forTenant(tenantTarget, async (tx) => {
        const importRows = await tx.query<{
          import_id: string;
          status: string;
          total_rows: number;
        }>(GET_BULK_IMPORT_SQL, [envelope.orgId, importId]);

        const importRow = importRows[0];
        if (!importRow) {
          return;
        }
        if (importRow.status === "refused") {
          summary.refused += 1;
          return;
        }

        const dlqReason =
          "Batch moved to dead-letter queue after exhausting delivery retries.";
        for (const row of rows) {
          const existingOrder = await tx.query<{ order_id: string }>(
            CREATE_ORDER_BY_IDEMPOTENCY_KEY_SQL,
            [envelope.orgId, `import:${importId}:row:${row.rowNumber}`],
          );
          if (existingOrder.length > 0) {
            continue;
          }
          await recordRowError(tx, envelope.orgId, importId, row, dlqReason);
          summary.rowsFailed += 1;
        }

        await syncImportProgress(
          tx,
          envelope.orgId,
          importId,
          Number(importRow.total_rows),
        );
      });

      msg.ack();
      summary.acked += 1;
    } catch {
      // Transient failure while writing DLQ status: retry DLQ delivery.
      msg.retry();
      summary.retried += 1;
    }
  }

  return summary;
}
