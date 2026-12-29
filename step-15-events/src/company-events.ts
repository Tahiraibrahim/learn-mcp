import { DurableObject } from "cloudflare:workers";
import type {
  DomainEventPayload,
  EventDeliveryMode,
  StockroomEventType,
} from "./sales.js";
import { tenantCompanyObjectName } from "./tenant.js";

export interface CompanySubscriptionEntry {
  companyId: string;
  subscriptionId: string;
  subscriberUserId: string;
  deliveryMode: EventDeliveryMode;
  eventTypes: StockroomEventType[];
  webhookUrl: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertCompanySubscriptionInput {
  companyId: string;
  subscriptionId: string;
  subscriberUserId: string;
  deliveryMode: EventDeliveryMode;
  eventTypes: StockroomEventType[];
  webhookUrl: string | null;
  active?: boolean;
}

export interface StoredCompanyEvent {
  companyId: string;
  eventId: string;
  eventType: StockroomEventType;
  payload: DomainEventPayload;
  actorUserId: string;
  requestId: string;
  createdAt: string;
  deliveredAt: string;
  acked?: boolean;
}

export interface RecordAndFanoutResult {
  duplicate: boolean;
  event: StoredCompanyEvent;
  matchingSubscriptions: CompanySubscriptionEntry[];
}

interface SubscriptionRow {
  [key: string]: SqlStorageValue;
  subscription_id: string;
  org_id: string;
  subscriber_user_id: string;
  delivery_mode: string;
  event_types_json: string;
  webhook_url: string | null;
  active: number;
  created_at: string;
  updated_at: string;
}

interface DeliveredEventRow {
  [key: string]: SqlStorageValue;
  event_id: string;
  org_id: string;
  event_type: string;
  payload_json: string;
  actor_user_id: string;
  request_id: string;
  created_at: string;
  delivered_at: string;
}

/**
 * Per-company strongly consistent SQLite Durable Object holding:
 * 1. Active per-company event subscriptions (poll, push, webhook).
 * 2. Monthly sales threshold crossings so `sales.threshold_reached` fires at
 *    most once per month/threshold combination.
 * 3. Deduplicated delivered event log (`event_id` primary key) and per-user
 *    poll acknowledgements.
 *
 * Always named via `tenantCompanyObjectName({ orgId }, "events")`
 * (`org:<orgId>:events`) from verified TenantContext/TenantEnvelope — never
 * from tool arguments.
 */
export class CompanyEvents extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        subscription_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        subscriber_user_id TEXT NOT NULL,
        delivery_mode TEXT NOT NULL,
        event_types_json TEXT NOT NULL,
        webhook_url TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_subscriptions_active
        ON subscriptions (active, updated_at DESC);

      CREATE TABLE IF NOT EXISTS threshold_crossings (
        month TEXT NOT NULL,
        threshold_key TEXT NOT NULL,
        event_id TEXT NOT NULL,
        total REAL NOT NULL,
        crossed_at TEXT NOT NULL,
        PRIMARY KEY (month, threshold_key)
      );

      CREATE TABLE IF NOT EXISTS delivered_events (
        event_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_delivered_events_created
        ON delivered_events (created_at DESC, event_id DESC);

      CREATE TABLE IF NOT EXISTS poll_acks (
        subscriber_user_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        acked_at TEXT NOT NULL,
        PRIMARY KEY (subscriber_user_id, event_id)
      );
    `);
  }

  private rowToSubscription(row: SubscriptionRow): CompanySubscriptionEntry {
    return {
      companyId: String(row.org_id),
      subscriptionId: String(row.subscription_id),
      subscriberUserId: String(row.subscriber_user_id),
      deliveryMode: String(row.delivery_mode) as EventDeliveryMode,
      eventTypes: JSON.parse(String(row.event_types_json)) as StockroomEventType[],
      webhookUrl: row.webhook_url ? String(row.webhook_url) : null,
      active: Number(row.active) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private rowToStoredEvent(
    row: DeliveredEventRow,
    acked?: boolean,
  ): StoredCompanyEvent {
    return {
      companyId: String(row.org_id),
      eventId: String(row.event_id),
      eventType: String(row.event_type) as StockroomEventType,
      payload: JSON.parse(String(row.payload_json)) as DomainEventPayload,
      actorUserId: String(row.actor_user_id),
      requestId: String(row.request_id),
      createdAt: String(row.created_at),
      deliveredAt: String(row.delivered_at),
      ...(acked === undefined ? {} : { acked }),
    };
  }

  async upsertSubscription(
    input: UpsertCompanySubscriptionInput,
    nowIso = new Date().toISOString(),
  ): Promise<CompanySubscriptionEntry> {
    const active = input.active ?? true;
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<SubscriptionRow>(
          "SELECT * FROM subscriptions WHERE subscription_id = ?",
          input.subscriptionId,
        )
        .toArray()[0];

      const createdAt = existing ? String(existing.created_at) : nowIso;
      this.ctx.storage.sql.exec(
        `INSERT INTO subscriptions (
           subscription_id, org_id, subscriber_user_id, delivery_mode,
           event_types_json, webhook_url, active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (subscription_id) DO UPDATE SET
           org_id = excluded.org_id,
           subscriber_user_id = excluded.subscriber_user_id,
           delivery_mode = excluded.delivery_mode,
           event_types_json = excluded.event_types_json,
           webhook_url = excluded.webhook_url,
           active = excluded.active,
           updated_at = excluded.updated_at`,
        input.subscriptionId,
        input.companyId,
        input.subscriberUserId,
        input.deliveryMode,
        JSON.stringify(input.eventTypes),
        input.webhookUrl,
        active ? 1 : 0,
        createdAt,
        nowIso,
      );

      const saved = this.ctx.storage.sql
        .exec<SubscriptionRow>(
          "SELECT * FROM subscriptions WHERE subscription_id = ?",
          input.subscriptionId,
        )
        .one();
      return this.rowToSubscription(saved);
    });
  }

  async listSubscriptions(filter?: {
    subscriberUserId?: string;
    activeOnly?: boolean;
    limit?: number;
  }): Promise<CompanySubscriptionEntry[]> {
    const limit = Math.max(1, Math.min(filter?.limit ?? 50, 100));
    const rows = this.ctx.storage.sql
      .exec<SubscriptionRow>(
        "SELECT * FROM subscriptions ORDER BY updated_at DESC, subscription_id DESC LIMIT ?",
        limit,
      )
      .toArray();

    return rows
      .map((row) => this.rowToSubscription(row))
      .filter((entry) => {
        if (
          filter?.subscriberUserId &&
          entry.subscriberUserId !== filter.subscriberUserId
        ) {
          return false;
        }
        if (filter?.activeOnly && !entry.active) {
          return false;
        }
        return true;
      });
  }

  async deactivateSubscription(
    subscriptionId: string,
    subscriberUserId?: string,
    nowIso = new Date().toISOString(),
  ): Promise<CompanySubscriptionEntry | null> {
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<SubscriptionRow>(
          "SELECT * FROM subscriptions WHERE subscription_id = ?",
          subscriptionId,
        )
        .toArray()[0];
      if (!existing) {
        return null;
      }
      if (
        subscriberUserId &&
        String(existing.subscriber_user_id) !== subscriberUserId
      ) {
        return null;
      }
      this.ctx.storage.sql.exec(
        "UPDATE subscriptions SET active = 0, updated_at = ? WHERE subscription_id = ?",
        nowIso,
        subscriptionId,
      );
      const updated = this.ctx.storage.sql
        .exec<SubscriptionRow>(
          "SELECT * FROM subscriptions WHERE subscription_id = ?",
          subscriptionId,
        )
        .one();
      return this.rowToSubscription(updated);
    });
  }

  async recordThresholdCrossing(
    month: string,
    threshold: number,
    eventId: string,
    total: number,
    nowIso = new Date().toISOString(),
  ): Promise<{ newlyCrossed: boolean; existingEventId: string }> {
    const thresholdKey = threshold.toFixed(2);
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ event_id: string }>(
          "SELECT event_id FROM threshold_crossings WHERE month = ? AND threshold_key = ?",
          month,
          thresholdKey,
        )
        .toArray()[0];
      if (existing) {
        return {
          newlyCrossed: false,
          existingEventId: String(existing.event_id),
        };
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO threshold_crossings (month, threshold_key, event_id, total, crossed_at)
         VALUES (?, ?, ?, ?, ?)`,
        month,
        thresholdKey,
        eventId,
        total,
        nowIso,
      );
      return { newlyCrossed: true, existingEventId: eventId };
    });
  }

  /**
   * Atomically checks `event_id` for duplicate Queue delivery, stores the
   * event if new, and returns matching active subscriptions for this company.
   */
  async recordAndFanoutEvent(
    input: {
      companyId: string;
      eventId: string;
      eventType: StockroomEventType;
      payload: DomainEventPayload;
      actorUserId: string;
      requestId: string;
      createdAt: string;
    },
    nowIso = new Date().toISOString(),
  ): Promise<RecordAndFanoutResult> {
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<DeliveredEventRow>(
          "SELECT * FROM delivered_events WHERE event_id = ?",
          input.eventId,
        )
        .toArray()[0];

      if (existing) {
        return {
          duplicate: true,
          event: this.rowToStoredEvent(existing),
          matchingSubscriptions: [],
        };
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO delivered_events (
           event_id, org_id, event_type, payload_json,
           actor_user_id, request_id, created_at, delivered_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        input.eventId,
        input.companyId,
        input.eventType,
        JSON.stringify(input.payload),
        input.actorUserId,
        input.requestId,
        input.createdAt,
        nowIso,
      );

      if (input.eventType === "sales.threshold_reached") {
        const payload = input.payload as {
          month: string;
          total: number;
          threshold: number;
        };
        const thresholdKey = Number(payload.threshold).toFixed(2);
        this.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO threshold_crossings (
             month, threshold_key, event_id, total, crossed_at
           ) VALUES (?, ?, ?, ?, ?)`,
          payload.month,
          thresholdKey,
          input.eventId,
          Number(payload.total),
          nowIso,
        );
      }

      const saved = this.ctx.storage.sql
        .exec<DeliveredEventRow>(
          "SELECT * FROM delivered_events WHERE event_id = ?",
          input.eventId,
        )
        .one();

      const subRows = this.ctx.storage.sql
        .exec<SubscriptionRow>(
          "SELECT * FROM subscriptions WHERE active = 1 ORDER BY updated_at DESC",
        )
        .toArray();

      const matchingSubscriptions = subRows
        .map((row) => this.rowToSubscription(row))
        .filter((sub) => sub.eventTypes.includes(input.eventType));

      return {
        duplicate: false,
        event: this.rowToStoredEvent(saved),
        matchingSubscriptions,
      };
    });
  }

  async hasDeliveredEvent(eventId: string): Promise<boolean> {
    const rows = this.ctx.storage.sql
      .exec<{ event_id: string }>(
        "SELECT event_id FROM delivered_events WHERE event_id = ?",
        eventId,
      )
      .toArray();
    return rows.length > 0;
  }

  async pollEventsForUser(
    subscriberUserId: string,
    options?: {
      eventType?: StockroomEventType;
      includeAcked?: boolean;
      limit?: number;
    },
  ): Promise<StoredCompanyEvent[]> {
    const limit = Math.max(1, Math.min(options?.limit ?? 20, 50));
    const eventRows = this.ctx.storage.sql
      .exec<DeliveredEventRow>(
        "SELECT * FROM delivered_events ORDER BY created_at DESC, event_id DESC LIMIT ?",
        100,
      )
      .toArray();

    const ackRows = this.ctx.storage.sql
      .exec<{ event_id: string }>(
        "SELECT event_id FROM poll_acks WHERE subscriber_user_id = ?",
        subscriberUserId,
      )
      .toArray();
    const ackedSet = new Set(ackRows.map((row) => String(row.event_id)));

    const filtered: StoredCompanyEvent[] = [];
    for (const row of eventRows) {
      const eventType = String(row.event_type) as StockroomEventType;
      if (options?.eventType && eventType !== options.eventType) {
        continue;
      }
      const isAcked = ackedSet.has(String(row.event_id));
      if (!options?.includeAcked && isAcked) {
        continue;
      }
      filtered.push(this.rowToStoredEvent(row, isAcked));
      if (filtered.length >= limit) {
        break;
      }
    }
    return filtered;
  }

  async ackEventsForUser(
    subscriberUserId: string,
    eventIds: readonly string[],
    nowIso = new Date().toISOString(),
  ): Promise<{ ackedCount: number }> {
    let ackedCount = 0;
    this.ctx.storage.transactionSync(() => {
      for (const rawId of eventIds) {
        const eventId = rawId.trim();
        if (!eventId) {
          continue;
        }
        const exists = this.ctx.storage.sql
          .exec<{ event_id: string }>(
            "SELECT event_id FROM delivered_events WHERE event_id = ?",
            eventId,
          )
          .toArray();
        if (exists.length === 0) {
          continue;
        }
        this.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO poll_acks (subscriber_user_id, event_id, acked_at)
           VALUES (?, ?, ?)`,
          subscriberUserId,
          eventId,
          nowIso,
        );
        ackedCount += 1;
      }
    });
    return { ackedCount };
  }
}

/**
 * Returns the strongly consistent `CompanyEvents` Durable Object stub for
 * `orgId`, keyed exclusively by `org:<orgId>:events`.
 */
export function getCompanyEventsStub(
  workerEnv: Pick<Env, "COMPANY_EVENTS">,
  orgId: string,
): DurableObjectStub<CompanyEvents> {
  const objectName = tenantCompanyObjectName({ orgId }, "events");
  const namespace =
    workerEnv.COMPANY_EVENTS as unknown as DurableObjectNamespace<CompanyEvents>;
  const id = namespace.idFromName(objectName);
  return namespace.get(id);
}
