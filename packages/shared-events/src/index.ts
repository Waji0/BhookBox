import crypto from "crypto";
import { z } from "zod";

export const EXCHANGES = {
  EVENTS: "forksquare.events",
  DLX: "forksquare.dlx",
} as const;

export const QUEUES = {
  SEARCH_CATALOG_SYNC: "q.search.catalog-sync",
  DELIVERY_DISPATCH: "q.delivery.dispatch",
  NOTIFICATIONS_EVENTS: "q.notifications.events",
  WEBHOOKS_OUTBOUND: "q.webhooks.outbound",
  ANALYTICS_PROJECTIONS: "q.analytics.projections",
  DLQ_ALL: "q.dlq.all",
} as const;

export const ROUTING_KEYS = {
  CATALOG_RESTAURANT_UPSERTED: "catalog.restaurant.upserted",
  CATALOG_MENU_UPSERTED: "catalog.menu.upserted",
  CATALOG_MENU_DELETED: "catalog.menu.deleted",
  ORDER_PLACED: "order.placed",
  ORDER_CONFIRMED: "order.confirmed",
  ORDER_READY_FOR_PICKUP: "order.ready_for_pickup",
  ORDER_CANCELLED: "order.cancelled",
  PAYMENT_SUCCEEDED: "payment.succeeded",
  PAYMENT_FAILED: "payment.failed",
  DELIVERY_ASSIGNED: "delivery.assigned",
  DELIVERY_COMPLETED: "delivery.completed",
} as const;

export type RoutingKey = (typeof ROUTING_KEYS)[keyof typeof ROUTING_KEYS];

export const EventEnvelopeSchema = z.object({
  eventId: z.string().uuid(),
  eventType: z.string().min(1),
  version: z.literal(1),
  occurredAt: z.string().datetime(),
  correlationId: z.string().min(1),
  producer: z.string().min(1),
  data: z.unknown(),
});

export type EventEnvelope<T = unknown> = Omit<z.infer<typeof EventEnvelopeSchema>, "data"> & {
  data: T;
};

export const OrderPlacedDataSchema = z.object({
  orderId: z.string().uuid(),
  userId: z.string().uuid(),
  grandTotalMinor: z.number().int().nonnegative(),
  currency: z.string().length(3),
  paymentMethod: z.enum(["COD", "ONLINE"]),
  restaurantIds: z.array(z.string()).min(1),
});

export const CatalogMenuUpsertedDataSchema = z.object({
  menuId: z.string().min(1),
  restaurantId: z.string().min(1),
  restaurantName: z.string().min(1),
  city: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  category: z.string().min(1),
  cuisines: z.array(z.string()),
  dietaryTags: z.array(z.string()),
  priceMinor: z.number().int().nonnegative(),
  available: z.boolean(),
  approve: z.boolean(),
  location: z.object({
    lat: z.number(),
    lon: z.number(),
  }),
});

export function createEventEnvelope<T>(params: {
  eventType: RoutingKey;
  producer: string;
  correlationId?: string;
  data: T;
}): EventEnvelope<T> {
  return {
    eventId: crypto.randomUUID(),
    eventType: params.eventType,
    version: 1,
    occurredAt: new Date().toISOString(),
    correlationId: params.correlationId ?? crypto.randomUUID(),
    producer: params.producer,
    data: params.data,
  };
}
