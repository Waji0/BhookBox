import fs from "fs";
import path from "path";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { describe, it, expect, vi } from "vitest";
import {
  encodeCursor,
  decodeCursor,
  buildCursorPage,
  buildOffsetPage,
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
  requestIdMiddleware,
  createErrorHandler,
  createLogger,
} from "@forksquare/shared-utils";
import {
  createAuthMiddleware,
  requireRoles,
  type AccessTokenPayload,
} from "@forksquare/shared-auth";
import {
  EXCHANGES,
  QUEUES,
  ROUTING_KEYS,
  EventEnvelopeSchema,
  OrderPlacedDataSchema,
  CatalogMenuUpsertedDataSchema,
  createEventEnvelope,
} from "@forksquare/shared-events";
import { PROTO_PATHS } from "@forksquare/proto";

describe("Phase 0 — Shared Utils (Pagination, Errors, Middleware)", () => {
  it("encodes and decodes cursor pagination payloads accurately", () => {
    const encoded = encodeCursor({ id: "ord_123", sortValue: "2026-12-16T10:00:00.000Z" });
    const decoded = decodeCursor(encoded);
    expect(decoded).toEqual({ id: "ord_123", sortValue: "2026-12-16T10:00:00.000Z" });
  });

  it("throws ValidationError on malformed cursor", () => {
    expect(() => decodeCursor("not-valid-base64-json!!!")).toThrow(ValidationError);
  });

  it("builds cursor page trimming limit+1 lookahead row", () => {
    const rows = [
      { id: "1", createdAt: 100 },
      { id: "2", createdAt: 90 },
      { id: "3", createdAt: 80 }, // lookahead row for limit=2
    ];
    const page = buildCursorPage(rows, 2, (r) => ({ id: r.id, sortValue: r.createdAt }));
    expect(page.items).toHaveLength(2);
    expect(page.pageInfo.hasNextPage).toBe(true);
    expect(page.pageInfo.nextCursor).not.toBeNull();
    expect(decodeCursor(page.pageInfo.nextCursor!)).toEqual({ id: "2", sortValue: 90 });
  });

  it("builds offset page metadata accurately", () => {
    const page = buildOffsetPage(["a", "b"], 2, 2, 5);
    expect(page.pagination).toEqual({
      page: 2,
      limit: 2,
      total: 5,
      totalPages: 3,
      hasNextPage: true,
      hasPrevPage: true,
    });
  });

  it("attaches X-Request-ID and formats AppError responses", () => {
    const req: any = { headers: {}, originalUrl: "/test" };
    const headers: Record<string, string> = {};
    const res: any = {
      setHeader: (k: string, v: string) => { headers[k] = v; },
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    const next = vi.fn();

    requestIdMiddleware(req, res, next);
    expect(req.requestId).toBeTruthy();
    expect(headers["X-Request-ID"]).toBe(req.requestId);
    expect(next).toHaveBeenCalled();

    const handler = createErrorHandler(createLogger("test-svc"));
    handler(new ValidationError("Bad payload"), req, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        error: expect.objectContaining({ code: "VALIDATION_ERROR", requestId: req.requestId }),
      })
    );
  });
});

describe("Phase 0 — Shared Auth (RS256 JWT + Revocation + RBAC)", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const payload: AccessTokenPayload = {
    sub: crypto.randomUUID(),
    email: "owner@forksquare.dev",
    role: "owner",
    sid: crypto.randomUUID(),
    jti: crypto.randomUUID(),
  };

  it("verifies valid RS256 Bearer token and attaches req.auth", async () => {
    const token = jwt.sign(payload, privateKey, { algorithm: "RS256", expiresIn: "15m" });
    const mw = createAuthMiddleware({ publicKeyOrSecret: publicKey, algorithms: ["RS256"] });
    const req: any = { headers: { authorization: `Bearer ${token}` } };
    const next = vi.fn();

    await mw(req, {} as any, next);
    expect(next).toHaveBeenCalledWith();
    expect(req.auth?.email).toBe("owner@forksquare.dev");
    expect(req.auth?.role).toBe("owner");
  });

  it("rejects revoked sessions with UnauthorizedError", async () => {
    const token = jwt.sign(payload, privateKey, { algorithm: "RS256", expiresIn: "15m" });
    const mw = createAuthMiddleware({
      publicKeyOrSecret: publicKey,
      algorithms: ["RS256"],
      isRevoked: async () => true,
    });
    const req: any = { headers: { authorization: `Bearer ${token}` } };
    const next = vi.fn();

    await mw(req, {} as any, next);
    expect(next.mock.calls[0][0]).toBeInstanceOf(UnauthorizedError);
  });

  it("enforces RBAC via requireRoles", () => {
    const adminOnly = requireRoles("superAdmin");
    const reqOwner: any = { auth: payload };
    const nextDeny = vi.fn();
    adminOnly(reqOwner, {} as any, nextDeny);
    expect(nextDeny.mock.calls[0][0]).toBeInstanceOf(ForbiddenError);

    const ownerOrAdmin = requireRoles("owner", "superAdmin");
    const nextAllow = vi.fn();
    ownerOrAdmin(reqOwner, {} as any, nextAllow);
    expect(nextAllow).toHaveBeenCalledWith();
  });
});

describe("Phase 0 — Shared Events & gRPC Proto Contracts", () => {
  it("creates valid RabbitMQ event envelopes and validates domain schemas", () => {
    const orderData = OrderPlacedDataSchema.parse({
      orderId: crypto.randomUUID(),
      userId: crypto.randomUUID(),
      grandTotalMinor: 49900,
      currency: "INR",
      paymentMethod: "ONLINE",
      restaurantIds: ["rest_1"],
    });

    const envelope = createEventEnvelope({
      eventType: ROUTING_KEYS.ORDER_PLACED,
      producer: "order-service",
      data: orderData,
    });

    expect(() => EventEnvelopeSchema.parse(envelope)).not.toThrow();
    expect(EXCHANGES.EVENTS).toBe("forksquare.events");
    expect(QUEUES.DLQ_ALL).toBe("q.dlq.all");

    const menuData = CatalogMenuUpsertedDataSchema.parse({
      menuId: "menu_1",
      restaurantId: "rest_1",
      restaurantName: "Spice Route",
      city: "Lahore",
      name: "Chicken Biryani",
      description: "Aromatic basmati rice with spiced chicken",
      category: "Main Course",
      cuisines: ["Pakistani", "Biryani"],
      dietaryTags: ["Halal", "Spicy"],
      priceMinor: 65000,
      available: true,
      approve: true,
      location: { lat: 31.5204, lon: 74.3587 },
    });
    expect(menuData.name).toBe("Chicken Biryani");
  });

  it("verifies all gRPC .proto contract files exist", () => {
    for (const protoFile of Object.values(PROTO_PATHS)) {
      expect(fs.existsSync(protoFile)).toBe(true);
      const content = fs.readFileSync(protoFile, "utf8");
      expect(content).toContain('syntax = "proto3";');
    }
  });
});

describe("Phase 0 — Infrastructure Configs Integrity", () => {
  const infraDir = path.resolve(__dirname, "..", "infra");

  it("has valid RabbitMQ definitions with topic exchange & DLX", () => {
    const raw = fs.readFileSync(path.join(infraDir, "rabbitmq", "definitions.json"), "utf8");
    const defs = JSON.parse(raw);
    const exchangeNames = defs.exchanges.map((e: any) => e.name);
    expect(exchangeNames).toContain("forksquare.events");
    expect(exchangeNames).toContain("forksquare.dlx");
    expect(defs.queues.length).toBeGreaterThanOrEqual(6);
  });

  it("has Squid forward-proxy SSRF private network blocklist", () => {
    const squid = fs.readFileSync(path.join(infraDir, "forward-proxy", "squid.conf"), "utf8");
    expect(squid).toContain("127.0.0.0/8");
    expect(squid).toContain("169.254.0.0/16");
    expect(squid).toContain("http_access deny private_nets");
  });

  it("uses brand-new isolated MongoDB database forksquare_v2", () => {
    const mongoInit = fs.readFileSync(path.join(infraDir, "db-init", "mongo", "01-init.js"), "utf8");
    expect(mongoInit).toContain('getSiblingDB("forksquare_v2")');
    expect(mongoInit).toContain("2dsphere");
    expect(mongoInit).toContain("expireAfterSeconds");
  });
});
