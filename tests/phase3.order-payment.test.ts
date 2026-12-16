import http from "http";
import bcrypt from "bcryptjs";
import * as grpc from "@grpc/grpc-js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { ROUTING_KEYS } from "@bhookbox/shared-events";

import { createKeyPairBundle } from "../services/auth-service/src/config/keys";
import { MemoryAuthRepository, MemorySessionCache } from "../services/auth-service/src/store/memoryStore";
import { AuthService } from "../services/auth-service/src/services/authService";
import { createAuthApp } from "../services/auth-service/src/app";

import {
  InMemoryEventBus,
  MemoryCatalogCache,
  MemoryCatalogRepository,
} from "../services/catalog-service/src/store/memoryStore";
import { CatalogService } from "../services/catalog-service/src/services/catalogService";
import {
  createCatalogGrpcServer,
  startCatalogGrpcServer,
} from "../services/catalog-service/src/grpc/catalogGrpcServer";

import { GrpcCatalogClient } from "../services/order-service/src/grpc/catalogClient";
import { MemoryDistributedLock } from "../services/order-service/src/lock/distributedLock";
import { MemoryOrderRepository } from "../services/order-service/src/store/memoryOrderStore";
import { OrderService } from "../services/order-service/src/services/orderService";
import { createOrderApp } from "../services/order-service/src/app";

import { MemoryPaymentRepository } from "../services/payment-service/src/store/memoryPaymentStore";
import { PaymentService } from "../services/payment-service/src/services/paymentService";
import { createPaymentApp } from "../services/payment-service/src/app";
import { signStripePayload } from "../services/payment-service/src/utils/stripeSignature";

import { createGatewayApp } from "../services/api-gateway/src/app";
import { MemorySlidingWindowStore } from "../services/api-gateway/src/middleware/rateLimiter";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

const SAMPLE_ADDRESS = {
  name: "Sara Khan",
  phone: "+923004444444",
  addressText: "House 42, Gulberg II",
  city: "Lahore",
  country: "Pakistan",
  lat: 31.5105,
  lon: 74.3487,
};

describe("Phase 3 — Order Service (gRPC, Outbox, Distributed Lock) & Payment Service (Stripe Webhooks, Ledger)", () => {
  const WEBHOOK_SECRET = "whsec_bhookbox_test_secret_123";

  let authServer: http.Server;
  let orderServer: http.Server;
  let paymentServer: http.Server;
  let gatewayServer: http.Server;
  let catalogGrpcServer: grpc.Server;
  let catalogGrpcClient: GrpcCatalogClient;
  let gatewayUrl: string;

  let orderService: OrderService;
  let orderRepo: MemoryOrderRepository;
  let eventBus: InMemoryEventBus;

  let customerToken: string;
  let ownerToken: string;
  let adminToken: string;

  let rest1Id: string;
  let rest2Id: string;
  let biryaniId: string;
  let pizzaId: string;
  let createdOrderId: string;
  let createdSubOrderId: string;

  beforeAll(async () => {
    // 1. Auth Service
    const keys = createKeyPairBundle();
    const authRepo = new MemoryAuthRepository();
    const authCache = new MemorySessionCache();
    const authService = new AuthService(authRepo, authCache, keys);
    authServer = http.createServer(createAuthApp({ authService, keys, cache: authCache }));
    const authPort = await listen(authServer);

    const passHash = await bcrypt.hash("Pass@1234", 10);
    const ownerUser = await authRepo.createUser({ fullName: "Owner", email: "owner@bb.dev", passwordHash: passHash, role: "owner", isVerified: true });
    await authRepo.createUser({ fullName: "Admin", email: "admin@bb.dev", passwordHash: passHash, role: "superAdmin", isVerified: true });
    await authRepo.createUser({ fullName: "Customer", email: "cust@bb.dev", passwordHash: passHash, role: "customer", isVerified: true });

    // 2. Catalog Service (gRPC Server for live price verification)
    eventBus = new InMemoryEventBus();
    const catalogService = new CatalogService(new MemoryCatalogRepository(), new MemoryCatalogCache(), eventBus);

    const r1 = await catalogService.createRestaurant(ownerUser.id, {
      name: "Spice Route",
      addressText: "Gulberg",
      city: "Lahore",
      lat: 31.5123,
      lon: 74.3519,
      cuisines: ["Pakistani"],
    });
    await catalogService.approveRestaurant(r1.id, true);
    rest1Id = r1.id;

    const m1 = await catalogService.addMenuItem(r1.id, { id: ownerUser.id, role: "superAdmin" }, {
      name: "Chicken Biryani",
      category: "Rice",
      priceMinor: 65000,
    });
    biryaniId = m1.id;

    const r2 = await catalogService.createRestaurant(ownerUser.id, {
      name: "Crust & Ember",
      addressText: "DHA",
      city: "Lahore",
      lat: 31.4726,
      lon: 74.3765,
      cuisines: ["Pizza"],
    });
    await catalogService.approveRestaurant(r2.id, true);
    rest2Id = r2.id;

    const m2 = await catalogService.addMenuItem(r2.id, { id: ownerUser.id, role: "superAdmin" }, {
      name: "Margherita Pizza",
      category: "Pizza",
      priceMinor: 120000,
    });
    pizzaId = m2.id;

    catalogGrpcServer = createCatalogGrpcServer(catalogService);
    const catalogGrpcPort = await startCatalogGrpcServer(catalogGrpcServer, 0);
    catalogGrpcClient = new GrpcCatalogClient(`127.0.0.1:${catalogGrpcPort}`);

    // 3. Order Service (connected to real gRPC Catalog client + Outbox + Distributed Lock)
    orderRepo = new MemoryOrderRepository();
    orderRepo.seedCoupon({
      code: "BHOOK20",
      discountType: "PERCENT",
      discountValue: 20,
      minOrderMinor: 50000,
      maxUses: 100,
      usedCount: 0,
      expiresAt: null,
      isActive: true,
    });
    orderRepo.seedCoupon({
      code: "FLASH1",
      discountType: "FLAT_MINOR",
      discountValue: 25000,
      minOrderMinor: 20000,
      maxUses: 1,
      usedCount: 0,
      expiresAt: null,
      isActive: true,
    });

    orderService = new OrderService(orderRepo, catalogGrpcClient, new MemoryDistributedLock(), eventBus);
    orderServer = http.createServer(createOrderApp(orderService));
    const orderPort = await listen(orderServer);

    // 4. Payment Service (Stripe Webhooks + Double-Entry Ledger)
    const paymentService = new PaymentService(new MemoryPaymentRepository(), eventBus, WEBHOOK_SECRET);
    paymentServer = http.createServer(createPaymentApp(paymentService));
    const paymentPort = await listen(paymentServer);

    // Wire RabbitMQ-style subscription: Payment Service -> Order Service
    eventBus.subscribe(async (routingKey, envelope) => {
      if (routingKey.startsWith("payment.")) {
        await orderService.handlePaymentEvent(routingKey, envelope);
      }
    });

    // 5. API Gateway uniting Auth + Order + Payment
    const { app: gwApp } = createGatewayApp({
      services: {
        auth: `http://127.0.0.1:${authPort}`,
        order: `http://127.0.0.1:${orderPort}`,
        payment: `http://127.0.0.1:${paymentPort}`,
      },
      rateLimitStore: new MemorySlidingWindowStore(),
      authRateLimit: { limit: 50, windowMs: 60_000 },
      apiRateLimit: { limit: 500, windowMs: 60_000 },
    });
    gatewayServer = http.createServer(gwApp);
    const gwPort = await listen(gatewayServer);
    gatewayUrl = `http://127.0.0.1:${gwPort}`;

    const loginAs = async (email: string) => {
      const res = await fetch(`${gatewayUrl}/api/v2/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "Pass@1234" }),
      });
      return ((await res.json()) as any).tokens.accessToken as string;
    };

    customerToken = await loginAs("cust@bb.dev");
    ownerToken = await loginAs("owner@bb.dev");
    adminToken = await loginAs("admin@bb.dev");
  });

  afterAll(async () => {
    catalogGrpcClient?.close();
    catalogGrpcServer?.forceShutdown();
    await new Promise<void>((r) => gatewayServer?.close(() => r()));
    await new Promise<void>((r) => paymentServer?.close(() => r()));
    await new Promise<void>((r) => orderServer?.close(() => r()));
    await new Promise<void>((r) => authServer?.close(() => r()));
  });

  it("verifies live prices via gRPC, splits multi-restaurant order, enforces idempotency, and relays Outbox", async () => {
    const payload = {
      paymentMethod: "ONLINE",
      couponCode: "BHOOK20",
      deliveryAddress: SAMPLE_ADDRESS,
      restaurants: [
        { restaurantId: rest1Id, items: [{ menuId: biryaniId, quantity: 2 }] }, // 130,000
        { restaurantId: rest2Id, items: [{ menuId: pizzaId, quantity: 1 }] },   // 120,000
      ],
    };

    const res1 = await fetch(`${gatewayUrl}/api/v2/orders/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
        "Idempotency-Key": "idem-order-001",
      },
      body: JSON.stringify(payload),
    });
    expect(res1.status).toBe(201);
    const body1 = (await res1.json()) as any;
    expect(body1.deduplicated).toBe(false);
    expect(body1.order.status).toBe("pending_payment");
    expect(body1.order.subOrders).toHaveLength(2);
    // Subtotal: 250,000 | 20% off: 50,000 | Delivery (2 legs * 15,000): 30,000 => Grand Total: 230,000
    expect(body1.order.subtotalMinor).toBe(250000);
    expect(body1.order.discountMinor).toBe(50000);
    expect(body1.order.deliveryFeeMinor).toBe(30000);
    expect(body1.order.grandTotalMinor).toBe(230000);

    createdOrderId = body1.order.id;
    createdSubOrderId = body1.order.subOrders[0].id;

    // Duplicate retry with identical Idempotency-Key -> returns same order (200, deduplicated=true)
    const resDup = await fetch(`${gatewayUrl}/api/v2/orders/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
        "Idempotency-Key": "idem-order-001",
      },
      body: JSON.stringify(payload),
    });
    expect(resDup.status).toBe(200);
    const bodyDup = (await resDup.json()) as any;
    expect(bodyDup.deduplicated).toBe(true);
    expect(bodyDup.order.id).toBe(createdOrderId);

    // Flush Transactional Outbox -> publishes order.placed
    const flushed = await orderService.flushOutbox();
    expect(flushed).toBeGreaterThanOrEqual(1);
    expect(eventBus.published.some((e) => e.routingKey === ROUTING_KEYS.ORDER_PLACED)).toBe(true);
  });

  it("prevents concurrent coupon double-redemption via Distributed Lock (FLASH1 maxUses=1)", async () => {
    const attempts = Array.from({ length: 5 }, (_, i) =>
      fetch(`${gatewayUrl}/api/v2/orders/checkout`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${customerToken}`,
          "Idempotency-Key": `flash-race-${i}`,
        },
        body: JSON.stringify({
          paymentMethod: "COD",
          couponCode: "FLASH1",
          deliveryAddress: SAMPLE_ADDRESS,
          restaurants: [{ restaurantId: rest1Id, items: [{ menuId: biryaniId, quantity: 1 }] }],
        }),
      })
    );

    const results = await Promise.all(attempts);
    const successes = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 409 || r.status === 400);

    expect(successes).toHaveLength(1);
    expect(rejected).toHaveLength(4);
  });

  it("verifies Stripe webhook HMAC signature, deduplicates replays, writes balanced double-entry ledger, and confirms order via CQRS", async () => {
    // 1. Create checkout session in Payment Service
    const payRes = await fetch(`${gatewayUrl}/api/v2/payments/checkout-session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${customerToken}` },
      body: JSON.stringify({
        orderId: createdOrderId,
        amountMinor: 230000,
        currency: "PKR",
      }),
    });
    expect(payRes.status).toBe(201);

    // 2. Forged signature -> rejected with 400
    const webhookBody = JSON.stringify({
      id: "evt_stripe_1001",
      type: "checkout.session.completed",
      data: {
        object: {
          payment_intent: "pi_test_999",
          metadata: { orderId: createdOrderId },
        },
      },
    });

    const forgedRes = await fetch(`${gatewayUrl}/api/v2/payments/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": "t=1700000000,v1=deadbeef",
      },
      body: webhookBody,
    });
    expect(forgedRes.status).toBe(400);

    // 3. Valid HMAC-SHA256 signed webhook through Gateway -> succeeds!
    const validSig = signStripePayload(webhookBody, WEBHOOK_SECRET);
    const okRes = await fetch(`${gatewayUrl}/api/v2/payments/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": validSig,
      },
      body: webhookBody,
    });
    expect(okRes.status).toBe(200);
    const okData = (await okRes.json()) as any;
    expect(okData.deduplicated).toBe(false);
    expect(okData.status).toBe("succeeded");

    // 4. Replaying exact same Stripe webhook event -> safe idempotent no-op!
    const replayRes = await fetch(`${gatewayUrl}/api/v2/payments/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": validSig,
      },
      body: webhookBody,
    });
    expect(replayRes.status).toBe(200);
    const replayData = (await replayRes.json()) as any;
    expect(replayData.deduplicated).toBe(true);

    // 5. Verify Order Service consumed payment.succeeded and confirmed the order!
    const orderCheck = await fetch(`${gatewayUrl}/api/v2/orders/${createdOrderId}`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    expect(orderCheck.status).toBe(200);
    const orderData = (await orderCheck.json()) as any;
    expect(orderData.order.status).toBe("confirmed");

    // 6. Verify balanced Double-Entry Ledger (Customer DEBIT == Platform CREDIT + Restaurant CREDIT)
    const ledgerRes = await fetch(`${gatewayUrl}/api/v2/payments/ledger?orderId=${createdOrderId}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(ledgerRes.status).toBe(200);
    const { entries } = (await ledgerRes.json()) as any;
    expect(entries).toHaveLength(3);
    const debits = entries.filter((e: any) => e.direction === "DEBIT").reduce((s: number, e: any) => s + e.amountMinor, 0);
    const credits = entries.filter((e: any) => e.direction === "CREDIT").reduce((s: number, e: any) => s + e.amountMinor, 0);
    expect(debits).toBe(230000);
    expect(credits).toBe(230000);
  });

  it("enforces kitchen status transitions, emits order.ready_for_pickup, supports cursor pagination & refunds", async () => {
    // Owner moves sub-order: confirmed -> preparing -> ready_for_pickup
    const prepRes = await fetch(`${gatewayUrl}/api/v2/orders/restaurant-orders/${createdSubOrderId}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ status: "preparing" }),
    });
    expect(prepRes.status).toBe(200);

    const readyRes = await fetch(`${gatewayUrl}/api/v2/orders/restaurant-orders/${createdSubOrderId}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ status: "ready_for_pickup" }),
    });
    expect(readyRes.status).toBe(200);
    expect(eventBus.published.some((e) => e.routingKey === ROUTING_KEYS.ORDER_READY_FOR_PICKUP)).toBe(true);

    // Cursor-paginated /me and /admin/all (proving v1's /:id route-swallowing bug is fixed!)
    const meRes = await fetch(`${gatewayUrl}/api/v2/orders/me?limit=1`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    expect(meRes.status).toBe(200);
    const mePage = (await meRes.json()) as any;
    expect(mePage.items).toHaveLength(1);
    expect(mePage.pageInfo.hasNextPage).toBe(true);

    const adminAllRes = await fetch(`${gatewayUrl}/api/v2/orders/admin/all?limit=10`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminAllRes.status).toBe(200);
    const adminAll = (await adminAllRes.json()) as any;
    expect(adminAll.items.length).toBeGreaterThanOrEqual(2);

    // SuperAdmin issues refund -> payment status=refunded & 3 reversing ledger entries appended
    const refundRes = await fetch(`${gatewayUrl}/api/v2/payments/${createdOrderId}/refund`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(refundRes.status).toBe(200);
    const refundData = (await refundRes.json()) as any;
    expect(refundData.payment.status).toBe("refunded");

    const ledgerAfter = await fetch(`${gatewayUrl}/api/v2/payments/ledger?orderId=${createdOrderId}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const { entries: allEntries } = (await ledgerAfter.json()) as any;
    expect(allEntries).toHaveLength(6); // 3 original + 3 reversing
  });
});
