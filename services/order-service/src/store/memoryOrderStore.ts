import crypto from "crypto";
import type {
  CouponRecord,
  OrderRecord,
  OrderRepository,
  OrderStatus,
  OutboxEventRecord,
  RestaurantSubOrderRecord,
} from "./types";

export class MemoryOrderRepository implements OrderRepository {
  private orders = new Map<string, OrderRecord>();
  private subOrders = new Map<string, RestaurantSubOrderRecord>();
  private coupons = new Map<string, CouponRecord>();
  private outbox = new Map<string, OutboxEventRecord>();
  private seq = 0;

  seedCoupon(coupon: CouponRecord) {
    this.coupons.set(coupon.code.toUpperCase(), { ...coupon, code: coupon.code.toUpperCase() });
  }

  async findOrderByIdempotencyKey(key: string): Promise<OrderRecord | null> {
    for (const o of this.orders.values()) {
      if (o.idempotencyKey === key) return this.hydrate(o);
    }
    return null;
  }

  async findOrderById(orderId: string): Promise<OrderRecord | null> {
    const o = this.orders.get(orderId);
    return o ? this.hydrate(o) : null;
  }

  async findSubOrderById(subOrderId: string): Promise<RestaurantSubOrderRecord | null> {
    const s = this.subOrders.get(subOrderId);
    return s ? { ...s } : null;
  }

  private hydrate(order: OrderRecord): OrderRecord {
    const subs = Array.from(this.subOrders.values())
      .filter((s) => s.orderId === order.id)
      .map((s) => ({ ...s }));
    return { ...order, subOrders: subs };
  }

  async createOrderWithOutbox(input: {
    userId: string;
    status: OrderStatus;
    paymentMethod: "COD" | "ONLINE";
    subtotalMinor: number;
    discountMinor: number;
    deliveryFeeMinor: number;
    grandTotalMinor: number;
    currency: string;
    couponCode: string | null;
    deliveryAddress: any;
    idempotencyKey: string;
    subOrders: Array<{
      restaurantId: string;
      restaurantName: string;
      subtotalMinor: number;
      items: any[];
    }>;
    outboxEvent: {
      aggregateType: string;
      eventType: string;
      payloadBuilder: (orderId: string) => unknown;
    };
  }): Promise<OrderRecord> {
    const now = new Date(Date.now() + ++this.seq);
    const orderId = crypto.randomUUID();
    const order: OrderRecord = {
      id: orderId,
      userId: input.userId,
      status: input.status,
      paymentMethod: input.paymentMethod,
      subtotalMinor: input.subtotalMinor,
      discountMinor: input.discountMinor,
      deliveryFeeMinor: input.deliveryFeeMinor,
      grandTotalMinor: input.grandTotalMinor,
      currency: input.currency,
      couponCode: input.couponCode,
      deliveryAddress: input.deliveryAddress,
      idempotencyKey: input.idempotencyKey,
      subOrders: [],
      createdAt: now,
      updatedAt: now,
    };
    this.orders.set(orderId, order);

    for (const s of input.subOrders) {
      const sub: RestaurantSubOrderRecord = {
        id: crypto.randomUUID(),
        orderId,
        restaurantId: s.restaurantId,
        restaurantName: s.restaurantName,
        subtotalMinor: s.subtotalMinor,
        status: input.status,
        items: s.items,
        createdAt: now,
        updatedAt: now,
      };
      this.subOrders.set(sub.id, sub);
    }

    const outboxId = crypto.randomUUID();
    this.outbox.set(outboxId, {
      id: outboxId,
      aggregateType: input.outboxEvent.aggregateType,
      aggregateId: orderId,
      eventType: input.outboxEvent.eventType,
      payload: input.outboxEvent.payloadBuilder(orderId),
      publishedAt: null,
      retryCount: 0,
      createdAt: now,
    });

    return this.hydrate(order);
  }

  async updateOrderAndSubOrdersStatus(
    orderId: string,
    status: OrderStatus,
    outboxEvent?: { eventType: string; payload: unknown }
  ): Promise<OrderRecord | null> {
    const o = this.orders.get(orderId);
    if (!o) return null;
    const now = new Date();
    o.status = status;
    o.updatedAt = now;
    for (const s of this.subOrders.values()) {
      if (s.orderId === orderId) {
        s.status = status;
        s.updatedAt = now;
      }
    }
    if (outboxEvent) {
      const outboxId = crypto.randomUUID();
      this.outbox.set(outboxId, {
        id: outboxId,
        aggregateType: "order",
        aggregateId: orderId,
        eventType: outboxEvent.eventType,
        payload: outboxEvent.payload,
        publishedAt: null,
        retryCount: 0,
        createdAt: now,
      });
    }
    return this.hydrate(o);
  }

  async updateSubOrderStatus(
    subOrderId: string,
    status: OrderStatus,
    outboxEvent?: { eventType: string; payload: unknown }
  ): Promise<RestaurantSubOrderRecord | null> {
    const s = this.subOrders.get(subOrderId);
    if (!s) return null;
    const now = new Date();
    s.status = status;
    s.updatedAt = now;

    if (outboxEvent) {
      const outboxId = crypto.randomUUID();
      this.outbox.set(outboxId, {
        id: outboxId,
        aggregateType: "restaurant_order",
        aggregateId: subOrderId,
        eventType: outboxEvent.eventType,
        payload: outboxEvent.payload,
        publishedAt: null,
        retryCount: 0,
        createdAt: now,
      });
    }
    return { ...s };
  }

  private sortAndSliceCursor<T extends { id: string; createdAt: Date }>(
    rows: T[],
    limit: number,
    cursor?: { createdAt: string; id: string }
  ): T[] {
    rows.sort((a, b) => {
      const t = b.createdAt.getTime() - a.createdAt.getTime();
      return t !== 0 ? t : b.id.localeCompare(a.id);
    });
    let filtered = rows;
    if (cursor) {
      const ct = new Date(cursor.createdAt).getTime();
      filtered = rows.filter(
        (r) =>
          r.createdAt.getTime() < ct ||
          (r.createdAt.getTime() === ct && r.id.localeCompare(cursor.id) < 0)
      );
    }
    return filtered.slice(0, limit);
  }

  async listUserOrdersCursor(params: {
    userId: string;
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): Promise<OrderRecord[]> {
    const rows = Array.from(this.orders.values()).filter((o) => o.userId === params.userId);
    return this.sortAndSliceCursor(rows, params.limit, params.cursor).map((o) => this.hydrate(o));
  }

  async listAllOrdersCursor(params: {
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): Promise<OrderRecord[]> {
    const rows = Array.from(this.orders.values());
    return this.sortAndSliceCursor(rows, params.limit, params.cursor).map((o) => this.hydrate(o));
  }

  async listRestaurantSubOrdersCursor(params: {
    restaurantId: string;
    status?: OrderStatus;
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): Promise<RestaurantSubOrderRecord[]> {
    const rows = Array.from(this.subOrders.values()).filter(
      (s) => s.restaurantId === params.restaurantId && (!params.status || s.status === params.status)
    );
    return this.sortAndSliceCursor(rows, params.limit, params.cursor).map((s) => ({ ...s }));
  }

  async findCoupon(code: string): Promise<CouponRecord | null> {
    const c = this.coupons.get(code.toUpperCase());
    return c ? { ...c } : null;
  }

  async incrementCouponUsage(code: string): Promise<boolean> {
    const c = this.coupons.get(code.toUpperCase());
    if (!c || !c.isActive || c.usedCount >= c.maxUses) return false;
    c.usedCount += 1;
    return true;
  }

  async fetchUnpublishedOutbox(limit: number): Promise<OutboxEventRecord[]> {
    return Array.from(this.outbox.values())
      .filter((e) => !e.publishedAt)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
  }

  async markOutboxPublished(id: string): Promise<void> {
    const e = this.outbox.get(id);
    if (e) e.publishedAt = new Date();
  }
}
