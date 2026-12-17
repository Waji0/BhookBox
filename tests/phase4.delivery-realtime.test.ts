import http from "http";
import bcrypt from "bcryptjs";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { io as createSocketClient, type Socket } from "socket.io-client";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PROTO_PATHS } from "@bhookbox/proto";
import { ROUTING_KEYS } from "@bhookbox/shared-events";

import { createKeyPairBundle } from "../services/auth-service/src/config/keys";
import { MemoryAuthRepository, MemorySessionCache } from "../services/auth-service/src/store/memoryStore";
import { AuthService } from "../services/auth-service/src/services/authService";
import { createAuthApp } from "../services/auth-service/src/app";

import { InMemoryEventBus } from "../services/catalog-service/src/store/memoryStore";
import { MemoryDeliveryRepository } from "../services/delivery-service/src/store/memoryDeliveryStore";
import { MemoryRiderGeoIndex } from "../services/delivery-service/src/geo/riderGeoIndex";
import { MemoryDeliveryLock } from "../services/delivery-service/src/lock/deliveryLock";
import { DeliveryService } from "../services/delivery-service/src/services/deliveryService";
import { attachDeliveryWebSocket } from "../services/delivery-service/src/ws/deliverySocket";
import { createDeliveryApp } from "../services/delivery-service/src/app";
import {
  createDeliveryGrpcServer,
  startDeliveryGrpcServer,
} from "../services/delivery-service/src/grpc/deliveryGrpcServer";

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

describe("Phase 4 — Delivery & Real-Time GPS Tracking (Redis GEO, Locks, WebSockets, OTP, gRPC)", () => {
  let authServer: http.Server;
  let deliveryServer: http.Server;
  let gatewayServer: http.Server;
  let deliveryGrpcServer: grpc.Server;
  let deliveryGrpcClient: any;
  let deliveryService: DeliveryService;
  let eventBus: InMemoryEventBus;

  let gatewayUrl: string;
  let deliveryWsUrl: string;

  let adminToken: string;
  let customerToken: string;
  const riderTokens: string[] = [];
  const riderIds: string[] = [];

  const testOrderId = "11111111-1111-4111-8111-111111111111";
  let winningRiderIdx = -1;
  let winningAssignmentId = "";

  beforeAll(async () => {
    // 1. Auth Service + 5 riders + 1 customer + 1 admin
    const keys = createKeyPairBundle();
    const authRepo = new MemoryAuthRepository();
    const authCache = new MemorySessionCache();
    const authService = new AuthService(authRepo, authCache, keys);
    authServer = http.createServer(createAuthApp({ authService, keys, cache: authCache }));
    const authPort = await listen(authServer);

    const passHash = await bcrypt.hash("Pass@1234", 10);
    await authRepo.createUser({ fullName: "Admin", email: "admin@bb.dev", passwordHash: passHash, role: "superAdmin", isVerified: true });
    await authRepo.createUser({ fullName: "Customer", email: "cust@bb.dev", passwordHash: passHash, role: "customer", isVerified: true });

    for (let i = 1; i <= 5; i++) {
      const r = await authRepo.createUser({
        fullName: `Rider ${i}`,
        email: `rider${i}@bb.dev`,
        passwordHash: passHash,
        role: "rider",
        isVerified: true,
      });
      riderIds.push(r.id);
    }

    // 2. Delivery Service (HTTP + Socket.IO + gRPC)
    eventBus = new InMemoryEventBus();
    let svcRef: DeliveryService | null = null;
    deliveryServer = http.createServer();
    const { emitter } = attachDeliveryWebSocket(deliveryServer, {
      onRiderLocation: async (riderId, lat, lon) => {
        await svcRef?.updateRiderLocation(riderId, { lat, lon });
      },
    });

    deliveryService = new DeliveryService(
      new MemoryDeliveryRepository(),
      new MemoryRiderGeoIndex(),
      new MemoryDeliveryLock(),
      eventBus,
      emitter
    );
    svcRef = deliveryService;
    deliveryServer.on("request", createDeliveryApp(deliveryService));
    const deliveryPort = await listen(deliveryServer);
    deliveryWsUrl = `http://127.0.0.1:${deliveryPort}`;

    deliveryGrpcServer = createDeliveryGrpcServer(deliveryService);
    const grpcPort = await startDeliveryGrpcServer(deliveryGrpcServer, 0);
    const pkgDef = protoLoader.loadSync(PROTO_PATHS.DELIVERY, {
      keepCase: true,
      longs: Number,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const proto = grpc.loadPackageDefinition(pkgDef) as any;
    deliveryGrpcClient = new proto.bhookbox.delivery.v1.DeliveryService(
      `127.0.0.1:${grpcPort}`,
      grpc.credentials.createInsecure()
    );

    // 3. API Gateway
    const { app: gwApp } = createGatewayApp({
      services: {
        auth: `http://127.0.0.1:${authPort}`,
        delivery: `http://127.0.0.1:${deliveryPort}`,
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

    adminToken = await loginAs("admin@bb.dev");
    customerToken = await loginAs("cust@bb.dev");
    for (let i = 1; i <= 5; i++) {
      riderTokens.push(await loginAs(`rider${i}@bb.dev`));
    }
  });

  afterAll(async () => {
    deliveryGrpcClient?.close();
    deliveryGrpcServer?.forceShutdown();
    await new Promise<void>((r) => gatewayServer?.close(() => r()));
    await new Promise<void>((r) => deliveryServer?.close(() => r()));
    await new Promise<void>((r) => authServer?.close(() => r()));
  });

  it("handles Rider Vehicle KYC registration and SuperAdmin approval with RBAC", async () => {
    // Customer cannot register a delivery vehicle -> 403
    const denied = await fetch(`${gatewayUrl}/api/v2/delivery/vehicles`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${customerToken}` },
      body: JSON.stringify({
        companyName: "Honda",
        model: "CD 70",
        year: "2025",
        registrationNumber: "REG-1",
        numberPlate: "LED-100",
      }),
    });
    expect(denied.status).toBe(403);

    // Rider 1 registers vehicle -> approve=false
    const reg = await fetch(`${gatewayUrl}/api/v2/delivery/vehicles`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${riderTokens[0]}` },
      body: JSON.stringify({
        companyName: "Honda",
        model: "CD 70",
        year: "2025",
        registrationNumber: "REG-LED-2026",
        numberPlate: "LED-2026",
      }),
    });
    expect(reg.status).toBe(201);
    const { vehicle } = (await reg.json()) as any;
    expect(vehicle.approve).toBe(false);

    // SuperAdmin approves vehicle
    const approve = await fetch(`${gatewayUrl}/api/v2/delivery/admin/vehicles/${vehicle.id}/approve`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ approve: true }),
    });
    expect(approve.status).toBe(200);
    expect(((await approve.json()) as any).vehicle.approve).toBe(true);
  });

  it("dispatches via GEO index and prevents double-accept race condition across 5 concurrent riders", async () => {
    // All 5 riders go online within 2km of Spice Route Gulberg (31.5123, 74.3519)
    for (let i = 0; i < 5; i++) {
      const shiftRes = await fetch(`${gatewayUrl}/api/v2/delivery/riders/shift`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${riderTokens[i]}` },
        body: JSON.stringify({
          online: true,
          lat: 31.512 + i * 0.001,
          lon: 74.351 + i * 0.001,
        }),
      });
      expect(shiftRes.status).toBe(200);
    }

    // Trigger dispatch (simulating RabbitMQ order.ready_for_pickup consumer)
    const { assignment, broadcastedCount } = await deliveryService.dispatchForReadyOrder({
      orderId: testOrderId,
      subOrderId: "22222222-2222-4222-8222-222222222222",
      restaurantId: "rest-spice-route",
      restaurantName: "Spice Route",
      pickupLocation: { lat: 31.5123, lon: 74.3519 },
      dropoffLocation: { lat: 31.501, lon: 74.342 },
      isCod: true,
      amountToCollectMinor: 65000,
    });
    expect(broadcastedCount).toBe(5);
    winningAssignmentId = assignment.id;

    // 5 riders simultaneously race to accept the exact same assignment!
    const raceResults = await Promise.all(
      riderTokens.map((token, idx) =>
        fetch(`${gatewayUrl}/api/v2/delivery/assignments/${winningAssignmentId}/accept`, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${token}` },
        }).then((res) => ({ idx, status: res.status }))
      )
    );

    const winners = raceResults.filter((r) => r.status === 200);
    const conflicts = raceResults.filter((r) => r.status === 409);

    expect(winners).toHaveLength(1);
    expect(conflicts).toHaveLength(4);
    winningRiderIdx = winners[0].idx;
  });

  it("streams real-time GPS over WebSockets (/ws/delivery), persists breadcrumbs, enforces 6-digit OTP & supports chat", async () => {
    const winningToken = riderTokens[winningRiderIdx];
    const winningRiderId = riderIds[winningRiderIdx];

    // Connect Customer & Rider over real Socket.IO WebSockets
    const customerSocket: Socket = createSocketClient(deliveryWsUrl, {
      path: "/ws/delivery",
      transports: ["websocket"],
    });
    const riderSocket: Socket = createSocketClient(deliveryWsUrl, {
      path: "/ws/delivery",
      transports: ["websocket"],
    });

    try {
      await Promise.all([
        new Promise<void>((res) => customerSocket.on("connect", () => res())),
        new Promise<void>((res) => riderSocket.on("connect", () => res())),
      ]);

      customerSocket.emit("join:order", testOrderId);
      await new Promise((r) => setTimeout(r, 50));

      // Listen for real-time GPS update on customer socket
      const locPromise = new Promise<any>((resolve) => {
        customerSocket.once("delivery:location_updated", resolve);
      });

      riderSocket.emit("rider:location", {
        riderId: winningRiderId,
        lat: 31.508,
        lon: 74.347,
      });

      const liveUpdate = await locPromise;
      expect(liveUpdate.orderId).toBe(testOrderId);
      expect(liveUpdate.lat).toBe(31.508);
      expect(liveUpdate.etaMinutes).toBeGreaterThanOrEqual(2);

      // Verify tracking REST snapshot persisted the breadcrumb
      const trackRes = await fetch(`${gatewayUrl}/api/v2/delivery/track/${testOrderId}`, {
        headers: { Authorization: `Bearer ${customerToken}` },
      });
      expect(trackRes.status).toBe(200);
      const trackData = (await trackRes.json()) as any;
      expect(trackData.breadcrumbs).toHaveLength(1);
      expect(trackData.latestLocation.lat).toBe(31.508);

      // Advance state machine: accepted -> arrived_at_restaurant -> picked_up (generates 6-digit OTP!)
      const s1 = await fetch(`${gatewayUrl}/api/v2/delivery/assignments/${winningAssignmentId}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${winningToken}` },
        body: JSON.stringify({ status: "arrived_at_restaurant" }),
      });
      expect(s1.status).toBe(200);

      const s2 = await fetch(`${gatewayUrl}/api/v2/delivery/assignments/${winningAssignmentId}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${winningToken}` },
        body: JSON.stringify({ status: "picked_up" }),
      });
      expect(s2.status).toBe(200);
      const { devDeliveryOtp } = (await s2.json()) as any;
      expect(devDeliveryOtp).toMatch(/^\d{6}$/);

      // In-app order chat
      const chatRes = await fetch(`${gatewayUrl}/api/v2/delivery/chat/${testOrderId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${winningToken}` },
        body: JSON.stringify({ message: "I am outside your gate!" }),
      });
      expect(chatRes.status).toBe(201);

      // Wrong OTP is rejected with 400
      const badOtp = await fetch(`${gatewayUrl}/api/v2/delivery/assignments/${winningAssignmentId}/verify-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${winningToken}` },
        body: JSON.stringify({ otp: "000000" }),
      });
      expect(badOtp.status).toBe(400);

      // Correct 6-digit OTP completes delivery and emits delivery.completed
      const goodOtp = await fetch(`${gatewayUrl}/api/v2/delivery/assignments/${winningAssignmentId}/verify-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${winningToken}` },
        body: JSON.stringify({ otp: devDeliveryOtp }),
      });
      expect(goodOtp.status).toBe(200);
      const completed = (await goodOtp.json()) as any;
      expect(completed.assignment.status).toBe("delivered");
      expect(completed.assignment.isOtpVerified).toBe(true);
      expect(completed.assignment.codStatus).toBe("collected");
      expect(eventBus.published.some((e) => e.routingKey === ROUTING_KEYS.DELIVERY_COMPLETED)).toBe(true);

      // Rider dashboard reflects completed delivery & earnings
      const dashRes = await fetch(`${gatewayUrl}/api/v2/delivery/dashboard`, {
        headers: { Authorization: `Bearer ${winningToken}` },
      });
      expect(dashRes.status).toBe(200);
      const { dashboard } = (await dashRes.json()) as any;
      expect(dashboard.completedCount).toBe(1);
      expect(dashboard.totalEarningsMinor).toBeGreaterThanOrEqual(12000);
    } finally {
      customerSocket.disconnect();
      riderSocket.disconnect();
    }
  });

  it("estimates distance, ETA, dynamic fee & live nearby riders over real gRPC DeliveryService", async () => {
    const resp: any = await new Promise((resolve, reject) =>
      deliveryGrpcClient.EstimateDeliveryEta(
        {
          pickup_lat: 31.5123,
          pickup_lon: 74.3519,
          dropoff_lat: 31.4726,
          dropoff_lon: 74.3765,
        },
        (err: any, r: any) => (err ? reject(err) : resolve(r))
      )
    );
    expect(resp.distance_km).toBeGreaterThan(4);
    expect(resp.estimated_minutes).toBeGreaterThanOrEqual(15);
    expect(resp.delivery_fee_minor).toBeGreaterThanOrEqual(15000);
    // 4 other riders are still online in the GEO index!
    expect(resp.nearby_riders_count).toBe(4);
  });
});
