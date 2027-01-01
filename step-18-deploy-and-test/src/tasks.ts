import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantRouter } from "./db.js";
import {
  RANGE_CONFIRMATION_EVENT_TYPE,
  buildMcpTaskSnapshotFromRow,
  mapReportStatusToMcpTaskStatus,
  parseReportStatus,
  parseStoredSummary,
  type McpTaskSnapshot,
  type SalesReportRow,
  type SalesReportSummary,
  type SalesReportWorkflowParams,
} from "./reports.js";
import {
  CANCEL_SALES_REPORT_SQL,
  GET_SALES_REPORT_SQL,
} from "./sales.js";
import {
  canCreateCompanyOrders,
  getLiveMembership,
  hasScope,
  type TenantContext,
} from "./tenant.js";

export const MCP_TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

const taskIdSchema = z
  .string()
  .trim()
  .min(1, "taskId is required.")
  .max(128, "taskId cannot exceed 128 characters.");

// Standard objects (non-strict) let SDK v2 strip `_meta` on 2026-07-28 requests
// while validating every protocol field strictly.
export const GetTaskParamsSchema = z.object({
  taskId: taskIdSchema,
});

export const CancelTaskParamsSchema = z.object({
  taskId: taskIdSchema,
  reason: z.string().trim().max(300).optional(),
});

export const UpdateTaskParamsSchema = z.object({
  taskId: taskIdSchema,
  action: z.enum(["accept", "decline", "cancel"]).optional(),
  confirmed: z.boolean().optional(),
  note: z.string().trim().max(300).optional(),
  content: z
    .object({
      confirmed: z.boolean().optional(),
      note: z.string().trim().max(300).optional(),
    })
    .optional(),
  inputResponses: z.record(z.string(), z.unknown()).optional(),
});

export interface ElicitationFormRequest {
  method: "elicitation/create";
  params: {
    mode: "form";
    message: string;
    requestedSchema: {
      type: "object";
      properties: {
        confirmed: {
          type: "boolean";
          title: string;
          description: string;
        };
        note: {
          type: "string";
          title: string;
          description: string;
          maxLength: number;
        };
      };
      required: ["confirmed"];
    };
  };
}

export type GetTaskResponsePayload = McpTaskSnapshot & {
  companyId: string;
  companyName: string;
  reportId: string;
  reportStatus: string;
  currentStep: string;
  workflowStatus: string | null;
  periodStart: string;
  periodEnd: string;
  inputRequests?: {
    confirmLargeReport: ElicitationFormRequest;
  };
  result?: {
    content: Array<{ type: "text"; text: string }>;
    structuredContent: SalesReportSummary;
  };
};

export type UpdateTaskResponsePayload = McpTaskSnapshot & {
  companyId: string;
  companyName: string;
  reportId: string;
  accepted: boolean;
};

export type CancelTaskResponsePayload = McpTaskSnapshot & {
  companyId: string;
  companyName: string;
  reportId: string;
  workflowTerminated: boolean;
};

function taskNotFoundError(taskId: string): ProtocolError {
  return new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    `Task "${taskId}" was not found.`,
  );
}

function buildRangeConfirmationElicitation(
  row: SalesReportRow,
): ElicitationFormRequest {
  const periodStart = String(row.period_start).slice(0, 10);
  const periodEnd = String(row.period_end).slice(0, 10);
  const message =
    row.confirmation_reason && String(row.confirmation_reason).trim()
      ? String(row.confirmation_reason).trim()
      : `Sales report covers ${periodStart} to ${periodEnd} (more than 1 year). Confirm to continue scanning all matching orders or cancel.`;

  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message,
      requestedSchema: {
        type: "object",
        properties: {
          confirmed: {
            type: "boolean",
            title: "Confirm large sales report",
            description:
              "Set to true to run this multi-year report, or false to cancel.",
          },
          note: {
            type: "string",
            title: "Optional note",
            description: "Optional reason or note for the report log.",
            maxLength: 300,
          },
        },
        required: ["confirmed"],
      },
    },
  };
}

function buildCompletedTaskResult(
  orgName: string,
  row: SalesReportRow,
  summary: SalesReportSummary,
): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: SalesReportSummary;
} {
  const lines = [
    `Sales report ${String(row.report_id)} completed for ${orgName} (${summary.periodStart} to ${summary.periodEnd}):`,
    `- Totals: ${summary.totalOrders} order(s), ${summary.totalUnits} unit(s), ${summary.currency} ${summary.totalRevenue.toFixed(2)} (avg ${summary.currency} ${summary.averageOrderValue.toFixed(2)})`,
    `- Pages scanned: ${summary.pagesRead}`,
  ];
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: summary,
  };
}

async function terminateWorkflowSafely(
  workflow: Workflow<SalesReportWorkflowParams> | undefined,
  taskId: string,
): Promise<boolean> {
  if (!workflow) {
    return false;
  }
  try {
    const instance = await workflow.get(taskId);
    const live = await instance.status().catch(() => null);
    if (
      live &&
      (live.status === "complete" ||
        live.status === "terminated" ||
        live.status === "errored")
    ) {
      return true;
    }
    await instance.terminate();
    return true;
  } catch {
    return false;
  }
}

async function loadTenantTaskRow(
  salesDb: TenantRouter,
  caller: TenantContext,
  taskId: string,
): Promise<SalesReportRow> {
  const rows = await salesDb.forTenant(caller, (tx) =>
    tx.query<SalesReportRow>(GET_SALES_REPORT_SQL, [caller.orgId, taskId]),
  );
  const row = rows[0];
  if (!row) {
    throw taskNotFoundError(taskId);
  }
  return row;
}

function parseTaskUpdateDecision(
  params: z.infer<typeof UpdateTaskParamsSchema>,
  ctxInputResponses?: Record<string, unknown>,
): { confirmed: boolean; note?: string } {
  if (params.action === "decline" || params.action === "cancel") {
    return {
      confirmed: false,
      ...(params.note ? { note: params.note } : {}),
    };
  }

  const fromResponses =
    params.inputResponses?.confirmLargeReport ??
    ctxInputResponses?.confirmLargeReport;
  if (fromResponses && typeof fromResponses === "object") {
    const resp = fromResponses as {
      action?: unknown;
      content?: { confirmed?: unknown; note?: unknown };
    };
    if (resp.action === "decline" || resp.action === "cancel") {
      return {
        confirmed: false,
        ...(typeof resp.content?.note === "string" && resp.content.note.trim()
          ? { note: resp.content.note.trim() }
          : {}),
      };
    }
    if (typeof resp.content?.confirmed === "boolean") {
      return {
        confirmed: resp.content.confirmed,
        ...(typeof resp.content.note === "string" && resp.content.note.trim()
          ? { note: resp.content.note.trim() }
          : {}),
      };
    }
    if (resp.action === "accept") {
      return {
        confirmed: true,
        ...(typeof resp.content?.note === "string" && resp.content.note.trim()
          ? { note: resp.content.note.trim() }
          : {}),
      };
    }
  }

  if (typeof params.content?.confirmed === "boolean") {
    return {
      confirmed: params.content.confirmed,
      ...(params.content.note ? { note: params.content.note } : {}),
    };
  }

  if (typeof params.confirmed === "boolean") {
    return {
      confirmed: params.confirmed,
      ...(params.note ? { note: params.note } : {}),
    };
  }

  if (params.action === "accept") {
    return {
      confirmed: true,
      ...(params.note ? { note: params.note } : {}),
    };
  }

  throw new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    "tasks/update requires confirmation decision: pass confirmed (boolean), action ('accept'|'decline'|'cancel'), or content.confirmed.",
  );
}

/**
 * Handles `tasks/get` strictly scoped to `caller.orgId`.
 * Cross-company and nonexistent task IDs fail identically.
 * If the task is waiting in `input_required` and its starter user was removed
 * from D1 membership, cancels the task and terminates the Workflow run.
 */
export async function getSalesReportTask(
  salesDb: TenantRouter,
  workerEnv: Env,
  caller: TenantContext,
  taskId: string,
): Promise<GetTaskResponsePayload> {
  if (!hasScope(caller, "sales:read")) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Forbidden (403): Missing required OAuth scope "sales:read".',
    );
  }

  let row = await loadTenantTaskRow(salesDb, caller, taskId);
  let reportStatus = parseReportStatus(String(row.status));

  if (reportStatus === "input_required") {
    const starterMembership = await getLiveMembership(
      workerEnv.AUTH_DB,
      caller.orgId,
      String(row.initiated_by_user_id),
    );
    if (!starterMembership || !canCreateCompanyOrders(starterMembership.role)) {
      const reason = !starterMembership
        ? `Starter user "${String(row.initiated_by_user_id)}" was removed from company "${caller.orgId}" while awaiting confirmation; task cancelled.`
        : `Starter user "${String(row.initiated_by_user_id)}" no longer holds permission in company "${caller.orgId}" (role: "${starterMembership.role}"); task cancelled.`;
      await terminateWorkflowSafely(
        workerEnv.SALES_REPORT_WORKFLOW as
          | Workflow<SalesReportWorkflowParams>
          | undefined,
        taskId,
      );
      const cancelledRows = await salesDb.forTenant(caller, (tx) =>
        tx.query<SalesReportRow>(CANCEL_SALES_REPORT_SQL, [
          caller.orgId,
          taskId,
          String(row.initiated_by_user_id),
          reason,
        ]),
      );
      if (cancelledRows[0]) {
        row = cancelledRows[0];
        reportStatus = parseReportStatus(String(row.status));
      }
    }
  }

  let workflowStatus: string | null = null;
  const workflow = workerEnv.SALES_REPORT_WORKFLOW as
    | Workflow<SalesReportWorkflowParams>
    | undefined;
  if (workflow) {
    try {
      const instance = await workflow.get(taskId);
      const live = await instance.status();
      workflowStatus = live.status;
    } catch {
      workflowStatus = null;
    }
  }

  const snapshot = buildMcpTaskSnapshotFromRow(row);
  const summary = parseStoredSummary(row.summary);

  return {
    ...snapshot,
    companyId: caller.orgId,
    companyName: caller.orgName,
    reportId: String(row.report_id),
    reportStatus,
    currentStep: String(row.current_step),
    workflowStatus,
    periodStart: String(row.period_start).slice(0, 10),
    periodEnd: String(row.period_end).slice(0, 10),
    ...(snapshot.status === "input_required"
      ? {
          inputRequests: {
            confirmLargeReport: buildRangeConfirmationElicitation(row),
          },
        }
      : {}),
    ...(snapshot.status === "completed" && summary
      ? {
          result: buildCompletedTaskResult(caller.orgName, row, summary),
        }
      : {}),
  };
}

/**
 * Handles `tasks/update` for tasks paused in `input_required`.
 * Verifies tenant ownership, starter user match, and live D1 membership
 * before delivering the `range-confirmation` event to the Workflow.
 */
export async function updateSalesReportTask(
  salesDb: TenantRouter,
  workerEnv: Env,
  caller: TenantContext,
  params: z.infer<typeof UpdateTaskParamsSchema>,
  ctxInputResponses?: Record<string, unknown>,
): Promise<UpdateTaskResponsePayload> {
  if (!hasScope(caller, "sales:write")) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Forbidden (403): Missing required OAuth scope "sales:write".',
    );
  }

  const row = await loadTenantTaskRow(salesDb, caller, params.taskId);
  const currentStatus = parseReportStatus(String(row.status));
  const currentTaskStatus = mapReportStatusToMcpTaskStatus(currentStatus);

  const starterUserId = String(row.initiated_by_user_id);
  const starterMembership = await getLiveMembership(
    workerEnv.AUTH_DB,
    caller.orgId,
    starterUserId,
  );

  // Runtime authority check: if the starter user was removed while waiting in
  // input_required, cancel the task instead of continuing.
  if (!starterMembership) {
    const reason = `Starter user "${starterUserId}" is no longer an active member of company "${caller.orgId}" while awaiting confirmation; task cancelled.`;
    await terminateWorkflowSafely(
      workerEnv.SALES_REPORT_WORKFLOW as
        | Workflow<SalesReportWorkflowParams>
        | undefined,
      params.taskId,
    );
    const updatedRows = await salesDb.forTenant(caller, (tx) =>
      tx.query<SalesReportRow>(CANCEL_SALES_REPORT_SQL, [
        caller.orgId,
        params.taskId,
        starterUserId,
        reason,
      ]),
    );
    const finalRow = updatedRows[0] ?? row;
    return {
      ...buildMcpTaskSnapshotFromRow(finalRow),
      status: "cancelled",
      statusMessage: reason,
      companyId: caller.orgId,
      companyName: caller.orgName,
      reportId: params.taskId,
      accepted: false,
    };
  }

  if (caller.userId !== starterUserId) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Forbidden (403): Only the user who started this task may confirm or update it.",
    );
  }

  if (!canCreateCompanyOrders(starterMembership.role)) {
    const reason = `Starter user "${starterUserId}" no longer holds permission in company "${caller.orgId}" (role: "${starterMembership.role}"); task cancelled.`;
    await terminateWorkflowSafely(
      workerEnv.SALES_REPORT_WORKFLOW as
        | Workflow<SalesReportWorkflowParams>
        | undefined,
      params.taskId,
    );
    const updatedRows = await salesDb.forTenant(caller, (tx) =>
      tx.query<SalesReportRow>(CANCEL_SALES_REPORT_SQL, [
        caller.orgId,
        params.taskId,
        starterUserId,
        reason,
      ]),
    );
    const finalRow = updatedRows[0] ?? row;
    return {
      ...buildMcpTaskSnapshotFromRow(finalRow),
      status: "cancelled",
      statusMessage: reason,
      companyId: caller.orgId,
      companyName: caller.orgName,
      reportId: params.taskId,
      accepted: false,
    };
  }

  if (currentStatus !== "input_required") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task "${params.taskId}" is currently "${currentTaskStatus}" and is not awaiting input.`,
    );
  }

  const decision = parseTaskUpdateDecision(params, ctxInputResponses);
  const workflow = workerEnv.SALES_REPORT_WORKFLOW as Workflow<SalesReportWorkflowParams>;

  const instance = await workflow.get(params.taskId);
  await instance.sendEvent({
    type: RANGE_CONFIRMATION_EVENT_TYPE,
    payload: {
      confirmed: decision.confirmed,
      confirmedByUserId: caller.userId,
      confirmedByOrgId: caller.orgId,
      confirmedAt: new Date().toISOString(),
      ...(decision.note ? { note: decision.note } : {}),
    },
  });

  if (!decision.confirmed) {
    const cancelReason = decision.note
      ? `User declined large report confirmation: ${decision.note}`
      : "User declined large (> 1 year) sales report confirmation; task cancelled.";
    const cancelledRows = await salesDb.forTenant(caller, (tx) =>
      tx.query<SalesReportRow>(CANCEL_SALES_REPORT_SQL, [
        caller.orgId,
        params.taskId,
        caller.userId,
        cancelReason,
      ]),
    );
    const finalRow = cancelledRows[0] ?? row;
    return {
      ...buildMcpTaskSnapshotFromRow(finalRow),
      status: "cancelled",
      statusMessage: cancelReason,
      companyId: caller.orgId,
      companyName: caller.orgName,
      reportId: params.taskId,
      accepted: false,
    };
  }

  const snapshot = buildMcpTaskSnapshotFromRow(row);
  return {
    ...snapshot,
    status: "working",
    statusMessage: "Confirmation accepted. Resuming sales report workflow...",
    companyId: caller.orgId,
    companyName: caller.orgName,
    reportId: params.taskId,
    accepted: true,
  };
}

/**
 * Handles `tasks/cancel` strictly scoped to `caller.orgId`:
 * terminates the Workflow instance and persists `cancelled` status in Neon.
 */
export async function cancelSalesReportTask(
  salesDb: TenantRouter,
  workerEnv: Env,
  caller: TenantContext,
  params: z.infer<typeof CancelTaskParamsSchema>,
): Promise<CancelTaskResponsePayload> {
  if (!hasScope(caller, "sales:write")) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Forbidden (403): Missing required OAuth scope "sales:write".',
    );
  }

  const row = await loadTenantTaskRow(salesDb, caller, params.taskId);
  const currentStatus = parseReportStatus(String(row.status));
  const currentTaskStatus = mapReportStatusToMcpTaskStatus(currentStatus);

  if (currentStatus === "cancelled") {
    return {
      ...buildMcpTaskSnapshotFromRow(row),
      companyId: caller.orgId,
      companyName: caller.orgName,
      reportId: params.taskId,
      workflowTerminated: true,
    };
  }

  if (
    currentStatus === "published" ||
    currentStatus === "refused" ||
    currentStatus === "failed"
  ) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Cannot cancel task "${params.taskId}" because it is already "${currentTaskStatus}".`,
    );
  }

  const workflowTerminated = await terminateWorkflowSafely(
    workerEnv.SALES_REPORT_WORKFLOW as
      | Workflow<SalesReportWorkflowParams>
      | undefined,
    params.taskId,
  );

  const reason = params.reason
    ? `Cancelled by user: ${params.reason}`
    : "Cancelled by user request.";
  const updatedRows = await salesDb.forTenant(caller, (tx) =>
    tx.query<SalesReportRow>(CANCEL_SALES_REPORT_SQL, [
      caller.orgId,
      params.taskId,
      caller.userId,
      reason,
    ]),
  );

  const finalRow = updatedRows[0] ?? row;
  return {
    ...buildMcpTaskSnapshotFromRow(finalRow),
    status: "cancelled",
    statusMessage: reason,
    companyId: caller.orgId,
    companyName: caller.orgName,
    reportId: params.taskId,
    workflowTerminated,
  };
}

/**
 * Registers the `io.modelcontextprotocol/tasks` extension capability and
 * `tasks/get`, `tasks/update`, and `tasks/cancel` JSON-RPC handlers on the
 * per-request `McpServer`.
 */
export function registerStockroomTasks(
  server: McpServer,
  salesDb: TenantRouter,
  workerEnv: Env,
  caller: TenantContext,
): void {
  server.server.registerCapabilities({
    extensions: {
      [MCP_TASKS_EXTENSION_ID]: {
        cancel: {},
        update: {},
      },
    },
  });

  server.server.setRequestHandler(
    "tasks/get",
    { params: GetTaskParamsSchema },
    async (params) => ({
      ...(await getSalesReportTask(salesDb, workerEnv, caller, params.taskId)),
    }),
  );

  server.server.setRequestHandler(
    "tasks/update",
    { params: UpdateTaskParamsSchema },
    async (params, ctx) => ({
      ...(await updateSalesReportTask(
        salesDb,
        workerEnv,
        caller,
        params,
        (
          ctx as {
            mcpReq?: { inputResponses?: Record<string, unknown> };
          }
        ).mcpReq?.inputResponses,
      )),
    }),
  );

  server.server.setRequestHandler(
    "tasks/cancel",
    { params: CancelTaskParamsSchema },
    async (params) => ({
      ...(await cancelSalesReportTask(salesDb, workerEnv, caller, params)),
    }),
  );
}
