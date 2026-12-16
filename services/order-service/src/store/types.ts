export type OrderStatus =
  | "pending_payment"
  | "confirmed"
  | "preparing"
  | "ready_for_pickup"
  | "out_for_delivery"
  | "delivered"
  | "cancelled";

export type PaymentMethod = "COD" | "ONLINE";

export interface OrderItemSnapshot {
  menuId: string;
  name: string;
  unitPriceMinor: number;
  quantity: number;
  lineTotalMinor: number;
}

export interface DeliveryAddress {
  name: string;
  phone: string;
  addressText: string;
  city: string;
  country: string;
  lat: number;
  lon: number;
}

export interface RestaurantSubOrderRecord {
  id: string;
  orderId: string;
  restaurantId: string;
  restaurantName: string;
  subtotalMinor: number;
  status: OrderStatus;
  items: OrderItemSnapshot[];
  createdAt: Date;
  updatedAt: Date;
}

export interface OrderRecord {
  id: string;
  userId: string;
  status: OrderStatus;
  paymentMethod: PaymentMethod;
  subtotalMinor: number;
  discountMinor: number;
  deliveryFeeMinor: number;
  grandTotalMinor: number;
  currency: string;
  couponCode: string | null;
  deliveryAddress: DeliveryAddress;
  idempotencyKey: string;
  subOrders: RestaurantSubOrderRecord[];
  createdAt: Date;
  updatedAt: Date;
}

export interface CouponRecord {
  code: string;
  discountType: "PERCENT" | "FLAT_MINOR";
  discountValue: number;
  minOrderMinor: number;
  maxUses: number;
  usedCount: number;
  expiresAt: Date | null;
  isActive: boolean;
}

export interface OutboxEventRecord {
  id: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: unknown;
  publishedAt: Date | null;
  retryCount: number;
  createdAt: Date;
}

export interface OrderRepository {
  findOrderByIdempotencyKey(key: string): Promise<OrderRecord | null>;
  findOrderById(orderId: string): Promise<OrderRecord | null>;
  findSubOrderById(subOrderId: string): Promise<RestaurantSubOrderRecord | null>;
  createOrderWithOutbox(input: {
    userId: string;
    status: OrderStatus;
    paymentMethod: PaymentMethod;
    subtotalMinor: number;
    discountMinor: number;
    deliveryFeeMinor: number;
    grandTotalMinor: number;
    currency: string;
    couponCode: string | null;
    deliveryAddress: DeliveryAddress;
    idempotencyKey: string;
    subOrders: Array<{
      restaurantId: string;
      restaurantName: string;
      subtotalMinor: number;
      items: OrderItemSnapshot[];
    }>;
    outboxEvent: {
      aggregateType: string;
      eventType: string;
      payloadBuilder: (orderId: string) => unknown;
    };
  }): Promise<OrderRecord>;
  updateOrderAndSubOrdersStatus(
    orderId: string,
    status: OrderStatus,
    outboxEvent?: { eventType: string; payload: unknown }
  ): Promise<OrderRecord | null>;
  updateSubOrderStatus(
    subOrderId: string,
    status: OrderStatus,
    outboxEvent?: { eventType: string; payload: unknown }
  ): Promise<RestaurantSubOrderRecord | null>;
  listUserOrdersCursor(params: {
    userId: string;
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): Promise<OrderRecord[]>;
  listAllOrdersCursor(params: {
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): Promise<OrderRecord[]>;
  listRestaurantSubOrdersCursor(params: {
    restaurantId: string;
    status?: OrderStatus;
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): Promise<RestaurantSubOrderRecord[]>;

  findCoupon(code: string): Promise<CouponRecord | null>;
  incrementCouponUsage(code: string): Promise<boolean>;

  fetchUnpublishedOutbox(limit: number): Promise<OutboxEventRecord[]>;
  markOutboxPublished(id: string): Promise<void>;
}

export interface OrderEventPublisher {
  publish(routingKey: string, payload: unknown): Promise<void>;
}
