import crypto from "crypto";
import { NotFoundError } from "@bhookbox/shared-utils";
import { assertSafeWebhookUrl, signWebhookPayload } from "../utils/ssrfGuard";

export interface WebhookEndpointRecord {
  id: string;
  ownerId: string;
  restaurantId: string;
  url: string;
  events: string[];
  signingSecret: string;
  isActive: boolean;
  createdAt: Date;
}

export interface WebhookDeliveryLog {
  id: string;
  endpointId: string;
  eventType: string;
  status: "delivered" | "failed";
  attempts: number;
  httpStatus: number | null;
  lastError: string | null;
  deliveredAt: Date;
}

export interface NotificationRecord {
  id: string;
  userId: string;
  title: string;
  body: string;
  eventType: string;
  read: boolean;
  createdAt: Date;
}

export interface NotificationRealtimeEmitter {
  emitToUser(userId: string, event: string, payload: unknown): void;
}

export class NotificationWebhookService {
  private endpoints = new Map<string, WebhookEndpointRecord>();
  private deliveryLogs: WebhookDeliveryLog[] = [];
  private notifications: NotificationRecord[] = [];

  constructor(
    private readonly options: {
      allowLocalhostWebhooks?: boolean;
      retryDelaysMs?: number[];
      realtime?: NotificationRealtimeEmitter;
    } = {}
  ) {}

  registerEndpoint(input: {
    ownerId: string;
    restaurantId: string;
    url: string;
    events: string[];
    allowLocalForTest?: boolean;
  }): WebhookEndpointRecord {
    // Enforce SSRF protection on registration
    assertSafeWebhookUrl(input.url, Boolean(this.options.allowLocalhostWebhooks && input.allowLocalForTest));

    const rec: WebhookEndpointRecord = {
      id: crypto.randomUUID(),
      ownerId: input.ownerId,
      restaurantId: input.restaurantId,
      url: input.url,
      events: input.events,
      signingSecret: `whsec_bb_${crypto.randomBytes(24).toString("hex")}`,
      isActive: true,
      createdAt: new Date(),
    };
    this.endpoints.set(rec.id, rec);
    return { ...rec };
  }

  listEndpoints(ownerId: string, isAdmin = false): WebhookEndpointRecord[] {
    return Array.from(this.endpoints.values()).filter((e) => isAdmin || e.ownerId === ownerId);
  }

  deleteEndpoint(endpointId: string, ownerId: string, isAdmin = false) {
    const ep = this.endpoints.get(endpointId);
    if (!ep || (!isAdmin && ep.ownerId !== ownerId)) {
      throw new NotFoundError("Webhook endpoint not found");
    }
    this.endpoints.delete(endpointId);
  }

  listDeliveryLogs(endpointId?: string): WebhookDeliveryLog[] {
    return endpointId
      ? this.deliveryLogs.filter((l) => l.endpointId === endpointId)
      : [...this.deliveryLogs];
  }

  /**
   * Dispatches an event to all matching active partner POS webhook endpoints
   * with HMAC-SHA256 signing (`X-BhookBox-Signature`) and exponential backoff retries.
   */
  async dispatchWebhookEvent(eventType: string, payload: Record<string, unknown>): Promise<WebhookDeliveryLog[]> {
    const matching = Array.from(this.endpoints.values()).filter(
      (ep) => ep.isActive && (ep.events.includes(eventType) || ep.events.includes("*"))
    );

    const delays = this.options.retryDelaysMs ?? [50, 100, 200];
    const logs: WebhookDeliveryLog[] = [];

    for (const ep of matching) {
      const rawBody = JSON.stringify({ eventType, timestamp: new Date().toISOString(), data: payload });
      const signature = signWebhookPayload(rawBody, ep.signingSecret);

      let attempts = 0;
      let httpStatus: number | null = null;
      let lastError: string | null = null;
      let delivered = false;

      for (let i = 0; i < delays.length; i++) {
        attempts += 1;
        try {
          const res = await fetch(ep.url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-BhookBox-Event": eventType,
              "X-BhookBox-Signature": signature,
              "X-BhookBox-Delivery-Attempt": String(attempts),
            },
            body: rawBody,
          });
          httpStatus = res.status;
          if (res.ok) {
            delivered = true;
            lastError = null;
            break;
          }
          lastError = `HTTP ${res.status}`;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }

        if (i < delays.length - 1) {
          await new Promise((r) => setTimeout(r, delays[i]));
        }
      }

      const log: WebhookDeliveryLog = {
        id: crypto.randomUUID(),
        endpointId: ep.id,
        eventType,
        status: delivered ? "delivered" : "failed",
        attempts,
        httpStatus,
        lastError,
        deliveredAt: new Date(),
      };
      this.deliveryLogs.push(log);
      logs.push(log);
    }

    return logs;
  }

  // ---------------- In-App & WebSocket Notifications ----------------
  recordNotification(input: { userId: string; title: string; body: string; eventType: string }): NotificationRecord {
    const rec: NotificationRecord = {
      id: crypto.randomUUID(),
      ...input,
      read: false,
      createdAt: new Date(),
    };
    this.notifications.unshift(rec);
    this.options.realtime?.emitToUser(input.userId, "notification:new", rec);
    return rec;
  }

  listUserNotifications(userId: string, limit = 30): NotificationRecord[] {
    return this.notifications.filter((n) => n.userId === userId).slice(0, limit);
  }
}
