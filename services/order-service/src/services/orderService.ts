import {
  buildCursorPage,
  ConflictError,
  decodeCursor,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "@bhookbox/shared-utils";
import { createEventEnvelope, ROUTING_KEYS } from "@bhookbox/shared-events";
import type { UserRole } from "@bhookbox/shared-auth";
import type { CatalogVerifierClient } from "../grpc/catalogClient";
import type { DistributedLock } from "../lock/distributedLock";
import type {
  DeliveryAddress,
  OrderEventPublisher,
  OrderRepository,
  OrderStatus,
  PaymentMethod,
} from "../store/types";

const BASE_DELIVERY_FEE_MINOR = 15000; // 150.00 PKR per restaurant leg

const ALLOWED_KITCHEN_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending_payment: ["cancelled"],
  confirmed: ["preparing", "cancelled"],
  preparing: ["ready_for_pickup"],
  ready_for_pickup: ["out_for_delivery"],
  out_for_delivery: ["delivered"],
  delivered: [],
  cancelled: [],
};

export class OrderService {
  constructor(
    private readonly repo: OrderRepository,
    private readonly catalogClient: CatalogVerifierClient,
    private readonly lock: DistributedLock,
    private readonly publisher: OrderEventPublisher
  ) {}

  async checkout(input: {
    userId: string;
    idempotencyKey: string;
    paymentMethod: PaymentMethod;
    couponCode?: string;
    deliveryAddress: DeliveryAddress;
    restaurants: Array<{
      restaurantId: string;
      items: Array<{ menuId: string; quantity: number }>;
    }>;
  }) {
    // 1. Idempotency check: prevent duplicate orders on retries / double-clicks
    const existing = await this.repo.findOrderByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      return { order: existing, deduplicated: true };
    }

    // 2. Authoritative live pricing & availability check via gRPC to Catalog Service
    const subOrders: Array<{
      restaurantId: string;
      restaurantName: string;
      subtotalMinor: number;
      items: Array<{
        menuId: string;
        name: string;
        unitPriceMinor: number;
        quantity: number;
        lineTotalMinor: number;
      }>;
    }> = [];

    let subtotalMinor = 0;

    for (const r of input.restaurants) {
      const [verified, summary] = await Promise.all([
        this.catalogClient.verifyMenuItems(r.restaurantId, r.items),
        this.catalogClient.getRestaurantSummary(r.restaurantId),
      ]);

      if (!verified.valid) {
        throw new ValidationError(`Checkout rejected by catalog: ${verified.reason}`);
      }

      subtotalMinor += verified.subtotalMinor;
      subOrders.push({
        restaurantId: r.restaurantId,
        restaurantName: summary.name,
        subtotalMinor: verified.subtotalMinor,
        items: verified.items.map((it) => ({
          menuId: it.menuId,
          name: it.name,
          unitPriceMinor: it.unitPriceMinor,
          quantity: it.quantity,
          lineTotalMinor: it.lineTotalMinor,
        })),
      });
    }

    // 3. Coupon redemption protected by Redis Distributed Lock (prevents race conditions!)
    let discountMinor = 0;
    let appliedCoupon: string | null = null;

    if (input.couponCode) {
      const normalizedCode = input.couponCode.trim().toUpperCase();
      discountMinor = await this.lock.withLock(`bb:lock:coupon:${normalizedCode}`, 5000, async () => {
        const coupon = await this.repo.findCoupon(normalizedCode);
        if (!coupon || !coupon.isActive) {
          throw new ValidationError(`Coupon '${normalizedCode}' is invalid or inactive`);
        }
        if (coupon.expiresAt && coupon.expiresAt.getTime() < Date.now()) {
          throw new ValidationError(`Coupon '${normalizedCode}' has expired`);
        }
        if (subtotalMinor < coupon.minOrderMinor) {
          throw new ValidationError(
            `Minimum order for '${normalizedCode}' is ${coupon.minOrderMinor / 100}`
          );
        }
        if (coupon.usedCount >= coupon.maxUses) {
          throw new ConflictError(`Coupon '${normalizedCode}' usage limit has been reached`);
        }

        const incremented = await this.repo.incrementCouponUsage(normalizedCode);
        if (!incremented) {
          throw new ConflictError(`Coupon '${normalizedCode}' usage limit has been reached`);
        }

        const rawDiscount =
          coupon.discountType === "PERCENT"
            ? Math.floor((subtotalMinor * coupon.discountValue) / 100)
            : coupon.discountValue;
        return Math.min(rawDiscount, subtotalMinor);
      });
      appliedCoupon = normalizedCode;
    }

    const deliveryFeeMinor = BASE_DELIVERY_FEE_MINOR * subOrders.length;
    const grandTotalMinor = Math.max(0, subtotalMinor - discountMinor + deliveryFeeMinor);
    const initialStatus: OrderStatus = input.paymentMethod === "COD" ? "confirmed" : "pending_payment";

    // 4. Atomic ACID transaction writing orders + restaurant_orders + outbox_events
    const order = await this.repo.createOrderWithOutbox({
      userId: input.userId,
      status: initialStatus,
      paymentMethod: input.paymentMethod,
      subtotalMinor,
      discountMinor,
      deliveryFeeMinor,
      grandTotalMinor,
      currency: "PKR",
      couponCode: appliedCoupon,
      deliveryAddress: input.deliveryAddress,
      idempotencyKey: input.idempotencyKey,
      subOrders,
      outboxEvent: {
        aggregateType: "order",
        eventType: ROUTING_KEYS.ORDER_PLACED,
        payloadBuilder: (orderId) =>
          createEventEnvelope({
            eventType: ROUTING_KEYS.ORDER_PLACED,
            producer: "order-service",
            data: {
              orderId,
              userId: input.userId,
              grandTotalMinor,
              currency: "PKR",
              paymentMethod: input.paymentMethod,
              restaurantIds: subOrders.map((s) => s.restaurantId),
            },
          }),
      },
    });

    return { order, deduplicated: false };
  }

  /**
   * Transactional Outbox Relay Worker:
   * Fetches unpublished events from PostgreSQL and reliably publishes them to RabbitMQ.
   */
  async flushOutbox(limit = 50): Promise<number> {
    const events = await this.repo.fetchUnpublishedOutbox(limit);
    let publishedCount = 0;
    for (const ev of events) {
      await this.publisher.publish(ev.eventType, ev.payload);
      await this.repo.markOutboxPublished(ev.id);
      publishedCount += 1;
    }
    return publishedCount;
  }

  /**
   * CQRS / Saga Event Consumer: reacts to `payment.succeeded` and `payment.failed` from Payment Service.
   */
  async handlePaymentEvent(routingKey: string, envelope: { data?: { orderId?: string } }) {
    const orderId = envelope.data?.orderId;
    if (!orderId) return;

    if (routingKey === ROUTING_KEYS.PAYMENT_SUCCEEDED) {
      await this.repo.updateOrderAndSubOrdersStatus(orderId, "confirmed", {
        eventType: ROUTING_KEYS.ORDER_CONFIRMED,
        payload: createEventEnvelope({
          eventType: ROUTING_KEYS.ORDER_CONFIRMED,
          producer: "order-service",
          data: { orderId },
        }),
      });
      await this.flushOutbox();
      return;
    }

    if (routingKey === ROUTING_KEYS.PAYMENT_FAILED) {
      await this.repo.updateOrderAndSubOrdersStatus(orderId, "cancelled", {
        eventType: ROUTING_KEYS.ORDER_CANCELLED,
        payload: createEventEnvelope({
          eventType: ROUTING_KEYS.ORDER_CANCELLED,
          producer: "order-service",
          data: { orderId, reason: "PAYMENT_FAILED" },
        }),
      });
      await this.flushOutbox();
    }
  }

  async updateSubOrderStatus(subOrderId: string, nextStatus: OrderStatus) {
    const existing = await this.repo.findSubOrderById(subOrderId);
    if (!existing) throw new NotFoundError("Restaurant sub-order not found");

    const allowed = ALLOWED_KITCHEN_TRANSITIONS[existing.status] ?? [];
    if (!allowed.includes(nextStatus)) {
      throw new ValidationError(
        `Invalid status transition from '${existing.status}' to '${nextStatus}'`
      );
    }

    const outboxEvent =
      nextStatus === "ready_for_pickup"
        ? {
            eventType: ROUTING_KEYS.ORDER_READY_FOR_PICKUP,
            payload: createEventEnvelope({
              eventType: ROUTING_KEYS.ORDER_READY_FOR_PICKUP,
              producer: "order-service",
              data: {
                subOrderId,
                orderId: existing.orderId,
                restaurantId: existing.restaurantId,
                restaurantName: existing.restaurantName,
              },
            }),
          }
        : undefined;

    const updated = await this.repo.updateSubOrderStatus(subOrderId, nextStatus, outboxEvent);
    if (outboxEvent) await this.flushOutbox();
    return updated;
  }

  async cancelOrder(orderId: string, actor: { id: string; role: UserRole }) {
    const order = await this.repo.findOrderById(orderId);
    if (!order) throw new NotFoundError("Order not found");
    if (actor.role !== "superAdmin" && order.userId !== actor.id) {
      throw new ForbiddenError("You can only cancel your own orders");
    }
    if (!["pending_payment", "confirmed"].includes(order.status)) {
      throw new ValidationError("Order can no longer be cancelled once preparation has started");
    }

    const updated = await this.repo.updateOrderAndSubOrdersStatus(orderId, "cancelled", {
      eventType: ROUTING_KEYS.ORDER_CANCELLED,
      payload: createEventEnvelope({
        eventType: ROUTING_KEYS.ORDER_CANCELLED,
        producer: "order-service",
        data: { orderId, reason: "CUSTOMER_CANCELLED" },
      }),
    });
    await this.flushOutbox();
    return updated;
  }

  async getOrderById(orderId: string, actor: { id: string; role: UserRole }) {
    const order = await this.repo.findOrderById(orderId);
    if (!order) throw new NotFoundError("Order not found");
    if (actor.role === "customer" && order.userId !== actor.id) {
      throw new ForbiddenError("You do not have access to this order");
    }
    return order;
  }

  async listUserOrders(userId: string, params: { limit?: number; cursor?: string }) {
    const safeLimit = Math.min(Math.max(1, params.limit ?? 20), 100);
    const decoded = params.cursor ? decodeCursor(params.cursor) : undefined;
    const rows = await this.repo.listUserOrdersCursor({
      userId,
      limit: safeLimit + 1,
      cursor: decoded ? { createdAt: String(decoded.sortValue), id: decoded.id } : undefined,
    });
    return buildCursorPage(rows, safeLimit, (o) => ({ id: o.id, sortValue: o.createdAt.toISOString() }));
  }

  async adminListAllOrders(params: { limit?: number; cursor?: string }) {
    const safeLimit = Math.min(Math.max(1, params.limit ?? 20), 100);
    const decoded = params.cursor ? decodeCursor(params.cursor) : undefined;
    const rows = await this.repo.listAllOrdersCursor({
      limit: safeLimit + 1,
      cursor: decoded ? { createdAt: String(decoded.sortValue), id: decoded.id } : undefined,
    });
    return buildCursorPage(rows, safeLimit, (o) => ({ id: o.id, sortValue: o.createdAt.toISOString() }));
  }

  async listRestaurantSubOrders(
    restaurantId: string,
    params: { status?: OrderStatus; limit?: number; cursor?: string }
  ) {
    const safeLimit = Math.min(Math.max(1, params.limit ?? 20), 100);
    const decoded = params.cursor ? decodeCursor(params.cursor) : undefined;
    const rows = await this.repo.listRestaurantSubOrdersCursor({
      restaurantId,
      status: params.status,
      limit: safeLimit + 1,
      cursor: decoded ? { createdAt: String(decoded.sortValue), id: decoded.id } : undefined,
    });
    return buildCursorPage(rows, safeLimit, (s) => ({ id: s.id, sortValue: s.createdAt.toISOString() }));
  }
}
