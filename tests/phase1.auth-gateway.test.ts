import http from "http";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PROTO_PATHS } from "@bhookbox/proto";
import { createKeyPairBundle } from "../services/auth-service/src/config/keys";
import { MemoryAuthRepository, MemorySessionCache } from "../services/auth-service/src/store/memoryStore";
import { AuthService } from "../services/auth-service/src/services/authService";
import { createAuthApp } from "../services/auth-service/src/app";
import { createAuthGrpcServer, startAuthGrpcServer } from "../services/auth-service/src/grpc/authGrpcServer";
import { createGatewayApp } from "../services/api-gateway/src/app";
import { MemorySlidingWindowStore } from "../services/api-gateway/src/middleware/rateLimiter";
import { CircuitBreaker } from "../services/api-gateway/src/utils/circuitBreaker";

function listenOnEphemeralPort(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

describe("Phase 1 — Auth Service (REST + OAuth + gRPC) & API Gateway", () => {
  let authServer: http.Server;
  let gatewayServer: http.Server;
  let grpcServer: grpc.Server;
  let gatewayUrl: string;
  let grpcClient: any;
  let repo: MemoryAuthRepository;
  let cache: MemorySessionCache;

  beforeAll(async () => {
    const keys = createKeyPairBundle();
    repo = new MemoryAuthRepository();
    cache = new MemorySessionCache();

    // Inject deterministic OAuth exchanger so tests verify full PKCE/state flow without hitting Google
    const authService = new AuthService(repo, cache, keys, async ({ code }) => {
      if (code === "valid-google-code") {
        return {
          provider: "google",
          providerUserId: "google-sub-999",
          email: "oauth.foodie@bhookbox.dev",
          fullName: "OAuth Foodie",
          avatarUrl: "https://example.com/avatar.png",
          emailVerified: true,
        };
      }
      throw new Error("Invalid OAuth code");
    });

    const authApp = createAuthApp({ authService, keys, cache });
    authServer = http.createServer(authApp);
    const authPort = await listenOnEphemeralPort(authServer);

    grpcServer = createAuthGrpcServer(authService);
    const grpcPort = await startAuthGrpcServer(grpcServer, 0);

    const packageDef = protoLoader.loadSync(PROTO_PATHS.AUTH, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const proto = grpc.loadPackageDefinition(packageDef) as any;
    grpcClient = new proto.bhookbox.auth.v1.AuthService(
      `127.0.0.1:${grpcPort}`,
      grpc.credentials.createInsecure()
    );

    const { app: gwApp } = createGatewayApp({
      services: { auth: `http://127.0.0.1:${authPort}` },
      rateLimitStore: new MemorySlidingWindowStore(),
      authRateLimit: { limit: 30, windowMs: 60_000 },
      apiRateLimit: { limit: 200, windowMs: 60_000 },
      isTokenRevoked: (payload) => cache.isTokenOrSessionRevoked(payload.jti, payload.sid),
    });

    gatewayServer = http.createServer(gwApp);
    const gwPort = await listenOnEphemeralPort(gatewayServer);
    gatewayUrl = `http://127.0.0.1:${gwPort}`;
  });

  afterAll(async () => {
    grpcClient?.close();
    grpcServer?.forceShutdown();
    await new Promise<void>((r) => gatewayServer?.close(() => r()));
    await new Promise<void>((r) => authServer?.close(() => r()));
  });

  it("exposes Gateway /health and Auth RS256 /.well-known/jwks.json", async () => {
    const healthRes = await fetch(`${gatewayUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as any;
    expect(health.service).toBe("api-gateway");
    expect(health.circuits[0].state).toBe("CLOSED");

    const jwksRes = await fetch(`${gatewayUrl}/api/v2/auth/.well-known/jwks.json`);
    expect(jwksRes.status).toBe(200);
    const jwks = (await jwksRes.json()) as any;
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0].alg).toBe("RS256");
  });

  it("handles signup, duplicate email 409, email verification, profile & saved addresses", async () => {
    const signupRes = await fetch(`${gatewayUrl}/api/v2/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Sara Khan",
        email: "sara@bhookbox.dev",
        password: "Password@123",
        phone: "+923001234567",
      }),
    });
    expect(signupRes.status).toBe(201);
    const signupData = (await signupRes.json()) as any;
    expect(signupData.user.role).toBe("customer");
    expect(signupData.user.isVerified).toBe(false);
    expect(signupData.tokens.accessToken).toBeTruthy();

    // Duplicate email -> 409
    const dupRes = await fetch(`${gatewayUrl}/api/v2/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Sara Duplicate",
        email: "sara@bhookbox.dev",
        password: "Password@123",
      }),
    });
    expect(dupRes.status).toBe(409);

    // Verify email
    const verifyRes = await fetch(`${gatewayUrl}/api/v2/auth/verify-email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: signupData.devVerificationCode }),
    });
    expect(verifyRes.status).toBe(200);
    const verified = (await verifyRes.json()) as any;
    expect(verified.user.isVerified).toBe(true);

    // Add & list saved address via Gateway JWT verification
    const addrRes = await fetch(`${gatewayUrl}/api/v2/auth/addresses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${signupData.tokens.accessToken}`,
      },
      body: JSON.stringify({
        label: "Home",
        addressText: "House 12, Gulberg II",
        city: "Lahore",
        country: "Pakistan",
        lat: 31.51,
        lon: 74.34,
        isDefault: true,
      }),
    });
    expect(addrRes.status).toBe(201);

    const listAddrRes = await fetch(`${gatewayUrl}/api/v2/auth/addresses`, {
      headers: { Authorization: `Bearer ${signupData.tokens.accessToken}` },
    });
    expect(listAddrRes.status).toBe(200);
    const listAddr = (await listAddrRes.json()) as any;
    expect(listAddr.addresses).toHaveLength(1);
    expect(listAddr.addresses[0].city).toBe("Lahore");
  });

  it("rotates refresh tokens and revokes entire session family on token reuse attack", async () => {
    const loginRes = await fetch(`${gatewayUrl}/api/v2/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "sara@bhookbox.dev", password: "Password@123" }),
    });
    expect(loginRes.status).toBe(200);
    const loginData = (await loginRes.json()) as any;
    const oldRefresh = loginData.tokens.refreshToken;

    // 1. Legitimate rotation
    const rotRes = await fetch(`${gatewayUrl}/api/v2/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: oldRefresh }),
    });
    expect(rotRes.status).toBe(200);
    const rotData = (await rotRes.json()) as any;
    expect(rotData.tokens.refreshToken).not.toBe(oldRefresh);

    // 2. Attacker replays oldRefresh -> triggers family revocation!
    const attackRes = await fetch(`${gatewayUrl}/api/v2/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: oldRefresh }),
    });
    expect(attackRes.status).toBe(401);

    // 3. Even the newly rotated access & refresh tokens are now revoked
    const meRes = await fetch(`${gatewayUrl}/api/v2/auth/me`, {
      headers: { Authorization: `Bearer ${rotData.tokens.accessToken}` },
    });
    expect(meRes.status).toBe(401);
  });

  it("supports OAuth 2.0 + PKCE Google flow and blocks CSRF state mismatch", async () => {
    const startRes = await fetch(`${gatewayUrl}/api/v2/auth/oauth/google?role=owner`);
    expect(startRes.status).toBe(200);
    const { authorizationUrl, state } = (await startRes.json()) as any;
    expect(authorizationUrl).toContain("code_challenge_method=S256");

    // CSRF tampered state -> 401
    const csrfRes = await fetch(
      `${gatewayUrl}/api/v2/auth/oauth/google/callback?code=valid-google-code&state=tampered-state`
    );
    expect(csrfRes.status).toBe(401);

    // Valid state -> creates verified passwordless OAuth user with role=owner
    const cbRes = await fetch(
      `${gatewayUrl}/api/v2/auth/oauth/google/callback?code=valid-google-code&state=${encodeURIComponent(state)}`
    );
    expect(cbRes.status).toBe(200);
    const cbData = (await cbRes.json()) as any;
    expect(cbData.user.email).toBe("oauth.foodie@bhookbox.dev");
    expect(cbData.user.role).toBe("owner");
    expect(cbData.user.isVerified).toBe(true);
  });

  it("enforces RBAC on /admin/users and supports cursor pagination", async () => {
    // Customer is blocked with 403
    const custLogin = await fetch(`${gatewayUrl}/api/v2/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "sara@bhookbox.dev", password: "Password@123" }),
    });
    const custData = (await custLogin.json()) as any;

    const deniedRes = await fetch(`${gatewayUrl}/api/v2/auth/admin/users`, {
      headers: { Authorization: `Bearer ${custData.tokens.accessToken}` },
    });
    expect(deniedRes.status).toBe(403);

    // Create a SuperAdmin directly in repo and sign in
    const bcrypt = await import("bcryptjs");
    await repo.createUser({
      fullName: "Super Admin",
      email: "admin@bhookbox.dev",
      passwordHash: await bcrypt.hash("Admin@1234", 10),
      role: "superAdmin",
      isVerified: true,
    });

    const adminLogin = await fetch(`${gatewayUrl}/api/v2/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "admin@bhookbox.dev", password: "Admin@1234" }),
    });
    const adminData = (await adminLogin.json()) as any;

    // Page 1 (limit=2)
    const p1Res = await fetch(`${gatewayUrl}/api/v2/auth/admin/users?limit=2`, {
      headers: { Authorization: `Bearer ${adminData.tokens.accessToken}` },
    });
    expect(p1Res.status).toBe(200);
    const p1 = (await p1Res.json()) as any;
    expect(p1.items).toHaveLength(2);
    expect(p1.pageInfo.hasNextPage).toBe(true);
    expect(p1.pageInfo.nextCursor).toBeTruthy();

    // Page 2 using cursor -> zero overlap with Page 1
    const p2Res = await fetch(
      `${gatewayUrl}/api/v2/auth/admin/users?limit=2&cursor=${encodeURIComponent(p1.pageInfo.nextCursor)}`,
      { headers: { Authorization: `Bearer ${adminData.tokens.accessToken}` } }
    );
    expect(p2Res.status).toBe(200);
    const p2 = (await p2Res.json()) as any;
    expect(p2.items.length).toBeGreaterThanOrEqual(1);
    const p1Ids = new Set(p1.items.map((u: any) => u.id));
    for (const u of p2.items) {
      expect(p1Ids.has(u.id)).toBe(false);
    }
  });

  it("verifies tokens and fetches users over real gRPC AuthService, and respects instant logout revocation", async () => {
    const loginRes = await fetch(`${gatewayUrl}/api/v2/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "sara@bhookbox.dev", password: "Password@123" }),
    });
    const { user, tokens } = (await loginRes.json()) as any;

    // gRPC VerifyToken -> valid
    const verifyRes: any = await new Promise((resolve, reject) =>
      grpcClient.VerifyToken({ access_token: tokens.accessToken }, (err: any, resp: any) =>
        err ? reject(err) : resolve(resp)
      )
    );
    expect(verifyRes.valid).toBe(true);
    expect(verifyRes.email).toBe("sara@bhookbox.dev");

    // gRPC GetUserById -> returns user profile
    const userRes: any = await new Promise((resolve, reject) =>
      grpcClient.GetUserById({ user_id: user.id }, (err: any, resp: any) =>
        err ? reject(err) : resolve(resp)
      )
    );
    expect(userRes.full_name).toBe("Sara Khan");
    expect(userRes.role).toBe("customer");

    // Logout via Gateway -> instantly revokes JWT in cache & gRPC
    const logoutRes = await fetch(`${gatewayUrl}/api/v2/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokens.accessToken}` },
    });
    expect(logoutRes.status).toBe(200);

    const verifyAfterLogout: any = await new Promise((resolve, reject) =>
      grpcClient.VerifyToken({ access_token: tokens.accessToken }, (err: any, resp: any) =>
        err ? reject(err) : resolve(resp)
      )
    );
    expect(verifyAfterLogout.valid).toBe(false);
    expect(verifyAfterLogout.reason).toBe("SESSION_REVOKED");
  });

  it("enforces Gateway sliding-window rate limiting (429) and 3-state circuit breaker", async () => {
    // 1. Test rate limiting on a dedicated Gateway instance with limit=2
    const { app: strictGw } = createGatewayApp({
      services: { auth: "http://127.0.0.1:1" }, // unreachable port to also test circuit breaker
      rateLimitStore: new MemorySlidingWindowStore(),
      authRateLimit: { limit: 2, windowMs: 60_000 },
      circuitBreakerOptions: { failureThreshold: 2, resetTimeoutMs: 100 },
    });
    const strictServer = http.createServer(strictGw);
    const port = await listenOnEphemeralPort(strictServer);

    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/api/v2/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "a@b.com", password: "123" }),
      });
      expect(r1.status).toBe(502); // upstream unreachable -> failure 1
      expect(r1.headers.get("x-ratelimit-limit")).toBe("2");

      const r2 = await fetch(`http://127.0.0.1:${port}/api/v2/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "a@b.com", password: "123" }),
      });
      expect(r2.status).toBe(502); // failure 2 -> circuit trips OPEN

      // 3rd request hits strict rate limiter -> 429
      const r3 = await fetch(`http://127.0.0.1:${port}/api/v2/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "a@b.com", password: "123" }),
      });
      expect(r3.status).toBe(429);

      // Non-login route hits OPEN circuit breaker immediately -> 503 CIRCUIT_OPEN
      const r4 = await fetch(`http://127.0.0.1:${port}/api/v2/auth/.well-known/jwks.json`);
      expect(r4.status).toBe(503);
      const r4Body = (await r4.json()) as any;
      expect(r4Body.error.code).toBe("CIRCUIT_OPEN");
    } finally {
      await new Promise<void>((r) => strictServer.close(() => r()));
    }

    // 2. Unit check CircuitBreaker HALF_OPEN -> CLOSED transition
    const cb = new CircuitBreaker({ name: "test", failureThreshold: 2, resetTimeoutMs: 20 });
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getState()).toBe("OPEN");
    expect(cb.canRequest()).toBe(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(cb.getState()).toBe("HALF_OPEN");
    expect(cb.canRequest()).toBe(true);
    cb.recordSuccess();
    expect(cb.getState()).toBe("CLOSED");
  });
});
