import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepEvent,
} from "cloudflare:workers";
import { createTenantRouter, type SqlExecutor, type TenantRouter } from "./db.js";
import {
  FAIL_SALES_REPORT_SQL,
  GET_SALES_REPORT_SQL,
  INSERT_SALES_REPORT_SQL,
  LIST_REPORT_ORDER_HEADERS_PAGE_SQL,
  LIST_REPORT_ORDER_ITEMS_FOR_ORDERS_SQL,
  PUBLISH_SALES_REPORT_SQL,
  RECORD_SALES_REPORT_APPROVAL_SQL,
  REFUSE_SALES_REPORT_SQL,
  SALES_REPORT_STATUSES,
  UPDATE_SALES_REPORT_STEP_SQL,
  UPSERT_SALES_REPORT_DRAFT_SQL,
  SalesValidationError,
  assertValidIsoDate,
  getCompanySettings,
  type SalesReportStatus,
} from "./sales.js";
import {
  assertValidTenantEnvelope,
  createTenantEnvelope,
  getLiveMembership,
  getTenantRouting,
  isCompanyAdmin,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant.js";

export const SALES_REPORT_WORKFLOW_NAME = "learn-mcp-step-13-sales-report";
export const REPORT_APPROVAL_EVENT_TYPE = "report-approval";
export const REPORT_APPROVAL_TIMEOUT = "24 hours";
export const REPORT_ORDER_PAGE_SIZE = 50;
export const REPORT_MAX_PAGES = 200;
export const REPORT_TOP_BUCKETS_LIMIT = 15;
const MAX_REPORT_RANGE_DAYS = 366;

export interface SalesReportWorkflowParams {
  reportId: string;
  periodStart: string;
  periodEnd: string;
  envelope: TenantEnvelope;
}

export interface ReportApprovalEventPayload {
  approvedByUserId: string;
  approvedByOrgId: string;
  approvedAt: string;
  note?: string;
}

export interface SalesReportMonthBucket {
  month: string;
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

export interface SalesReportProductBucket {
  productId: string;
  sku: string;
  productName: string;
  unitsSold: number;
  revenue: number;
}

export interface SalesReportCustomerBucket {
  customerId: string;
  customerName: string;
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

export interface SalesReportSummary {
  currency: string;
  periodStart: string;
  periodEnd: string;
  pagesRead: number;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  averageOrderValue: number;
  byMonth: SalesReportMonthBucket[];
  byProduct: SalesReportProductBucket[];
  byCustomer: SalesReportCustomerBucket[];
}

export interface StartSalesReportResult {
  companyId: string;
  companyName: string;
  reportId: string;
  status: SalesReportStatus;
  currentStep: string;
  periodStart: string;
  periodEnd: string;
  workflowName: string;
  note: string;
}

export interface SalesReportStatusResult {
  companyId: string;
  companyName: string;
  reportId: string;
  status: SalesReportStatus;
  currentStep: string;
  workflowStatus: string | null;
  periodStart: string;
  periodEnd: string;
  initiatedByUserId: string;
  approvedByUserId: string | null;
  isFinished: boolean;
  errorMessage: string | null;
  summary: SalesReportSummary | null;
  approvedAt: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  note?: string;
}

export interface ApproveSalesReportResult {
  companyId: string;
  companyName: string;
  reportId: string;
  approvedByUserId: string;
  status: SalesReportStatus;
  eventType: string;
  note: string;
}

interface SalesReportRow extends Record<string, unknown> {
  report_id: string;
  initiated_by_user_id: string;
  approved_by_user_id: string | null;
  status: string;
  current_step: string;
  period_start: string;
  period_end: string;
  summary: unknown;
  error_message: string | null;
  approved_at: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ReportOrderHeaderRow extends Record<string, unknown> {
  order_id: string;
  order_date: string;
  customer_id: string;
  customer_name: string;
}

interface ReportOrderItemRow extends Record<string, unknown> {
  order_id: string;
  product_id: string;
  sku: string;
  product_name: string;
  quantity: number | string;
  unit_price: number | string;
}

interface LoadedOrdersRollup {
  refused: false;
  currency: string;
  pagesRead: number;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  months: SalesReportMonthBucket[];
  products: SalesReportProductBucket[];
  customers: SalesReportCustomerBucket[];
}

type LoadStepResult =
  | LoadedOrdersRollup
  | { refused: true; reason: string };

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseIsoUtcDay(isoDate: string): number {
  const [yearStr, monthStr, dayStr] = isoDate.split("-");
  return Date.UTC(Number(yearStr), Number(monthStr) - 1, Number(dayStr));
}

function formatUtcIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Resolves and validates a 1-year report window (`periodStart`..`periodEnd`).
 * Defaults to the trailing 365 days ending today (UTC).
 */
export function resolveReportPeriod(input: {
  periodStart?: string;
  periodEnd?: string;
}): { periodStart: string; periodEnd: string } {
  const now = new Date();
  const todayUtcMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const periodEnd = input.periodEnd
    ? assertValidIsoDate(input.periodEnd, "periodEnd")
    : formatUtcIsoDate(todayUtcMs);

  const endMs = parseIsoUtcDay(periodEnd);
  const defaultStartMs = endMs - 365 * 24 * 60 * 60 * 1000;
  const periodStart = input.periodStart
    ? assertValidIsoDate(input.periodStart, "periodStart")
    : formatUtcIsoDate(defaultStartMs);

  const startMs = parseIsoUtcDay(periodStart);
  if (startMs > endMs) {
    throw new SalesValidationError(
      `periodStart (${periodStart}) cannot be after periodEnd (${periodEnd}).`,
    );
  }

  const spanDays = Math.round((endMs - startMs) / (24 * 60 * 60 * 1000)) + 1;
  if (spanDays > MAX_REPORT_RANGE_DAYS) {
    throw new SalesValidationError(
      `Report window (${spanDays} days) exceeds the 1-year limit (${MAX_REPORT_RANGE_DAYS} days). Choose a period of up to 1 year.`,
    );
  }

  return { periodStart, periodEnd };
}

function parseReportStatus(raw: string): SalesReportStatus {
  if ((SALES_REPORT_STATUSES as readonly string[]).includes(raw)) {
    return raw as SalesReportStatus;
  }
  return "failed";
}

function parseStoredSummary(raw: unknown): SalesReportSummary | null {
  if (!raw) {
    return null;
  }
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as SalesReportSummary;
    } catch {
      return null;
    }
  }
  if (typeof raw === "object") {
    return raw as SalesReportSummary;
  }
  return null;
}

function normalizeReportId(reportId: string): string {
  const trimmed = reportId.trim();
  if (!trimmed) {
    throw new SalesValidationError("reportId is required.");
  }
  return trimmed;
}

function validateWorkflowParams(
  raw: unknown,
): SalesReportWorkflowParams {
  if (!raw || typeof raw !== "object") {
    throw new Error("SalesReportWorkflow requires valid params.");
  }
  const candidate = raw as Partial<SalesReportWorkflowParams>;
  const reportId = normalizeReportId(String(candidate.reportId ?? ""));
  const periodStart = assertValidIsoDate(
    String(candidate.periodStart ?? ""),
    "periodStart",
  );
  const periodEnd = assertValidIsoDate(
    String(candidate.periodEnd ?? ""),
    "periodEnd",
  );
  if (!candidate.envelope || typeof candidate.envelope !== "object") {
    throw new Error("SalesReportWorkflow params must include a TenantEnvelope.");
  }
  const envelope = assertValidTenantEnvelope(candidate.envelope);
  return { reportId, periodStart, periodEnd, envelope };
}

function validateApprovalPayload(raw: unknown): ReportApprovalEventPayload {
  if (!raw || typeof raw !== "object") {
    throw new Error("Approval event payload is missing.");
  }
  const candidate = raw as Partial<ReportApprovalEventPayload>;
  const approvedByUserId = String(candidate.approvedByUserId ?? "").trim();
  const approvedByOrgId = String(candidate.approvedByOrgId ?? "").trim();
  const approvedAt = String(candidate.approvedAt ?? "").trim();
  if (!approvedByUserId || !approvedByOrgId) {
    throw new Error("Approval event payload must identify approver and orgId.");
  }
  return {
    approvedByUserId,
    approvedByOrgId,
    approvedAt: approvedAt || new Date().toISOString(),
    ...(typeof candidate.note === "string" && candidate.note.trim()
      ? { note: candidate.note.trim() }
      : {}),
  };
}

/**
 * Pure computation helper used by the Workflow's `compute-report-totals` step:
 * sorts and bounds monthly, product, and customer rollups into a compact
 * model-ready summary.
 */
export function buildCompactSalesReportSummary(
  loaded: LoadedOrdersRollup,
  periodStart: string,
  periodEnd: string,
): SalesReportSummary {
  const byMonth = [...loaded.months]
    .sort((a, b) => a.month.localeCompare(b.month))
    .map((bucket) => ({
      ...bucket,
      revenue: roundMoney(bucket.revenue),
    }));

  const byProduct = [...loaded.products]
    .sort(
      (a, b) =>
        b.revenue - a.revenue ||
        b.unitsSold - a.unitsSold ||
        a.productId.localeCompare(b.productId),
    )
    .slice(0, REPORT_TOP_BUCKETS_LIMIT)
    .map((bucket) => ({
      ...bucket,
      revenue: roundMoney(bucket.revenue),
    }));

  const byCustomer = [...loaded.customers]
    .sort(
      (a, b) =>
        b.revenue - a.revenue ||
        b.orderCount - a.orderCount ||
        a.customerId.localeCompare(b.customerId),
    )
    .slice(0, REPORT_TOP_BUCKETS_LIMIT)
    .map((bucket) => ({
      ...bucket,
      revenue: roundMoney(bucket.revenue),
    }));

  const totalRevenue = roundMoney(loaded.totalRevenue);
  const averageOrderValue =
    loaded.totalOrders > 0 ? roundMoney(totalRevenue / loaded.totalOrders) : 0;

  return {
    currency: loaded.currency,
    periodStart,
    periodEnd,
    pagesRead: loaded.pagesRead,
    totalOrders: loaded.totalOrders,
    totalUnits: loaded.totalUnits,
    totalRevenue,
    averageOrderValue,
    byMonth,
    byProduct,
    byCustomer,
  };
}

/**
 * Durable Cloudflare Workflow for generating, saving, and publishing a
 * tenant-scoped year-end sales report after manager approval.
 */
export class SalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportWorkflowParams
> {
  override async run(
    event: Readonly<WorkflowEvent<SalesReportWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<{
    reportId: string;
    status: SalesReportStatus;
    approvedByUserId?: string;
    reason?: string;
  }> {
    const params = validateWorkflowParams(event.payload);
    const { reportId, periodStart, periodEnd, envelope } = params;
    const salesDb = createTenantRouter(this.env);

    // Step 1: Read a year of orders from Neon in keyset pages and roll up
    // compact totals inside the step so raw rows never enter Workflow state.
    const loaded = await step.do<LoadStepResult>(
      "load-orders-summary",
      {
        retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
      },
      async () => {
        const starterMembership = await getLiveMembership(
          this.env.AUTH_DB,
          envelope.orgId,
          envelope.userId,
        );
        const routing = await getTenantRouting(
          this.env.AUTH_DB,
          envelope.orgId,
        );
        const tenantTarget = {
          orgId: envelope.orgId,
          tier: routing.tier,
          databaseBinding: routing.databaseBinding,
        };

        if (!starterMembership) {
          const reason = `User "${envelope.userId}" is no longer an active member of company "${envelope.orgId}".`;
          await salesDb.forTenant(tenantTarget, (tx) =>
            tx.query(REFUSE_SALES_REPORT_SQL, [
              envelope.orgId,
              reportId,
              null,
              reason,
            ]),
          );
          return { refused: true as const, reason };
        }

        return salesDb.forTenant(tenantTarget, async (tx) => {
          await tx.query(UPDATE_SALES_REPORT_STEP_SQL, [
            envelope.orgId,
            reportId,
            "running",
            "load-orders-summary",
            null,
          ]);

          const settings = await getCompanySettings(
            tx,
            envelope.orgId,
            starterMembership.orgName,
          );

          const monthMap = new Map<string, SalesReportMonthBucket>();
          const productMap = new Map<string, SalesReportProductBucket>();
          const customerMap = new Map<string, SalesReportCustomerBucket>();

          let cursorDate: string | null = null;
          let cursorOrderId = "";
          let pagesRead = 0;
          let totalOrders = 0;
          let totalUnits = 0;
          let totalRevenue = 0;

          for (let page = 0; page < REPORT_MAX_PAGES; page += 1) {
            const headers: ReportOrderHeaderRow[] =
              await tx.query<ReportOrderHeaderRow>(
                LIST_REPORT_ORDER_HEADERS_PAGE_SQL,
                [
                  envelope.orgId,
                  periodStart,
                  periodEnd,
                  cursorDate,
                  cursorOrderId,
                  REPORT_ORDER_PAGE_SIZE,
                ],
              );

            if (headers.length === 0) {
              break;
            }
            pagesRead += 1;

            const orderMeta = new Map<
              string,
              { month: string; customerId: string; customerName: string }
            >();
            const orderIds: string[] = [];

            for (const header of headers) {
              const orderId = String(header.order_id);
              const orderDate = String(header.order_date).slice(0, 10);
              const month = orderDate.slice(0, 7);
              const customerId = String(header.customer_id);
              const customerName = String(header.customer_name);

              orderIds.push(orderId);
              orderMeta.set(orderId, { month, customerId, customerName });
              totalOrders += 1;

              const monthBucket = monthMap.get(month) ?? {
                month,
                orderCount: 0,
                unitsSold: 0,
                revenue: 0,
              };
              monthBucket.orderCount += 1;
              monthMap.set(month, monthBucket);

              const customerBucket = customerMap.get(customerId) ?? {
                customerId,
                customerName,
                orderCount: 0,
                unitsSold: 0,
                revenue: 0,
              };
              customerBucket.orderCount += 1;
              customerMap.set(customerId, customerBucket);
            }

            const items: ReportOrderItemRow[] =
              await tx.query<ReportOrderItemRow>(
                LIST_REPORT_ORDER_ITEMS_FOR_ORDERS_SQL,
                [envelope.orgId, JSON.stringify(orderIds)],
              );

            for (const item of items) {
              const orderId = String(item.order_id);
              const meta = orderMeta.get(orderId);
              if (!meta) continue;

              const quantity = Number(item.quantity);
              const unitPrice = Number(item.unit_price);
              const lineRevenue = quantity * unitPrice;

              totalUnits += quantity;
              totalRevenue += lineRevenue;

              const monthBucket = monthMap.get(meta.month);
              if (monthBucket) {
                monthBucket.unitsSold += quantity;
                monthBucket.revenue += lineRevenue;
              }

              const customerBucket = customerMap.get(meta.customerId);
              if (customerBucket) {
                customerBucket.unitsSold += quantity;
                customerBucket.revenue += lineRevenue;
              }

              const productId = String(item.product_id);
              const productBucket = productMap.get(productId) ?? {
                productId,
                sku: String(item.sku),
                productName: String(item.product_name),
                unitsSold: 0,
                revenue: 0,
              };
              productBucket.unitsSold += quantity;
              productBucket.revenue += lineRevenue;
              productMap.set(productId, productBucket);
            }

            if (headers.length < REPORT_ORDER_PAGE_SIZE) {
              break;
            }
            const lastHeader: ReportOrderHeaderRow = headers[headers.length - 1]!;
            cursorDate = String(lastHeader.order_date).slice(0, 10);
            cursorOrderId = String(lastHeader.order_id);
          }

          return {
            refused: false as const,
            currency: settings.currency,
            pagesRead,
            totalOrders,
            totalUnits,
            totalRevenue: roundMoney(totalRevenue),
            months: [...monthMap.values()],
            products: [...productMap.values()],
            customers: [...customerMap.values()],
          };
        });
      },
    );

    if (loaded.refused) {
      return {
        reportId,
        status: "refused",
        reason: loaded.reason,
      };
    }

    // Step 2: Compute sorted totals by month, product, and customer.
    const summary = await step.do<SalesReportSummary>(
      "compute-report-totals",
      async () => {
        const routing = await getTenantRouting(
          this.env.AUTH_DB,
          envelope.orgId,
        );
        await salesDb.forTenant(
          {
            orgId: envelope.orgId,
            tier: routing.tier,
            databaseBinding: routing.databaseBinding,
          },
          (tx) =>
            tx.query(UPDATE_SALES_REPORT_STEP_SQL, [
              envelope.orgId,
              reportId,
              "running",
              "compute-report-totals",
              null,
            ]),
        );

        return buildCompactSalesReportSummary(loaded, periodStart, periodEnd);
      },
    );

    // Step 3: Idempotent upsert into public.sales_reports keyed by (org_id, report_id).
    await step.do(
      "save-report-draft",
      {
        retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
      },
      async () => {
        const routing = await getTenantRouting(
          this.env.AUTH_DB,
          envelope.orgId,
        );
        await salesDb.forTenant(
          {
            orgId: envelope.orgId,
            tier: routing.tier,
            databaseBinding: routing.databaseBinding,
          },
          (tx) =>
            tx.query(UPSERT_SALES_REPORT_DRAFT_SQL, [
              envelope.orgId,
              reportId,
              envelope.userId,
              periodStart,
              periodEnd,
              JSON.stringify(summary),
            ]),
        );
        return {
          reportId,
          status: "awaiting_approval" as const,
        };
      },
    );

    // Step 4: Hibernate without consuming CPU until an admin sends `report-approval`.
    let approvalEvent: WorkflowStepEvent<ReportApprovalEventPayload>;
    try {
      approvalEvent = await step.waitForEvent<ReportApprovalEventPayload>(
        "wait-for-approval",
        {
          type: REPORT_APPROVAL_EVENT_TYPE,
          timeout: REPORT_APPROVAL_TIMEOUT,
        },
      );
    } catch (error) {
      const detail =
        error instanceof Error && error.message
          ? ` (${error.message})`
          : "";
      const timeoutReason = `Report "${reportId}" did not receive admin approval within ${REPORT_APPROVAL_TIMEOUT}${detail}. Start a new report run and approve it before expiry.`;
      await step.do("record-approval-timeout", async () => {
        const routing = await getTenantRouting(
          this.env.AUTH_DB,
          envelope.orgId,
        );
        await salesDb.forTenant(
          {
            orgId: envelope.orgId,
            tier: routing.tier,
            databaseBinding: routing.databaseBinding,
          },
          (tx) =>
            tx.query(FAIL_SALES_REPORT_SQL, [
              envelope.orgId,
              reportId,
              "wait-for-approval",
              timeoutReason,
            ]),
        );
        return { reportId, status: "failed" as const };
      });
      return {
        reportId,
        status: "failed",
        reason: timeoutReason,
      };
    }

    // Step 5: Re-check live D1 membership and admin role right before publishing.
    return await step.do(
      "verify-and-publish",
      {
        retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
      },
      async () => {
        const approvalPayload = validateApprovalPayload(approvalEvent.payload);
        const routing = await getTenantRouting(
          this.env.AUTH_DB,
          envelope.orgId,
        );
        const tenantTarget = {
          orgId: envelope.orgId,
          tier: routing.tier,
          databaseBinding: routing.databaseBinding,
        };

        if (approvalPayload.approvedByOrgId !== envelope.orgId) {
          const reason = `Approval event company "${approvalPayload.approvedByOrgId}" does not match report company "${envelope.orgId}".`;
          await salesDb.forTenant(tenantTarget, (tx) =>
            tx.query(REFUSE_SALES_REPORT_SQL, [
              envelope.orgId,
              reportId,
              approvalPayload.approvedByUserId,
              reason,
            ]),
          );
          return {
            reportId,
            status: "refused" as const,
            reason,
          };
        }

        const [approverMembership, starterMembership] = await Promise.all([
          getLiveMembership(
            this.env.AUTH_DB,
            envelope.orgId,
            approvalPayload.approvedByUserId,
          ),
          getLiveMembership(
            this.env.AUTH_DB,
            envelope.orgId,
            envelope.userId,
          ),
        ]);

        if (!approverMembership || !isCompanyAdmin(approverMembership.role)) {
          const reason = !approverMembership
            ? `Approver "${approvalPayload.approvedByUserId}" is no longer an active member of company "${envelope.orgId}". Report was refused and not published.`
            : `Approver "${approvalPayload.approvedByUserId}" no longer holds an admin role in company "${envelope.orgId}" (current role: "${approverMembership.role}"). Report was refused and not published.`;

          await salesDb.forTenant(tenantTarget, (tx) =>
            tx.query(REFUSE_SALES_REPORT_SQL, [
              envelope.orgId,
              reportId,
              approvalPayload.approvedByUserId,
              reason,
            ]),
          );
          return {
            reportId,
            status: "refused" as const,
            reason,
          };
        }

        if (!starterMembership) {
          const reason = `Report starter "${envelope.userId}" is no longer an active member of company "${envelope.orgId}". Report was refused and not published.`;
          await salesDb.forTenant(tenantTarget, (tx) =>
            tx.query(REFUSE_SALES_REPORT_SQL, [
              envelope.orgId,
              reportId,
              approvalPayload.approvedByUserId,
              reason,
            ]),
          );
          return {
            reportId,
            status: "refused" as const,
            reason,
          };
        }

        await salesDb.forTenant(tenantTarget, (tx) =>
          tx.query(PUBLISH_SALES_REPORT_SQL, [
            envelope.orgId,
            reportId,
            approvalPayload.approvedByUserId,
          ]),
        );

        return {
          reportId,
          status: "published" as const,
          approvedByUserId: approvalPayload.approvedByUserId,
        };
      },
    );
  }
}

/**
 * Inserts the initial `queued` report row in Neon and starts a durable
 * `SalesReportWorkflow` instance with a verified `TenantEnvelope`.
 */
export async function startSalesReport(
  salesDb: TenantRouter,
  workflow: Workflow<SalesReportWorkflowParams>,
  caller: TenantContext,
  input: { periodStart?: string; periodEnd?: string },
): Promise<StartSalesReportResult> {
  const { periodStart, periodEnd } = resolveReportPeriod(input);
  const reportId = `rep_${crypto.randomUUID().replace(/-/g, "")}`;
  const envelope = createTenantEnvelope(caller);

  await salesDb.forTenant(caller, (tx) =>
    tx.query(INSERT_SALES_REPORT_SQL, [
      caller.orgId,
      reportId,
      caller.userId,
      periodStart,
      periodEnd,
    ]),
  );

  await workflow.create({
    id: reportId,
    params: {
      reportId,
      periodStart,
      periodEnd,
      envelope,
    },
  });

  return {
    companyId: caller.orgId,
    companyName: caller.orgName,
    reportId,
    status: "queued",
    currentStep: "queued",
    periodStart,
    periodEnd,
    workflowName: SALES_REPORT_WORKFLOW_NAME,
    note: `Sales report ${reportId} started for ${periodStart} to ${periodEnd}. Call get_report_status with reportId "${reportId}" to track progress and approve_report once it reaches awaiting_approval.`,
  };
}

/**
 * Reads a report's current status, step, error, and compact summary strictly
 * scoped to `caller.orgId` so cross-company or nonexistent IDs fail identically.
 */
export async function getSalesReportStatus(
  tx: SqlExecutor,
  workflow: Workflow<SalesReportWorkflowParams> | undefined,
  orgId: string,
  orgName: string,
  reportIdInput: string,
): Promise<SalesReportStatusResult> {
  const reportId = normalizeReportId(reportIdInput);
  const rows = await tx.query<SalesReportRow>(GET_SALES_REPORT_SQL, [
    orgId,
    reportId,
  ]);

  const row = rows[0];
  if (!row) {
    throw new SalesValidationError(
      `Sales report "${reportId}" was not found for your company.`,
    );
  }

  let workflowStatus: string | null = null;
  if (workflow) {
    try {
      const instance = await workflow.get(reportId);
      const liveStatus = await instance.status();
      workflowStatus = liveStatus.status;
    } catch {
      // Workflow instance retention on free plans is 3 days; Neon remains the source of truth.
      workflowStatus = null;
    }
  }

  const status = parseReportStatus(String(row.status));
  const isFinished =
    status === "published" || status === "refused" || status === "failed";

  return {
    companyId: orgId,
    companyName: orgName,
    reportId: String(row.report_id),
    status,
    currentStep: String(row.current_step),
    workflowStatus,
    periodStart: String(row.period_start).slice(0, 10),
    periodEnd: String(row.period_end).slice(0, 10),
    initiatedByUserId: String(row.initiated_by_user_id),
    approvedByUserId: row.approved_by_user_id
      ? String(row.approved_by_user_id)
      : null,
    isFinished,
    errorMessage: row.error_message ? String(row.error_message) : null,
    summary: parseStoredSummary(row.summary),
    approvedAt: row.approved_at ? String(row.approved_at) : null,
    publishedAt: row.published_at ? String(row.published_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(status === "awaiting_approval"
      ? {
          note: `Report "${reportId}" is awaiting admin approval. A company admin can call approve_report with reportId "${reportId}" to publish it.`,
        }
      : {}),
  };
}

/**
 * Records an admin's approval on a waiting report and sends the
 * `report-approval` event to resume the Workflow instance.
 */
export async function approveSalesReport(
  salesDb: TenantRouter,
  workflow: Workflow<SalesReportWorkflowParams>,
  caller: TenantContext,
  input: { reportId: string; note?: string },
): Promise<ApproveSalesReportResult> {
  const reportId = normalizeReportId(input.reportId);

  const row = await salesDb.forTenant(caller, async (tx) => {
    const existing = await tx.query<SalesReportRow>(GET_SALES_REPORT_SQL, [
      caller.orgId,
      reportId,
    ]);
    const current = existing[0];
    if (!current) {
      throw new SalesValidationError(
        `Sales report "${reportId}" was not found for your company.`,
      );
    }

    const currentStatus = parseReportStatus(String(current.status));
    if (currentStatus === "published") {
      throw new SalesValidationError(
        `Sales report "${reportId}" is already published.`,
      );
    }
    if (currentStatus === "refused" || currentStatus === "failed") {
      throw new SalesValidationError(
        `Sales report "${reportId}" is "${currentStatus}" (${current.error_message ?? "no details"}) and cannot be approved. Start a new report run with start_sales_report.`,
      );
    }
    if (currentStatus !== "awaiting_approval") {
      throw new SalesValidationError(
        `Sales report "${reportId}" is at step "${current.current_step}" (status: "${currentStatus}") and is not awaiting approval yet. Check get_report_status and approve once it reaches awaiting_approval.`,
      );
    }

    const updated = await tx.query<SalesReportRow>(
      RECORD_SALES_REPORT_APPROVAL_SQL,
      [caller.orgId, reportId, caller.userId],
    );
    return updated[0] ?? current;
  });

  const instance = await workflow.get(reportId);
  await instance.sendEvent({
    type: REPORT_APPROVAL_EVENT_TYPE,
    payload: {
      approvedByUserId: caller.userId,
      approvedByOrgId: caller.orgId,
      approvedAt: new Date().toISOString(),
      ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    },
  });

  return {
    companyId: caller.orgId,
    companyName: caller.orgName,
    reportId: String(row.report_id),
    approvedByUserId: caller.userId,
    status: parseReportStatus(String(row.status)),
    eventType: REPORT_APPROVAL_EVENT_TYPE,
    note: `Approval event "${REPORT_APPROVAL_EVENT_TYPE}" sent for report "${reportId}". The Workflow will re-verify admin and starter membership before publishing. Call get_report_status to confirm.`,
  };
}
