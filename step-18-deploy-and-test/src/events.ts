import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  getCompanyEventsStub,
  type CompanySubscriptionEntry,
} from "./company-events.js";
import { createTenantRouter, type TenantRouter } from "./db.js";
import { newSpanId, newTraceId, runWithTraceContext, withSpan } from "./observability.js";
import {
  DEACTIVATE_EVENT_SUBSCRIPTION_SQL,
  EVENT_DELIVERY_MODES,
  EVENT_TYPES,
  GET_EVENT_OUTBOX_SQL,
  GET_EVENT_SUBSCRIPTION_SQL,
  LIST_EVENT_SUBSCRIPTIONS_SQL,
  LIST_RECENT_EVENTS_SQL,
  MARK_EVENT_OUTBOX_FAILED_SQL,
  MARK_EVENT_OUTBOX_PUBLISHED_SQL,
  RECORD_EVENT_OUTBOX_ATTEMPT_SQL,
  SalesValidationError,
  UPSERT_EVENT_SUBSCRIPTION_SQL,
  type DomainEventPayload,
  type EventDeliveryMode,
  type EventOutboxRecord,
  type EventOutboxStatus,
  type EventSubscriptionRecord,
  type StockroomEventType,
} from "./sales.js";
import { redactSecrets } from "./security.js";
import {
  assertValidTenantEnvelope,
  canCreateCompanyOrders,
  getLiveMembership,
  getTenantRouting,
  hasScope,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant.js";

export const MCP_EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const EVENTS_QUEUE_NAME = "learn-mcp-step-18-events";
export const EVENTS_DLQ_NAME = "learn-mcp-step-18-events-dlq";
export const DEFAULT_RECENT_EVENTS_LIMIT = 20;
export const MAX_RECENT_EVENTS_LIMIT = 50;
export const DEFAULT_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;
const WEBHOOK_FETCH_TIMEOUT_MS = 8_000;

export class WebhookSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookSecurityError";
  }
}

export class TransientWebhookDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientWebhookDeliveryError";
  }
}

export interface EventQueueMessage {
  kind: "domain_event";
  eventId: string;
  eventType: StockroomEventType;
  payload: DomainEventPayload;
  createdAt: string;
  envelope: TenantEnvelope;
}

export interface EventsQueuePublishResult {
  enqueued: number;
  deferred: number;
  errors: string[];
}

export interface EventsQueueBatchSummary {
  acked: number;
  retried: number;
  delivered: number;
  skippedDuplicate: number;
  skippedRemovedUser: number;
  failedWebhooks: number;
}

export interface ListRecentEventsResult {
  companyId: string;
  companyName: string;
  count: number;
  eventTypeFilter: StockroomEventType | null;
  events: EventOutboxRecord[];
  note: string;
}

export interface SubscribeToEventsInput {
  deliveryMode: EventDeliveryMode;
  eventTypes: StockroomEventType[];
  webhookUrl?: string;
  subscriptionId?: string;
  active?: boolean;
}

const SubscribeParamsSchema = z.object({
  deliveryMode: z.enum(EVENT_DELIVERY_MODES),
  eventTypes: z.array(z.enum(EVENT_TYPES)).min(1).max(10),
  webhookUrl: z.string().trim().max(1024).optional(),
  subscriptionId: z.string().trim().min(1).max(128).optional(),
  active: z.boolean().optional(),
});

const UnsubscribeParamsSchema = z.object({
  subscriptionId: z.string().trim().min(1).max(128),
});

const PollEventsParamsSchema = z.object({
  eventType: z.enum(EVENT_TYPES).optional(),
  includeAcked: z.boolean().optional(),
  limit: z.number().int().min(1).max(MAX_RECENT_EVENTS_LIMIT).optional(),
});

const AckEventsParamsSchema = z.object({
  eventIds: z.array(z.string().trim().min(1).max(128)).min(1).max(50),
});

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

function isPrivateOrReservedIpv4Octets(octets: readonly number[]): boolean {
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast & reserved 224.0.0.0/4+
  return false;
}

function parseIpv4Literal(host: string): number[] | null {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return null;
  }
  const parts = host.split(".");
  // Reject leading-zero octal ambiguity (e.g., 0177.0.0.1).
  if (parts.some((p) => p.length > 1 && p.startsWith("0"))) {
    return [-1, -1, -1, -1];
  }
  return parts.map((p) => Number(p));
}

function isBlockedIpv6Literal(rawHost: string): boolean {
  const unbracketed =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  const withoutZone = unbracketed.split("%")[0] ?? "";
  const lower = withoutZone.toLowerCase();

  if (!lower.includes(":")) {
    return false;
  }
  if (lower === "::" || lower === "::1" || lower === "0:0:0:0:0:0:0:1" || lower === "0:0:0:0:0:0:0:0") {
    return true;
  }

  // IPv4-mapped IPv6 (e.g., ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (lower.startsWith("::ffff:")) {
    const rest = lower.slice("::ffff:".length);
    const ipv4 = parseIpv4Literal(rest);
    if (ipv4) {
      return isPrivateOrReservedIpv4Octets(ipv4);
    }
    const hexGroups = rest.split(":");
    if (hexGroups.length === 2) {
      const hi = Number.parseInt(hexGroups[0]!, 16);
      const lo = Number.parseInt(hexGroups[1]!, 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isPrivateOrReservedIpv4Octets([
          (hi >> 8) & 0xff,
          hi & 0xff,
          (lo >> 8) & 0xff,
          lo & 0xff,
        ]);
      }
    }
    return true;
  }

  const firstGroup = lower.split(":")[0] ?? "";
  if (firstGroup) {
    const firstWord = Number.parseInt(firstGroup, 16);
    if (Number.isFinite(firstWord)) {
      if ((firstWord & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((firstWord & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((firstWord & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    }
  }

  // Reject compressed zero forms like 0:0::1.
  if (/^(?:0+:)+:?(?:0+:)*(?:0+|1)?$/.test(lower)) {
    return true;
  }

  return false;
}

/**
 * Validates an outbound webhook URL for SSRF safety. Must be invoked BOTH
 * when registering a subscription AND immediately before every webhook fetch
 * so DNS/host tricks or stored bad URLs can never reach internal services.
 */
export function validateWebhookUrlForDelivery(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new WebhookSecurityError("webhookUrl is required for webhook delivery.");
  }
  if (trimmed.length > 1024) {
    throw new WebhookSecurityError("webhookUrl cannot exceed 1024 characters.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebhookSecurityError("webhookUrl must be a valid absolute URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new WebhookSecurityError(
      "Webhook URLs must use https:// (plain http:// is blocked).",
    );
  }

  if (parsed.username || parsed.password) {
    throw new WebhookSecurityError(
      "Webhook URLs must not embed username or password credentials.",
    );
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) {
    throw new WebhookSecurityError("Webhook URL must include a public hostname.");
  }

  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain")
  ) {
    throw new WebhookSecurityError(
      `Webhook host "${host}" is blocked (private or local hostnames are forbidden).`,
    );
  }

  // Reject single-integer or hex IPv4 encodings (e.g., 2130706433, 0x7f000001).
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(host)) {
    throw new WebhookSecurityError(
      `Webhook host "${host}" uses an obfuscated numeric IP address and is blocked.`,
    );
  }

  const ipv4Octets = parseIpv4Literal(host);
  if (ipv4Octets) {
    if (isPrivateOrReservedIpv4Octets(ipv4Octets)) {
      throw new WebhookSecurityError(
        `Webhook IPv4 address "${host}" is in a private, loopback, or reserved range.`,
      );
    }
  } else if (host.includes(":") || host.startsWith("[")) {
    if (isBlockedIpv6Literal(host)) {
      throw new WebhookSecurityError(
        `Webhook IPv6 address "${host}" is in a private, loopback, or reserved range.`,
      );
    }
  } else if (!host.includes(".")) {
    throw new WebhookSecurityError(
      `Webhook host "${host}" must be a fully qualified public domain name.`,
    );
  }

  return parsed;
}

function bytesToHex(bytes: ArrayBuffer): string {
  const arr = new Uint8Array(bytes);
  let out = "";
  for (const b of arr) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signWebhookPayload(
  secret: string,
  timestampSeconds: number,
  bodyJson: string,
): Promise<{ timestamp: string; v1: string; signatureHeader: string }> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedInput = `${timestampSeconds}.${bodyJson}`;
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(signedInput));
  const v1 = bytesToHex(mac);
  return {
    timestamp: String(timestampSeconds),
    v1,
    signatureHeader: `t=${timestampSeconds},v1=${v1}`,
  };
}

export async function verifyWebhookSignature(
  secret: string,
  signatureHeader: string,
  bodyJson: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = DEFAULT_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS,
): Promise<{ valid: boolean; reason?: string }> {
  const parts = new Map<string, string>();
  for (const segment of signatureHeader.split(",")) {
    const idx = segment.indexOf("=");
    if (idx <= 0) continue;
    parts.set(segment.slice(0, idx).trim(), segment.slice(idx + 1).trim());
  }

  const tsRaw = parts.get("t");
  const v1 = parts.get("v1")?.toLowerCase();
  if (!tsRaw || !v1 || !/^\d+$/.test(tsRaw)) {
    return { valid: false, reason: "Missing or malformed signature timestamp." };
  }

  const ts = Number(tsRaw);
  if (Math.abs(nowSeconds - ts) > toleranceSeconds) {
    return { valid: false, reason: "Webhook timestamp outside replay tolerance window." };
  }

  const expected = await signWebhookPayload(secret, ts, bodyJson);
  if (!timingSafeHexEqual(v1, expected.v1)) {
    return { valid: false, reason: "HMAC signature mismatch." };
  }

  return { valid: true };
}

function normalizeOutboxRow(
  orgId: string,
  row: {
    event_id: string;
    event_type: string;
    payload: unknown;
    actor_user_id: string;
    request_id: string;
    status: string;
    attempts: number | string;
    last_error: string | null;
    dedup_key: string | null;
    created_at: string | Date;
    published_at: string | Date | null;
  },
): EventOutboxRecord {
  const payload =
    typeof row.payload === "string"
      ? (JSON.parse(row.payload) as DomainEventPayload)
      : (row.payload as DomainEventPayload);
  return {
    companyId: orgId,
    eventId: String(row.event_id),
    eventType: String(row.event_type) as StockroomEventType,
    payload,
    actorUserId: String(row.actor_user_id),
    requestId: String(row.request_id),
    status: String(row.status) as EventOutboxStatus,
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error ? String(row.last_error) : null,
    dedupKey: row.dedup_key ? String(row.dedup_key) : null,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
    publishedAt:
      row.published_at instanceof Date
        ? row.published_at.toISOString()
        : row.published_at
          ? String(row.published_at)
          : null,
  };
}

function normalizeSubscriptionRow(
  orgId: string,
  row: {
    subscription_id: string;
    subscriber_user_id: string;
    delivery_mode: string;
    event_types: string[] | string;
    webhook_url: string | null;
    active: boolean;
    created_at: string | Date;
    updated_at: string | Date;
  },
): EventSubscriptionRecord {
  const eventTypes = Array.isArray(row.event_types)
    ? (row.event_types.map(String) as StockroomEventType[])
    : (JSON.parse(String(row.event_types)) as StockroomEventType[]);
  return {
    companyId: orgId,
    subscriptionId: String(row.subscription_id),
    subscriberUserId: String(row.subscriber_user_id),
    deliveryMode: String(row.delivery_mode) as EventDeliveryMode,
    eventTypes,
    webhookUrl: row.webhook_url ? String(row.webhook_url) : null,
    active: Boolean(row.active),
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };
}

/**
 * Publishes committed outbox events to `EVENTS_QUEUE` using the verified
 * `TenantEnvelope`. If the queue is transiently unavailable, the outbox rows
 * stay `pending` in Neon rather than rolling back the committed order.
 */
export async function publishOutboxEventsToQueue(
  workerEnv: Env,
  caller: Pick<TenantContext, "orgId" | "userId">,
  outboxEvents: readonly EventOutboxRecord[],
): Promise<EventsQueuePublishResult> {
  if (outboxEvents.length === 0) {
    return { enqueued: 0, deferred: 0, errors: [] };
  }

  const queue = workerEnv.EVENTS_QUEUE;
  if (!queue) {
    return {
      enqueued: 0,
      deferred: outboxEvents.length,
      errors: ["EVENTS_QUEUE binding is not configured."],
    };
  }

  const messages = outboxEvents.map((evt) => {
    const envelope = assertValidTenantEnvelope({
      orgId: evt.companyId,
      userId: caller.userId,
      requestId: evt.requestId,
    });
    const body: EventQueueMessage = {
      kind: "domain_event",
      eventId: evt.eventId,
      eventType: evt.eventType,
      payload: evt.payload,
      createdAt: evt.createdAt,
      envelope,
    };
    return { body };
  });

  try {
    await withSpan(
      "queue.send",
      {
        queue: EVENTS_QUEUE_NAME,
        orgId: caller.orgId,
        eventCount: messages.length,
      },
      () => queue.sendBatch(messages),
    );
    return { enqueued: messages.length, deferred: 0, errors: [] };
  } catch (error) {
    return {
      enqueued: 0,
      deferred: messages.length,
      errors: [error instanceof Error ? error.message : String(error)],
    };
  }
}

export async function listRecentEvents(
  salesDb: TenantRouter,
  caller: TenantContext,
  options?: {
    eventType?: StockroomEventType;
    limit?: number;
  },
): Promise<ListRecentEventsResult> {
  const limit = Math.max(
    1,
    Math.min(
      Math.trunc(options?.limit ?? DEFAULT_RECENT_EVENTS_LIMIT),
      MAX_RECENT_EVENTS_LIMIT,
    ),
  );
  const eventTypeFilter = options?.eventType ?? null;

  const rows = await salesDb.forTenant(caller, (tx) =>
    tx.query<{
      event_id: string;
      event_type: string;
      payload: unknown;
      actor_user_id: string;
      request_id: string;
      status: string;
      attempts: number | string;
      last_error: string | null;
      dedup_key: string | null;
      created_at: string | Date;
      published_at: string | Date | null;
    }>(LIST_RECENT_EVENTS_SQL, [caller.orgId, eventTypeFilter, limit]),
  );

  const events = rows.map((row) => normalizeOutboxRow(caller.orgId, row));
  return {
    companyId: caller.orgId,
    companyName: caller.orgName,
    count: events.length,
    eventTypeFilter,
    events,
    note:
      events.length === 0
        ? `No recent events recorded yet for ${caller.orgName}. Create an order with create_order to emit order.created (and sales.threshold_reached when monthly non-cancelled sales cross your company threshold).`
        : "Use eventId to deduplicate retries. On sales.threshold_reached, you can run generate_sales_report or inspect SalesChart/OrdersTable.",
  };
}

export async function subscribeToEvents(
  salesDb: TenantRouter,
  workerEnv: Env,
  caller: TenantContext,
  input: SubscribeToEventsInput,
): Promise<EventSubscriptionRecord> {
  const dedupTypes = [...new Set(input.eventTypes)];
  if (dedupTypes.length === 0) {
    throw new SalesValidationError("At least one eventType is required.");
  }

  let validatedWebhookUrl: string | null = null;
  if (input.deliveryMode === "webhook") {
    if (!input.webhookUrl) {
      throw new SalesValidationError(
        "webhookUrl is required when deliveryMode is 'webhook'.",
      );
    }
    try {
      validatedWebhookUrl = validateWebhookUrlForDelivery(
        input.webhookUrl,
      ).toString();
    } catch (error) {
      throw new SalesValidationError(
        error instanceof Error ? error.message : String(error),
      );
    }
  } else if (input.webhookUrl) {
    throw new SalesValidationError(
      `webhookUrl is only allowed when deliveryMode is 'webhook' (got '${input.deliveryMode}').`,
    );
  }

  const subscriptionId =
    input.subscriptionId?.trim() ||
    `sub_${crypto.randomUUID().replace(/-/g, "")}`;
  const active = input.active ?? true;

  const savedRows = await salesDb.forTenant(caller, (tx) =>
    tx.query<{
      subscription_id: string;
      subscriber_user_id: string;
      delivery_mode: string;
      event_types: string[] | string;
      webhook_url: string | null;
      active: boolean;
      created_at: string | Date;
      updated_at: string | Date;
    }>(UPSERT_EVENT_SUBSCRIPTION_SQL, [
      caller.orgId,
      subscriptionId,
      caller.userId,
      input.deliveryMode,
      JSON.stringify(dedupTypes),
      validatedWebhookUrl,
      active,
    ]),
  );

  const savedRow = savedRows[0];
  if (!savedRow) {
    throw new Error("Failed to save event subscription in Neon.");
  }
  const subscription = normalizeSubscriptionRow(caller.orgId, savedRow);

  if (workerEnv.COMPANY_EVENTS) {
    const stub = getCompanyEventsStub(workerEnv, caller.orgId);
    await stub.upsertSubscription({
      companyId: caller.orgId,
      subscriptionId: subscription.subscriptionId,
      subscriberUserId: subscription.subscriberUserId,
      deliveryMode: subscription.deliveryMode,
      eventTypes: subscription.eventTypes,
      webhookUrl: subscription.webhookUrl,
      active: subscription.active,
    });
  }

  return subscription;
}

export async function listEventSubscriptions(
  salesDb: TenantRouter,
  caller: TenantContext,
  options?: {
    mineOnly?: boolean;
    activeOnly?: boolean;
    limit?: number;
  },
): Promise<{
  companyId: string;
  companyName: string;
  count: number;
  subscriptions: EventSubscriptionRecord[];
}> {
  const limit = Math.max(1, Math.min(Math.trunc(options?.limit ?? 25), 50));
  const userFilter = options?.mineOnly ? caller.userId : null;
  const activeFilter = options?.activeOnly ? true : null;

  const rows = await salesDb.forTenant(caller, (tx) =>
    tx.query<{
      subscription_id: string;
      subscriber_user_id: string;
      delivery_mode: string;
      event_types: string[] | string;
      webhook_url: string | null;
      active: boolean;
      created_at: string | Date;
      updated_at: string | Date;
    }>(LIST_EVENT_SUBSCRIPTIONS_SQL, [
      caller.orgId,
      userFilter,
      activeFilter,
      limit,
    ]),
  );

  const subscriptions = rows.map((row) =>
    normalizeSubscriptionRow(caller.orgId, row),
  );
  return {
    companyId: caller.orgId,
    companyName: caller.orgName,
    count: subscriptions.length,
    subscriptions,
  };
}

export async function deactivateEventSubscription(
  salesDb: TenantRouter,
  workerEnv: Env,
  caller: TenantContext,
  subscriptionId: string,
): Promise<EventSubscriptionRecord> {
  const cleanId = subscriptionId.trim();
  const existingRows = await salesDb.forTenant(caller, (tx) =>
    tx.query<{
      subscription_id: string;
      subscriber_user_id: string;
      delivery_mode: string;
      event_types: string[] | string;
      webhook_url: string | null;
      active: boolean;
      created_at: string | Date;
      updated_at: string | Date;
    }>(GET_EVENT_SUBSCRIPTION_SQL, [caller.orgId, cleanId]),
  );
  const existing = existingRows[0];
  if (!existing) {
    throw new SalesValidationError(
      `Subscription "${cleanId}" was not found for your company.`,
    );
  }
  if (
    String(existing.subscriber_user_id) !== caller.userId &&
    caller.role !== "admin" &&
    caller.role !== "owner"
  ) {
    throw new SalesValidationError(
      `Forbidden: only the subscriber or a company admin may deactivate subscription "${cleanId}".`,
    );
  }

  const updatedRows = await salesDb.forTenant(caller, (tx) =>
    tx.query<{
      subscription_id: string;
      subscriber_user_id: string;
      delivery_mode: string;
      event_types: string[] | string;
      webhook_url: string | null;
      active: boolean;
      created_at: string | Date;
      updated_at: string | Date;
    }>(DEACTIVATE_EVENT_SUBSCRIPTION_SQL, [caller.orgId, cleanId]),
  );
  const updated = normalizeSubscriptionRow(
    caller.orgId,
    updatedRows[0] ?? existing,
  );

  if (workerEnv.COMPANY_EVENTS) {
    const stub = getCompanyEventsStub(workerEnv, caller.orgId);
    await stub.deactivateSubscription(cleanId);
  }

  return updated;
}

export async function deliverWebhookEvent(
  event: {
    companyId: string;
    eventId: string;
    eventType: StockroomEventType;
    payload: DomainEventPayload;
    createdAt: string;
  },
  subscription: {
    companyId: string;
    subscriptionId: string;
    webhookUrl: string;
  },
  workerEnv: Pick<Env, "WEBHOOK_SIGNING_SECRET">,
  fetcher: typeof fetch = fetch,
): Promise<{ status: number; signed: boolean }> {
  // Defence-in-depth tenant isolation check at delivery time (Q12).
  if (event.companyId !== subscription.companyId) {
    throw new WebhookSecurityError(
      `Refused cross-tenant delivery: event org "${event.companyId}" does not match subscriber org "${subscription.companyId}".`,
    );
  }

  // Re-validate webhook URL at every delivery (Q15).
  const validatedUrl = validateWebhookUrlForDelivery(subscription.webhookUrl);

  const bodyJson = JSON.stringify({
    eventId: event.eventId,
    eventType: event.eventType,
    companyId: event.companyId,
    createdAt: event.createdAt,
    payload: event.payload,
  });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Stockroom-Event-Id": event.eventId,
    "X-Stockroom-Event-Type": event.eventType,
  };

  let signed = false;
  const signingSecret = workerEnv.WEBHOOK_SIGNING_SECRET?.trim();
  if (signingSecret) {
    const ts = Math.floor(Date.now() / 1000);
    const sig = await signWebhookPayload(signingSecret, ts, bodyJson);
    headers["X-Stockroom-Timestamp"] = sig.timestamp;
    headers["X-Stockroom-Signature"] = sig.signatureHeader;
    signed = true;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBHOOK_FETCH_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetcher(validatedUrl.toString(), {
      method: "POST",
      headers,
      body: bodyJson,
      redirect: "manual",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (response.status >= 300 && response.status < 400) {
    throw new WebhookSecurityError(
      `Webhook delivery blocked: target returned HTTP ${response.status} redirect (redirects are never followed).`,
    );
  }

  if (response.status >= 500) {
    throw new TransientWebhookDeliveryError(
      `Webhook endpoint returned HTTP ${response.status}.`,
    );
  }

  if (!response.ok) {
    throw new WebhookSecurityError(
      `Webhook endpoint rejected delivery with HTTP ${response.status}.`,
    );
  }

  return { status: response.status, signed };
}

function parseEventQueueMessage(rawBody: unknown): EventQueueMessage | null {
  if (!rawBody || typeof rawBody !== "object") {
    return null;
  }
  const msg = rawBody as Partial<EventQueueMessage>;
  if (
    msg.kind !== "domain_event" ||
    typeof msg.eventId !== "string" ||
    typeof msg.eventType !== "string" ||
    !EVENT_TYPES.includes(msg.eventType as StockroomEventType) ||
    !msg.payload ||
    typeof msg.payload !== "object" ||
    typeof msg.createdAt !== "string" ||
    !msg.envelope
  ) {
    return null;
  }
  return {
    kind: "domain_event",
    eventId: msg.eventId,
    eventType: msg.eventType as StockroomEventType,
    payload: msg.payload,
    createdAt: msg.createdAt,
    envelope: assertValidTenantEnvelope(msg.envelope),
  };
}

/**
 * Queue consumer for `learn-mcp-step-18-events`:
 * 1. Validates TenantEnvelope and loads the outbox row in `forTenant`.
 * 2. Deduplicates using both Neon outbox status and the `CompanyEvents` DO.
 * 3. Re-checks live D1 membership for every subscriber before delivering.
 * 4. Enforces delivery-time company match + HTTPS/no-private-IP/no-redirect
 *    webhook validation + optional HMAC signature.
 */
export async function handleEventsQueueBatch(
  batch: MessageBatch<unknown>,
  workerEnv: Env,
  fetcher: typeof fetch = fetch,
): Promise<EventsQueueBatchSummary> {
  return withSpan(
    "queue.consume",
    { queue: EVENTS_QUEUE_NAME, messageCount: batch.messages.length },
    async () => handleEventsQueueBatchInner(batch, workerEnv, fetcher),
  );
}

async function handleEventsQueueBatchInner(
  batch: MessageBatch<unknown>,
  workerEnv: Env,
  fetcher: typeof fetch = fetch,
): Promise<EventsQueueBatchSummary> {
  const salesDb = createTenantRouter(workerEnv);
  const summary: EventsQueueBatchSummary = {
    acked: 0,
    retried: 0,
    delivered: 0,
    skippedDuplicate: 0,
    skippedRemovedUser: 0,
    failedWebhooks: 0,
  };

  for (const message of batch.messages) {
    let parsed: EventQueueMessage | null = null;
    try {
      parsed = parseEventQueueMessage(message.body);
    } catch {
      parsed = null;
    }

    if (!parsed) {
      message.ack();
      summary.acked += 1;
      continue;
    }

    try {
      const routing = await getTenantRouting(
        workerEnv.AUTH_DB,
        parsed.envelope.orgId,
      );
      const envelopeCaller: TenantContext = {
        userId: parsed.envelope.userId,
        orgId: parsed.envelope.orgId,
        orgName: parsed.envelope.orgId,
        role: "member",
        tier: routing.tier,
        databaseBinding: routing.databaseBinding,
        email: "",
        name: "",
        scopes: ["sales:read", "sales:write"],
      };

      const outboxRows = await salesDb.forTenant(envelopeCaller, (tx) =>
        tx.query<{
          event_id: string;
          event_type: string;
          payload: unknown;
          actor_user_id: string;
          request_id: string;
          status: string;
          attempts: number | string;
          last_error: string | null;
          dedup_key: string | null;
          created_at: string | Date;
          published_at: string | Date | null;
        }>(GET_EVENT_OUTBOX_SQL, [parsed.envelope.orgId, parsed.eventId]),
      );

      const outboxRow = outboxRows[0];
      if (!outboxRow) {
        // Missing or rolled-back outbox row: ack so phantom messages don't loop.
        message.ack();
        summary.acked += 1;
        continue;
      }

      if (String(outboxRow.status) === "published") {
        message.ack();
        summary.acked += 1;
        summary.skippedDuplicate += 1;
        continue;
      }

      const stub = getCompanyEventsStub(workerEnv, parsed.envelope.orgId);
      const fanout = await stub.recordAndFanoutEvent({
        companyId: parsed.envelope.orgId,
        eventId: parsed.eventId,
        eventType: parsed.eventType,
        payload: parsed.payload,
        actorUserId: parsed.envelope.userId,
        requestId: parsed.envelope.requestId,
        createdAt: parsed.createdAt,
      });

      if (fanout.duplicate) {
        await salesDb.forTenant(envelopeCaller, (tx) =>
          tx.query(MARK_EVENT_OUTBOX_PUBLISHED_SQL, [
            parsed.envelope.orgId,
            parsed.eventId,
          ]),
        );
        message.ack();
        summary.acked += 1;
        summary.skippedDuplicate += 1;
        continue;
      }

      // Cross-check active subscriptions from Neon as well so subscriptions
      // written directly in Neon are also honoured even if DO was reset.
      const dbSubRows = await salesDb.forTenant(envelopeCaller, (tx) =>
        tx.query<{
          subscription_id: string;
          subscriber_user_id: string;
          delivery_mode: string;
          event_types: string[] | string;
          webhook_url: string | null;
          active: boolean;
          created_at: string | Date;
          updated_at: string | Date;
        }>(LIST_EVENT_SUBSCRIPTIONS_SQL, [parsed.envelope.orgId, null, true, 50]),
      );

      const mergedSubs = new Map<string, CompanySubscriptionEntry>();
      for (const sub of fanout.matchingSubscriptions) {
        mergedSubs.set(sub.subscriptionId, sub);
      }
      for (const row of dbSubRows) {
        const sub = normalizeSubscriptionRow(parsed.envelope.orgId, row);
        if (sub.active && sub.eventTypes.includes(parsed.eventType)) {
          mergedSubs.set(sub.subscriptionId, sub);
        }
      }

      let transientError: Error | null = null;
      const permanentErrors: string[] = [];
      let deliveredForMessage = 0;

      for (const sub of mergedSubs.values()) {
        if (sub.companyId !== parsed.envelope.orgId) {
          permanentErrors.push(
            `Skipped subscription ${sub.subscriptionId}: company mismatch.`,
          );
          continue;
        }

        const liveMember = await getLiveMembership(
          workerEnv.AUTH_DB,
          parsed.envelope.orgId,
          sub.subscriberUserId,
        );
        if (!liveMember || !canCreateCompanyOrders(liveMember.role)) {
          summary.skippedRemovedUser += 1;
          await stub.deactivateSubscription(sub.subscriptionId);
          await salesDb.forTenant(envelopeCaller, (tx) =>
            tx.query(DEACTIVATE_EVENT_SUBSCRIPTION_SQL, [
              parsed.envelope.orgId,
              sub.subscriptionId,
            ]),
          );
          continue;
        }

        if (sub.deliveryMode === "webhook") {
          if (!sub.webhookUrl) {
            summary.failedWebhooks += 1;
            permanentErrors.push(
              `Subscription ${sub.subscriptionId} is missing webhookUrl.`,
            );
            continue;
          }
          try {
            await deliverWebhookEvent(
              {
                companyId: parsed.envelope.orgId,
                eventId: parsed.eventId,
                eventType: parsed.eventType,
                payload: parsed.payload,
                createdAt: parsed.createdAt,
              },
              {
                companyId: sub.companyId,
                subscriptionId: sub.subscriptionId,
                webhookUrl: sub.webhookUrl,
              },
              workerEnv,
              fetcher,
            );
            summary.delivered += 1;
            deliveredForMessage += 1;
          } catch (err) {
            summary.failedWebhooks += 1;
            if (err instanceof TransientWebhookDeliveryError) {
              transientError = err;
            } else if (err instanceof WebhookSecurityError) {
              permanentErrors.push(err.message);
            } else {
              transientError =
                err instanceof Error ? err : new Error(String(err));
            }
          }
        } else {
          // `poll` and `push` events are recorded in CompanyEvents DO & Neon.
          summary.delivered += 1;
          deliveredForMessage += 1;
        }
      }

      if (transientError) {
        await salesDb.forTenant(envelopeCaller, (tx) =>
          tx.query(RECORD_EVENT_OUTBOX_ATTEMPT_SQL, [
            parsed.envelope.orgId,
            parsed.eventId,
            redactSecrets(transientError!.message).slice(0, 300),
          ]),
        );
        message.retry({ delaySeconds: 5 });
        summary.retried += 1;
        continue;
      }

      if (permanentErrors.length > 0 && deliveredForMessage === 0) {
        await salesDb.forTenant(envelopeCaller, (tx) =>
          tx.query(MARK_EVENT_OUTBOX_FAILED_SQL, [
            parsed.envelope.orgId,
            parsed.eventId,
            redactSecrets(permanentErrors.join("; ")).slice(0, 300),
          ]),
        );
      } else {
        await salesDb.forTenant(envelopeCaller, (tx) =>
          tx.query(MARK_EVENT_OUTBOX_PUBLISHED_SQL, [
            parsed.envelope.orgId,
            parsed.eventId,
          ]),
        );
      }

      message.ack();
      summary.acked += 1;
    } catch {
      message.retry({ delaySeconds: 5 });
      summary.retried += 1;
    }
  }

  return summary;
}

export async function handleEventsDlqBatch(
  batch: MessageBatch<unknown>,
  workerEnv: Env,
): Promise<EventsQueueBatchSummary> {
  const salesDb = createTenantRouter(workerEnv);
  const summary: EventsQueueBatchSummary = {
    acked: 0,
    retried: 0,
    delivered: 0,
    skippedDuplicate: 0,
    skippedRemovedUser: 0,
    failedWebhooks: 0,
  };

  for (const message of batch.messages) {
    let parsed: EventQueueMessage | null = null;
    try {
      parsed = parseEventQueueMessage(message.body);
    } catch {
      parsed = null;
    }

    if (parsed) {
      try {
        const routing = await getTenantRouting(
          workerEnv.AUTH_DB,
          parsed.envelope.orgId,
        );
        const envelopeCaller: TenantContext = {
          userId: parsed.envelope.userId,
          orgId: parsed.envelope.orgId,
          orgName: parsed.envelope.orgId,
          role: "member",
          tier: routing.tier,
          databaseBinding: routing.databaseBinding,
          email: "",
          name: "",
          scopes: ["sales:read", "sales:write"],
        };
        await salesDb.forTenant(envelopeCaller, (tx) =>
          tx.query(MARK_EVENT_OUTBOX_FAILED_SQL, [
            parsed!.envelope.orgId,
            parsed!.eventId,
            "Exhausted event queue delivery retries in DLQ.",
          ]),
        );
      } catch {
        // Best-effort DLQ failure recording.
      }
    }

    message.ack();
    summary.acked += 1;
  }

  return summary;
}

/**
 * Registers the `io.modelcontextprotocol/events` extension capabilities and
 * JSON-RPC handlers (`events/subscribe`, `events/unsubscribe`, `events/poll`,
 * `events/ack`) on the per-request `McpServer`.
 */
export function registerStockroomEvents(
  server: McpServer,
  salesDb: TenantRouter,
  workerEnv: Env,
  caller: TenantContext,
): void {
  server.server.registerCapabilities({
    extensions: {
      [MCP_EVENTS_EXTENSION_ID]: {
        subscribe: {},
        poll: {},
        push: {},
        webhook: {},
      },
    },
  });

  server.server.setRequestHandler(
    "events/subscribe",
    { params: SubscribeParamsSchema },
    async (params) => {
      if (!hasScope(caller, "sales:write")) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          'Forbidden (403): Missing required OAuth scope "sales:write".',
        );
      }
      if (!canCreateCompanyOrders(caller.role)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          `Forbidden (403): Active company member or admin role required in "${caller.orgName}".`,
        );
      }
      if (!canCreateCompanyOrders(caller.role)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          `Forbidden (403): Active company member or admin role required in "${caller.orgName}".`,
        );
      }

      try {
        const subscription = await subscribeToEvents(
          salesDb,
          workerEnv,
          caller,
          {
            deliveryMode: params.deliveryMode,
            eventTypes: params.eventTypes,
            webhookUrl: params.webhookUrl,
            subscriptionId: params.subscriptionId,
            active: params.active,
          },
        );
        return {
          subscription,
        };
      } catch (error) {
        if (error instanceof SalesValidationError) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
        }
        throw error;
      }
    },
  );

  server.server.setRequestHandler(
    "events/unsubscribe",
    { params: UnsubscribeParamsSchema },
    async (params) => {
      if (!hasScope(caller, "sales:write")) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          'Forbidden (403): Missing required OAuth scope "sales:write".',
        );
      }
      if (!canCreateCompanyOrders(caller.role)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          `Forbidden (403): Active company member or admin role required in "${caller.orgName}".`,
        );
      }
      try {
        const subscription = await deactivateEventSubscription(
          salesDb,
          workerEnv,
          caller,
          params.subscriptionId,
        );
        return {
          subscription,
        };
      } catch (error) {
        if (error instanceof SalesValidationError) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
        }
        throw error;
      }
    },
  );

  server.server.setRequestHandler(
    "events/poll",
    { params: PollEventsParamsSchema },
    async (params) => {
      if (!hasScope(caller, "sales:read")) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          'Forbidden (403): Missing required OAuth scope "sales:read".',
        );
      }

      if (workerEnv.COMPANY_EVENTS) {
        const stub = getCompanyEventsStub(workerEnv, caller.orgId);
        const doEvents = await stub.pollEventsForUser(caller.userId, {
          eventType: params.eventType,
          includeAcked: params.includeAcked,
          limit: params.limit,
        });
        return {
          companyId: caller.orgId,
          companyName: caller.orgName,
          events: doEvents,
        };
      }

      const recent = await listRecentEvents(salesDb, caller, {
        eventType: params.eventType,
        limit: params.limit,
      });
      return {
        companyId: caller.orgId,
        companyName: caller.orgName,
        events: recent.events,
      };
    },
  );

  server.server.setRequestHandler(
    "events/ack",
    { params: AckEventsParamsSchema },
    async (params) => {
      if (!hasScope(caller, "sales:read")) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          'Forbidden (403): Missing required OAuth scope "sales:read".',
        );
      }
      if (!workerEnv.COMPANY_EVENTS) {
        return { ackedCount: 0 };
      }
      const stub = getCompanyEventsStub(workerEnv, caller.orgId);
      const ackResult = await stub.ackEventsForUser(
        caller.userId,
        params.eventIds,
      );
      return { ackedCount: ackResult.ackedCount };
    },
  );
}
