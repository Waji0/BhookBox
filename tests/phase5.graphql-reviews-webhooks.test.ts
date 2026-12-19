import http from "http";
import bcrypt from "bcryptjs";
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
import { createCatalogApp } from "../services/catalog-service/src/app";

import { MemoryReviewRepository } from "../services/review-analytics-service/src/store/memoryStore";
import { ReviewAnalyticsService } from "../services/review-analytics-service/src/services/reviewAnalyticsService";
import { createReviewAnalyticsApp } from "../services/review-analytics-service/src/app";

import { NotificationWebhookService } from "../services/notification-webhook-service/src/services/notificationWebhookService";
import { createNotificationWebhookApp } from "../services/notification-webhook-service/src/app";
import { verifyWebhookSignature } from "../services/notification-webhook-service/src/utils/ssrfGuard";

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

describe("Phase 5 — GraphQL BFF, Verified Reviews & CQRS Analytics, Outbound Signed Webhooks", () => {
  let authServer: http.Server;
  let catalogServer: http.Server;
  let reviewServer: http.Server;
  let notifServer: http.Server;
  let gatewayServer: http.Server;
  let mockPosServer: http.Server;

  let gatewayUrl: string;
  let mockPosUrl: string;
  let reviewService: ReviewAnalyticsService;
  let notifService: NotificationWebhookService;

  let customerToken: string;
  let ownerToken: string;
  let adminToken: string;
  let restaurantId: string;

  // Mock POS receiver state (fails attempt #1 with 500, succeeds on attempt #2!)
  let posAttempts = 0;
  let lastPosRawBody = "";
  let lastPosSignature = "";

  beforeAll(async () => {
    // 1. Auth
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

    // 2. Catalog (1 approved restaurant + 1 dish for GraphQL BFF aggregation)
    const catalogService = new CatalogService(
      new MemoryCatalogRepository(),
      new MemoryCatalogCache(),
      new InMemoryEventBus()
    );
    const rest = await catalogService.createRestaurant(ownerUser.id, {
      name: "Spice Route",
      description: "Lahori Biryani & Karahi",
      addressText: "Gulberg",
      city: "Lahore",
      lat: 31.5123,
      lon: 74.3519,
      cuisines: ["Pakistani", "Biryani"],
    });
    await catalogService.approveRestaurant(rest.id, true);
    restaurantId = rest.id;
    await catalogService.addMenuItem(rest.id, { id: ownerUser.id, role: "superAdmin" }, {
      name: "Chicken Biryani",
      description: "Aromatic saffron biryani",
      category: "Rice",
      priceMinor: 65000,
      dietaryTags: ["Halal", "Spicy"],
    });
    catalogServer = http.createServer(createCatalogApp(catalogService));
    const catalogPort = await listen(catalogServer);

    // 3. Review & CQRS Analytics
    reviewService = new ReviewAnalyticsService(new MemoryReviewRepository());
    reviewServer = http.createServer(createReviewAnalyticsApp(reviewService));
    const reviewPort = await listen(reviewServer);

    // 4. Notification & Outbound Webhooks
    notifService = new NotificationWebhookService({
      allowLocalhostWebhooks: true,
      retryDelaysMs: [10, 20, 30],
    });
    notifServer = http.createServer(createNotificationWebhookApp(notifService));
    const notifPort = await listen(notifServer);

    // 5. Mock External Restaurant POS Receiver
    mockPosServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        posAttempts += 1;
        lastPosRawBody = Buffer.concat(chunks).toString("utf8");
        lastPosSignature = String(req.headers["x-bhookbox-signature"] ?? "");
        if (posAttempts === 1) {
          res.writeHead(500);
          res.end("Transient POS error");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    const posPort = await listen(mockPosServer);
    mockPosUrl = `http://127.0.0.1:${posPort}/pos-webhook`;

    // 6. API Gateway + GraphQL BFF
    const { app: gwApp } = createGatewayApp({
      services: {
        auth: `http://127.0.0.1:${authPort}`,
        catalog: `http://127.0.0.1:${catalogPort}`,
        review: `http://127.0.0.1:${reviewPort}`,
        notification: `http://127.0.0.1:${notifPort}`,
      },
      rateLimitStore: new MemorySlidingWindowStore(),
      authRateLimit: { limit: 100, windowMs: 60_000 },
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
    await new Promise<void>((r) => mockPosServer?.close(() => r()));
    await new Promise<void>((r) => gatewayServer?.close(() => r()));
    await new Promise<void>((r) => notifServer?.close(() => r()));
    await new Promise<void>((r) => reviewServer?.close(() => r()));
    await new Promise<void>((r) => catalogServer?.close(() => r()));
    await new Promise<void>((r) => authServer?.close(() => r()));
  });

  it("creates verified reviews, blocks duplicates (409), supports owner replies & CQRS KPI projections", async () => {
    const createRes = await fetch(`${gatewayUrl}/api/v2/reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${customerToken}` },
      body: JSON.stringify({
        userName: "Sara Khan",
        orderId: "ord-100",
        targetType: "restaurant",
        targetId: restaurantId,
        rating: 5,
        comment: "Best biryani in Lahore!",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as any;
    expect(created.summary.averageRating).toBe(5);

    // Duplicate review for same order + targetType -> 409
    const dupRes = await fetch(`${gatewayUrl}/api/v2/reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${customerToken}` },
      body: JSON.stringify({
        userName: "Sara Khan",
        orderId: "ord-100",
        targetType: "restaurant",
        targetId: restaurantId,
        rating: 4,
        comment: "Duplicate attempt",
      }),
    });
    expect(dupRes.status).toBe(409);

    // Owner replies to review
    const replyRes = await fetch(`${gatewayUrl}/api/v2/reviews/${created.review.id}/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ reply: "Thank you Sara! See you again soon." }),
    });
    expect(replyRes.status).toBe(200);

    // Simulate RabbitMQ domain events updating CQRS Analytics read model
    reviewService.handleDomainEvent(ROUTING_KEYS.ORDER_PLACED, {
      data: { grandTotalMinor: 230000, restaurantIds: [restaurantId] },
    });
    reviewService.handleDomainEvent(ROUTING_KEYS.ORDER_CONFIRMED, { data: {} });
    reviewService.handleDomainEvent(ROUTING_KEYS.PAYMENT_SUCCEEDED, { data: { amountMinor: 230000 } });
    reviewService.handleDomainEvent(ROUTING_KEYS.DELIVERY_COMPLETED, { data: {} });

    // Customer blocked from admin overview -> 403
    const custAnalytics = await fetch(`${gatewayUrl}/api/v2/analytics/admin/overview`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    expect(custAnalytics.status).toBe(403);

    // SuperAdmin sees instant pre-aggregated CQRS KPIs
    const adminAnalytics = await fetch(`${gatewayUrl}/api/v2/analytics/admin/overview`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminAnalytics.status).toBe(200);
    const { overview } = (await adminAnalytics.json()) as any;
    expect(overview.totalOrders).toBe(1);
    expect(overview.gmvMinor).toBe(230000);
    expect(overview.completedDeliveries).toBe(1);
  });

  it("blocks SSRF webhook targets, signs outbound partner POS webhooks with HMAC-SHA256 & retries failures", async () => {
    // 1. SSRF attempt to AWS/cloud metadata IP -> blocked with 400
    const ssrfRes = await fetch(`${gatewayUrl}/api/v2/webhooks/endpoints`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        restaurantId,
        url: "http://169.254.169.254/latest/meta-data",
        events: ["order.placed"],
      }),
    });
    expect(ssrfRes.status).toBe(400);

    // 2. Register mock POS receiver (explicitly opted-in for localhost test)
    const regRes = await fetch(`${gatewayUrl}/api/v2/webhooks/endpoints`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        restaurantId,
        url: mockPosUrl,
        events: ["order.placed"],
        allowLocalForTest: true,
      }),
    });
    expect(regRes.status).toBe(201);
    const { endpoint } = (await regRes.json()) as any;
    expect(endpoint.signingSecret).toMatch(/^whsec_bb_/);

    // 3. Dispatch event -> attempt #1 fails (500), automatic retry #2 succeeds (200)!
    const logs = await notifService.dispatchWebhookEvent("order.placed", {
      orderId: "ord-100",
      grandTotalMinor: 230000,
    });
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe("delivered");
    expect(logs[0].attempts).toBe(2);

    // 4. Verify POS receiver can cryptographically validate HMAC-SHA256 signature
    expect(verifyWebhookSignature(lastPosRawBody, lastPosSignature, endpoint.signingSecret)).toBe(true);
    expect(verifyWebhookSignature(lastPosRawBody, lastPosSignature, "wrong_secret")).toBe(false);
  });

  it("aggregates Restaurant + Menus + Reviews in 1 GraphQL BFF query and enforces RBAC on adminDashboard", async () => {
    // 1. Single GraphQL query replaces 2+ REST calls!
    const gqlRes = await fetch(`${gatewayUrl}/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `
          query GetRestaurant($id: ID!) {
            restaurantPage(id: $id) {
              restaurant { id name city }
              menus { name priceMinor }
              ratingSummary { averageRating reviewCount }
              reviews { userName rating comment ownerReply }
            }
          }
        `,
        variables: { id: restaurantId },
      }),
    });
    expect(gqlRes.status).toBe(200);
    const gqlBody = (await gqlRes.json()) as any;
    expect(gqlBody.errors).toBeUndefined();
    expect(gqlBody.data.restaurantPage.restaurant.name).toBe("Spice Route");
    expect(gqlBody.data.restaurantPage.menus).toHaveLength(1);
    expect(gqlBody.data.restaurantPage.ratingSummary.averageRating).toBe(5);
    expect(gqlBody.data.restaurantPage.reviews[0].ownerReply).toContain("Thank you Sara");

    // 2. Customer blocked from adminDashboard GraphQL query -> 403
    const deniedAdmin = await fetch(`${gatewayUrl}/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${customerToken}` },
      body: JSON.stringify({ query: `{ adminDashboard { overview { totalOrders } } }` }),
    });
    expect(deniedAdmin.status).toBe(403);

    // 3. SuperAdmin gets CQRS overview + all 8 circuit breakers in 1 GraphQL query!
    const okAdmin = await fetch(`${gatewayUrl}/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        query: `{ adminDashboard { overview { totalOrders gmvMinor } circuits { name state } } }`,
      }),
    });
    expect(okAdmin.status).toBe(200);
    const adminBody = (await okAdmin.json()) as any;
    expect(adminBody.data.adminDashboard.overview.gmvMinor).toBe(230000);
    expect(adminBody.data.adminDashboard.circuits).toHaveLength(8);
  });
});
