import { AsyncLocalStorage } from "node:async_hooks";
import type { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext } from "./tenant.ts";

export type ObservabilityResult =
  | "ok"
  | "tool_error"
  | "error"
  | "refused"
  | "confirmation_required"
  | "rate_limited";

export interface TraceContext {
  traceId: string;
  spanId: string;
}

export interface StructuredToolLog {
  event: "mcp.tool.call";
  timestamp: string;
  traceId: string;
  tool: string;
  userId: string;
  orgId: string;
  durationMs: number;
  result: ObservabilityResult;
  errorType?: string;
}

export interface StructuredSpanLog {
  event: "mcp.span";
  timestamp: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  span: string;
  durationMs: number;
  status: "ok" | "error";
  errorType?: string;
  attributes: Record<string, string | number | boolean>;
}

const traceStorage = new AsyncLocalStorage<TraceContext>();

export function newTraceId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export function newSpanId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

export function getActiveTraceContext(): TraceContext | undefined {
  return traceStorage.getStore();
}

export function runWithTraceContext<T>(
  ctx: TraceContext,
  fn: () => Promise<T>,
): Promise<T> {
  return traceStorage.run(ctx, fn);
}

const REDACT_LOG_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "[redacted-db-url]", pattern: /postgres(?:ql)?:\/\/[^\s"'`]+/gi },
  { label: "[redacted-anthropic-key]", pattern: /\bsk-ant-[A-Za-z0-9_-]{12,}/g },
  { label: "[redacted-bearer]", pattern: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi },
];

function redactLogValue(input: string): string {
  let out = input;
  for (const { label, pattern } of REDACT_LOG_PATTERNS) {
    out = out.replace(pattern, label);
  }
  return out;
}

function sanitizeAttributeValue(
  value: string | number | boolean,
): string | number | boolean {
  if (typeof value !== "string") {
    return value;
  }
  return redactLogValue(value).slice(0, 160);
}

function sanitizeAttributes(
  attrs: Record<string, string | number | boolean | undefined>,
): Record<string, string | number | boolean> {
  const clean: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined) {
      clean[key] = sanitizeAttributeValue(value);
    }
  }
  return clean;
}

function extractErrorType(error: unknown): string {
  if (error instanceof Error) {
    return redactLogValue(error.name || "Error").slice(0, 80);
  }
  return "UnknownError";
}

/**
 * Wraps an async Neon DB, Cloudflare Queue, or Cloudflare Workflow operation
 * in a lightweight OpenTelemetry-style timing span linked to the active trace.
 * Never logs secrets, SQL parameters, or full PII.
 */
export async function withSpan<T>(
  spanName: string,
  attrs: Record<string, string | number | boolean | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const parent = getActiveTraceContext();
  const traceId = parent?.traceId ?? newTraceId();
  const spanId = newSpanId();
  const startedAt = Date.now();
  const cleanAttrs = sanitizeAttributes(attrs);

  return runWithTraceContext({ traceId, spanId }, async () => {
    try {
      const value = await fn();
      const entry: StructuredSpanLog = {
        event: "mcp.span",
        timestamp: new Date().toISOString(),
        traceId,
        spanId,
        ...(parent?.spanId ? { parentSpanId: parent.spanId } : {}),
        span: spanName,
        durationMs: Math.max(0, Date.now() - startedAt),
        status: "ok",
        attributes: cleanAttrs,
      };
      console.log(JSON.stringify(entry));
      return value;
    } catch (error) {
      const entry: StructuredSpanLog = {
        event: "mcp.span",
        timestamp: new Date().toISOString(),
        traceId,
        spanId,
        ...(parent?.spanId ? { parentSpanId: parent.spanId } : {}),
        span: spanName,
        durationMs: Math.max(0, Date.now() - startedAt),
        status: "error",
        errorType: extractErrorType(error),
        attributes: cleanAttrs,
      };
      console.error(JSON.stringify(entry));
      throw error;
    }
  });
}

function firstTextContent(result: unknown): string {
  if (
    typeof result === "object" &&
    result !== null &&
    "content" in result &&
    Array.isArray((result as { content?: unknown }).content)
  ) {
    const first = (result as { content: unknown[] }).content[0];
    if (
      typeof first === "object" &&
      first !== null &&
      "text" in first &&
      typeof (first as { text?: unknown }).text === "string"
    ) {
      return (first as { text: string }).text;
    }
  }
  return "";
}

/**
 * Classifies an MCP tool response into a structured observability outcome
 * without reading or logging any tool arguments or customer row data.
 */
export function classifyToolResult(result: unknown): {
  outcome: ObservabilityResult;
  errorType?: string;
} {
  if (typeof result !== "object" || result === null) {
    return { outcome: "ok" };
  }
  const record = result as {
    isError?: unknown;
    structuredContent?: unknown;
    _meta?: unknown;
  };
  if (
    typeof record.structuredContent === "object" &&
    record.structuredContent !== null &&
    (record.structuredContent as { confirmationRequired?: unknown })
      .confirmationRequired === true
  ) {
    return { outcome: "confirmation_required" };
  }

  if (
    typeof record._meta === "object" &&
    record._meta !== null &&
    "io.modelcontextprotocol/elicitation" in
      (record._meta as Record<string, unknown>)
  ) {
    return { outcome: "confirmation_required" };
  }

  if (record.isError === true) {
    const text = firstTextContent(result);
    if (/rate limit/i.test(text)) {
      return { outcome: "rate_limited", errorType: "RateLimitExceeded" };
    }
    if (/^Forbidden \(403\)/i.test(text) || /^Confirmation /i.test(text)) {
      return { outcome: "refused", errorType: "AccessOrConfirmationRefused" };
    }
    return { outcome: "tool_error", errorType: "ToolError" };
  }

  return { outcome: "ok" };
}

export function logStructuredToolCall(entry: StructuredToolLog): void {
  const line = JSON.stringify(entry);
  if (entry.result === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

/**
 * Instruments `server.registerTool` once per request-scoped `McpServer` so
 * every tool (including AppTools registered via `registerAppTool`) emits a
 * structured JSON log (`tool`, `userId`, `orgId`, `durationMs`, `result`,
 * `errorType`) and binds a root trace span for downstream DB, Queue, and
 * Workflow spans.
 */
export function instrumentMcpServerTools(
  server: McpServer,
  caller: Pick<TenantContext, "userId" | "orgId">,
): void {
  const originalRegisterTool = server.registerTool.bind(server);

  server.registerTool = ((
    name: string,
    config: unknown,
    cb: (...args: unknown[]) => Promise<unknown>,
  ) => {
    const wrappedCb = async (...cbArgs: unknown[]) => {
      const parent = getActiveTraceContext();
      const traceId = parent?.traceId ?? newTraceId();
      const spanId = newSpanId();
      const startedAt = Date.now();

      return runWithTraceContext({ traceId, spanId }, async () => {
        try {
          const result = await cb(...cbArgs);
          const classified = classifyToolResult(result);
          logStructuredToolCall({
            event: "mcp.tool.call",
            timestamp: new Date().toISOString(),
            traceId,
            tool: name,
            userId: caller.userId,
            orgId: caller.orgId,
            durationMs: Math.max(0, Date.now() - startedAt),
            result: classified.outcome,
            ...(classified.errorType ? { errorType: classified.errorType } : {}),
          });
          return result;
        } catch (error) {
          logStructuredToolCall({
            event: "mcp.tool.call",
            timestamp: new Date().toISOString(),
            traceId,
            tool: name,
            userId: caller.userId,
            orgId: caller.orgId,
            durationMs: Math.max(0, Date.now() - startedAt),
            result: "error",
            errorType: extractErrorType(error),
          });
          throw error;
        }
      });
    };

    return (
      originalRegisterTool as (
        n: string,
        c: unknown,
        fn: (...args: unknown[]) => Promise<unknown>,
      ) => unknown
    )(name, config, wrappedCb);
  }) as typeof server.registerTool;
}
