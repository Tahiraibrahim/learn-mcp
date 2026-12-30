import { DurableObject } from "cloudflare:workers";
import type { CreateOrderLineInput, CreateOrderStatus } from "./sales.js";
import { tenantObjectName, type TenantContext } from "./tenant.js";

export const MAX_WRITES_PER_MINUTE = 20;
export const MAX_READS_PER_MINUTE = 120;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_ITEMS = 50;
export const MAX_DRAFT_ITEM_QUANTITY = 10_000;

export interface DraftOrderState {
  draftId: string;
  customerId: string | null;
  orderDate: string | null;
  status: CreateOrderStatus;
  items: CreateOrderLineInput[];
  updatedAt: string;
  expiresAt: string;
}

export interface AddToDraftInput {
  customerId?: string;
  orderDate?: string;
  status?: CreateOrderStatus;
  items?: CreateOrderLineInput[];
}

export interface RateLimitCheckResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  count: number;
  retryAfterSeconds: number;
  resetAt: string;
}

interface DraftRow {
  [key: string]: SqlStorageValue;
  draft_id: string;
  customer_id: string | null;
  order_date: string | null;
  status: string;
  items_json: string;
  updated_at: number;
}

interface RateLimitStatsRow {
  [key: string]: SqlStorageValue;
  cnt: number;
  oldest_ts: number | null;
}

/**
 * Per-user strongly consistent Durable Object holding:
 * 1. A multi-turn draft order with a 24-hour inactivity cleanup alarm.
 * 2. A sliding 60-second write rate-limit window (max 20 write calls/min).
 *
 * Named exclusively from `tenantObjectName(caller)` (`org:<orgId>:user:<userId>`)
 * so users across different companies never share an object.
 */
export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft_order (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        draft_id TEXT NOT NULL,
        customer_id TEXT,
        order_date TEXT,
        status TEXT NOT NULL DEFAULT 'processing',
        items_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS write_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_write_events_ts
        ON write_events (ts);

      CREATE TABLE IF NOT EXISTS read_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_read_events_ts
        ON read_events (ts);
    `);
  }

  /**
   * Atomically checks and records a write-tool call inside a 60-second sliding
   * window. Uses `transactionSync` inside the single-threaded SQLite DO so
   * truly simultaneous calls cannot slip past the 20/min cap.
   */
  async checkWriteRateLimit(
    nowMs = Date.now(),
  ): Promise<RateLimitCheckResult> {
    return this.checkWindowRateLimit(
      "write_events",
      MAX_WRITES_PER_MINUTE,
      nowMs,
    );
  }

  /**
   * Atomically checks and records a read/search/status tool call inside a
   * 60-second sliding window so read endpoints are also protected against
   * per-user abuse.
   */
  async checkReadRateLimit(
    nowMs = Date.now(),
    limit = MAX_READS_PER_MINUTE,
  ): Promise<RateLimitCheckResult> {
    return this.checkWindowRateLimit("read_events", limit, nowMs);
  }

  private async checkWindowRateLimit(
    table: "write_events" | "read_events",
    limit: number,
    nowMs: number,
  ): Promise<RateLimitCheckResult> {
    return this.ctx.storage.transactionSync(() => {
      const cutoff = nowMs - RATE_LIMIT_WINDOW_MS;
      this.ctx.storage.sql.exec(
        `DELETE FROM ${table} WHERE ts <= ?`,
        cutoff,
      );

      const stats = this.ctx.storage.sql
        .exec<RateLimitStatsRow>(
          `SELECT COUNT(*) AS cnt, MIN(ts) AS oldest_ts FROM ${table}`,
        )
        .one();

      const currentCount = Number(stats.cnt ?? 0);
      const oldestTs =
        stats.oldest_ts === null ? nowMs : Number(stats.oldest_ts);

      if (currentCount >= limit) {
        const resetMs = oldestTs + RATE_LIMIT_WINDOW_MS;
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((resetMs - nowMs) / 1000),
        );
        return {
          allowed: false,
          limit,
          remaining: 0,
          count: currentCount,
          retryAfterSeconds,
          resetAt: new Date(resetMs).toISOString(),
        };
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO ${table} (ts) VALUES (?)`,
        nowMs,
      );
      const updatedCount = currentCount + 1;
      const resetMs =
        (stats.oldest_ts === null ? nowMs : oldestTs) + RATE_LIMIT_WINDOW_MS;

      return {
        allowed: true,
        limit,
        remaining: Math.max(0, limit - updatedCount),
        count: updatedCount,
        retryAfterSeconds: 0,
        resetAt: new Date(resetMs).toISOString(),
      };
    });
  }

  /**
   * Returns the active draft order from SQLite, or `null` if none exists or
   * if the draft has already passed its 24-hour TTL.
   */
  async getDraft(nowMs = Date.now()): Promise<DraftOrderState | null> {
    const row = this.ctx.storage.sql
      .exec<DraftRow>(
        "SELECT draft_id, customer_id, order_date, status, items_json, updated_at FROM draft_order WHERE id = 1",
      )
      .toArray()[0];

    if (!row) {
      return null;
    }

    const updatedAtMs = Number(row.updated_at);
    if (nowMs - updatedAtMs >= DRAFT_TTL_MS) {
      this.ctx.storage.sql.exec("DELETE FROM draft_order WHERE id = 1");
      await this.ctx.storage.deleteAlarm();
      return null;
    }

    return this.rowToDraftState(row);
  }

  /**
   * Creates or updates the user's draft order in SQLite and schedules a
   * 24-hour inactivity cleanup alarm.
   */
  async addToDraft(
    input: AddToDraftInput,
    nowMs = Date.now(),
  ): Promise<DraftOrderState> {
    const hasCustomer = input.customerId !== undefined;
    const hasDate = input.orderDate !== undefined;
    const hasStatus = input.status !== undefined;
    const incomingItems = input.items ?? [];

    if (!hasCustomer && !hasDate && !hasStatus && incomingItems.length === 0) {
      throw new Error(
        "Provide customerId, orderDate, status, or at least one line item to update the draft.",
      );
    }

    const nextState = this.ctx.storage.transactionSync(() => {
      const existingRow = this.ctx.storage.sql
        .exec<DraftRow>(
          "SELECT draft_id, customer_id, order_date, status, items_json, updated_at FROM draft_order WHERE id = 1",
        )
        .toArray()[0];

      const existing =
        existingRow && nowMs - Number(existingRow.updated_at) < DRAFT_TTL_MS
          ? this.rowToDraftState(existingRow)
          : null;

      const draftId =
        existing?.draftId ?? `draft_${crypto.randomUUID().replace(/-/g, "")}`;

      const customerId = hasCustomer
        ? input.customerId!.trim() || null
        : (existing?.customerId ?? null);

      if (hasCustomer && !customerId) {
        throw new Error("customerId cannot be empty.");
      }

      const orderDate = hasDate
        ? input.orderDate!.trim() || null
        : (existing?.orderDate ?? null);

      const status: CreateOrderStatus =
        input.status ?? existing?.status ?? "processing";

      const mergedItems = new Map<string, number>();
      for (const item of existing?.items ?? []) {
        mergedItems.set(item.productId, item.quantity);
      }

      for (const item of incomingItems) {
        const productId = item.productId.trim();
        if (!productId) {
          throw new Error("Every draft item must specify a productId.");
        }
        if (
          !Number.isInteger(item.quantity) ||
          item.quantity < 1 ||
          item.quantity > MAX_DRAFT_ITEM_QUANTITY
        ) {
          throw new Error(
            `Quantity for "${productId}" must be a whole number between 1 and ${MAX_DRAFT_ITEM_QUANTITY}.`,
          );
        }
        const prevQty = mergedItems.get(productId) ?? 0;
        const nextQty = prevQty + item.quantity;
        if (nextQty > MAX_DRAFT_ITEM_QUANTITY) {
          throw new Error(
            `Combined quantity for "${productId}" (${nextQty}) exceeds the maximum of ${MAX_DRAFT_ITEM_QUANTITY} per line.`,
          );
        }
        mergedItems.set(productId, nextQty);
      }

      if (mergedItems.size > MAX_DRAFT_ITEMS) {
        throw new Error(
          `A draft order cannot exceed ${MAX_DRAFT_ITEMS} distinct line items.`,
        );
      }

      const items: CreateOrderLineInput[] = Array.from(
        mergedItems.entries(),
        ([productId, quantity]) => ({ productId, quantity }),
      );

      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO draft_order (
           id, draft_id, customer_id, order_date, status, items_json, updated_at
         ) VALUES (1, ?, ?, ?, ?, ?, ?)`,
        draftId,
        customerId,
        orderDate,
        status,
        JSON.stringify(items),
        nowMs,
      );

      return {
        draftId,
        customerId,
        orderDate,
        status,
        items,
        updatedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + DRAFT_TTL_MS).toISOString(),
      };
    });

    await this.ctx.storage.setAlarm(nowMs + DRAFT_TTL_MS);
    return nextState;
  }

  /**
   * Clears any active draft order and cancels its pending cleanup alarm.
   */
  async clearDraft(): Promise<{ cleared: boolean; draftId: string | null }> {
    const existing = this.ctx.storage.sql
      .exec<{ [key: string]: SqlStorageValue; draft_id: string }>(
        "SELECT draft_id FROM draft_order WHERE id = 1",
      )
      .toArray()[0];

    if (!existing) {
      await this.ctx.storage.deleteAlarm();
      return { cleared: false, draftId: null };
    }

    this.ctx.storage.sql.exec("DELETE FROM draft_order WHERE id = 1");
    await this.ctx.storage.deleteAlarm();
    return { cleared: true, draftId: existing.draft_id };
  }

  /**
   * Clears the draft only if its `draft_id` still matches the submitted draft,
   * so a newer draft started concurrently is never discarded accidentally.
   */
  async markDraftSubmitted(draftId: string): Promise<{ cleared: boolean }> {
    const cleanDraftId = draftId.trim();
    if (!cleanDraftId) {
      return { cleared: false };
    }

    const removed = this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ [key: string]: SqlStorageValue; draft_id: string }>(
          "SELECT draft_id FROM draft_order WHERE id = 1",
        )
        .toArray()[0];
      if (!existing || existing.draft_id !== cleanDraftId) {
        return false;
      }
      this.ctx.storage.sql.exec(
        "DELETE FROM draft_order WHERE id = 1 AND draft_id = ?",
        cleanDraftId,
      );
      return true;
    });

    if (removed) {
      await this.ctx.storage.deleteAlarm();
    }
    return { cleared: removed };
  }

  /**
   * Alarm handler: clears drafts untouched for 24 hours (or reschedules if the
   * draft was updated since the alarm was set) and prunes expired rate-limit rows.
   */
  override async alarm(): Promise<void> {
    const nowMs = Date.now();
    this.ctx.storage.sql.exec(
      "DELETE FROM write_events WHERE ts <= ?",
      nowMs - RATE_LIMIT_WINDOW_MS,
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM read_events WHERE ts <= ?",
      nowMs - RATE_LIMIT_WINDOW_MS,
    );

    const row = this.ctx.storage.sql
      .exec<{ [key: string]: SqlStorageValue; updated_at: number }>(
        "SELECT updated_at FROM draft_order WHERE id = 1",
      )
      .toArray()[0];

    if (!row) {
      return;
    }

    const expiresAtMs = Number(row.updated_at) + DRAFT_TTL_MS;
    if (expiresAtMs <= nowMs) {
      this.ctx.storage.sql.exec("DELETE FROM draft_order WHERE id = 1");
    } else {
      await this.ctx.storage.setAlarm(expiresAtMs);
    }
  }

  private rowToDraftState(row: DraftRow): DraftOrderState {
    const items = JSON.parse(row.items_json) as CreateOrderLineInput[];
    const updatedAtMs = Number(row.updated_at);
    return {
      draftId: row.draft_id,
      customerId: row.customer_id,
      orderDate: row.order_date,
      status: row.status as CreateOrderStatus,
      items,
      updatedAt: new Date(updatedAtMs).toISOString(),
      expiresAt: new Date(updatedAtMs + DRAFT_TTL_MS).toISOString(),
    };
  }
}

/**
 * Resolves the verified caller's `UserState` Durable Object stub using
 * `tenantObjectName(caller)` (`org:<orgId>:user:<userId>`), never tool input.
 */
export function getUserStateStub(
  workerEnv: Pick<Env, "USER_STATE">,
  caller: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const objectName = tenantObjectName(caller);
  const namespace =
    workerEnv.USER_STATE as unknown as DurableObjectNamespace<UserState>;
  const id = namespace.idFromName(objectName);
  return namespace.get(id);
}

/**
 * Formats a clear, recoverable rate-limit error message telling the model
 * when it may retry and instructing it not to retry sooner.
 */
export function formatWriteRateLimitError(
  result: RateLimitCheckResult,
  category: "write" | "read" = "write",
): string {
  return (
    `Rate limit exceeded (429): Maximum ${result.limit} ${category}-tool calls per user per minute reached ` +
    `(${result.count}/${result.limit} used). Do NOT retry immediately; wait at least ${result.retryAfterSeconds} second(s) ` +
    `and try again after ${result.resetAt}.`
  );
}
