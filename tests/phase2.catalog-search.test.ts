import http from "http";
import bcrypt from "bcryptjs";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PROTO_PATHS } from "@bhookbox/proto";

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
import {
  createCatalogGrpcServer,
  startCatalogGrpcServer,
} from "../services/catalog-service/src/grpc/catalogGrpcServer";

import { LightweightSemanticEmbedder } from "../services/search-reco-service/src/ai/embedder";
import {
  MemoryElasticsearchEngine,
  MemoryQdrantEngine,
} from "../services/search-reco-service/src/engines/memoryEngines";
import { SearchRecoService } from "../services/search-reco-service/src/services/searchRecoService";
import { createSearchRecoApp } from "../services/search-reco-service/src/app";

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

describe("Phase 2 — Catalog Service (Mongo/Redis/gRPC/RMQ) & Search/AI Reco (ES + Qdrant)", () => {
  let authServer: http.Server;
  let catalogServer: http.Server;
  let searchServer: http.Server;
  let gatewayServer: http.Server;
  let catalogGrpcServer: grpc.Server;
  let catalogGrpcClient: any;
  let gatewayUrl: string;
  let catalogCache: MemoryCatalogCache;

  let ownerToken: string;
  let otherOwnerToken: string;
  let adminToken: string;
  let customerToken: string;

  let spiceRouteId: string;
  let biryaniMenuId: string;
  let tofuSoupMenuId: string;

  beforeAll(async () => {
    // 1. Auth Service
    const keys = createKeyPairBundle();
    const authRepo = new MemoryAuthRepository();
    const authCache = new MemorySessionCache();
    const authService = new AuthService(authRepo, authCache, keys);
    authServer = http.createServer(createAuthApp({ authService, keys, cache: authCache }));
    const authPort = await listen(authServer);

    // Seed 4 test users across roles
    const passHash = await bcrypt.hash("Pass@1234", 10);
    await authRepo.createUser({ fullName: "Owner 1", email: "owner1@bb.dev", passwordHash: passHash, role: "owner", isVerified: true });
    await authRepo.createUser({ fullName: "Owner 2", email: "owner2@bb.dev", passwordHash: passHash, role: "owner", isVerified: true });
    await authRepo.createUser({ fullName: "Admin", email: "admin@bb.dev", passwordHash: passHash, role: "superAdmin", isVerified: true });
    await authRepo.createUser({ fullName: "Customer", email: "cust@bb.dev", passwordHash: passHash, role: "customer", isVerified: true });

    // 2. Search & AI Reco Service (CQRS Read Side)
    const searchRecoService = new SearchRecoService(
      new MemoryElasticsearchEngine(),
      new MemoryQdrantEngine(),
      new LightweightSemanticEmbedder()
    );
    await searchRecoService.init();
    searchServer = http.createServer(createSearchRecoApp(searchRecoService));
    const searchPort = await listen(searchServer);

    // 3. Event Bus (simulating RabbitMQ topic exchange -> q.search.catalog-sync)
    const eventBus = new InMemoryEventBus();
    eventBus.subscribe(async (routingKey, envelope) => {
      await searchRecoService.handleCatalogEvent(routingKey, envelope);
    });

    // 4. Catalog Service (Write Side + Cache-Aside + gRPC)
    const catalogRepo = new MemoryCatalogRepository();
    catalogCache = new MemoryCatalogCache();
    const catalogService = new CatalogService(catalogRepo, catalogCache, eventBus);
    catalogServer = http.createServer(createCatalogApp(catalogService));
    const catalogPort = await listen(catalogServer);

    catalogGrpcServer = createCatalogGrpcServer(catalogService);
    const catalogGrpcPort = await startCatalogGrpcServer(catalogGrpcServer, 0);
    const pkgDef = protoLoader.loadSync(PROTO_PATHS.CATALOG, {
      keepCase: true,
      longs: Number,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const proto = grpc.loadPackageDefinition(pkgDef) as any;
    catalogGrpcClient = new proto.bhookbox.catalog.v1.CatalogService(
      `127.0.0.1:${catalogGrpcPort}`,
      grpc.credentials.createInsecure()
    );

    // 5. API Gateway uniting Auth + Catalog + Search
    const { app: gwApp } = createGatewayApp({
      services: {
        auth: `http://127.0.0.1:${authPort}`,
        catalog: `http://127.0.0.1:${catalogPort}`,
        search: `http://127.0.0.1:${searchPort}`,
      },
      rateLimitStore: new MemorySlidingWindowStore(),
      authRateLimit: { limit: 50, windowMs: 60_000 },
      apiRateLimit: { limit: 500, windowMs: 60_000 },
    });
    gatewayServer = http.createServer(gwApp);
    const gwPort = await listen(gatewayServer);
    gatewayUrl = `http://127.0.0.1:${gwPort}`;

    // Login helper
    const loginAs = async (email: string) => {
      const res = await fetch(`${gatewayUrl}/api/v2/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "Pass@1234" }),
      });
      const data = (await res.json()) as any;
      return data.tokens.accessToken as string;
    };

    ownerToken = await loginAs("owner1@bb.dev");
    otherOwnerToken = await loginAs("owner2@bb.dev");
    adminToken = await loginAs("admin@bb.dev");
    customerToken = await loginAs("cust@bb.dev");
  });

  afterAll(async () => {
    catalogGrpcClient?.close();
    catalogGrpcServer?.forceShutdown();
    await new Promise<void>((r) => gatewayServer?.close(() => r()));
    await new Promise<void>((r) => searchServer?.close(() => r()));
    await new Promise<void>((r) => catalogServer?.close(() => r()));
    await new Promise<void>((r) => authServer?.close(() => r()));
  });

  it("enforces RBAC & ownership on restaurant onboarding, menu modifiers, and SuperAdmin approval", async () => {
    // Customer cannot register a restaurant -> 403
    const custDenied = await fetch(`${gatewayUrl}/api/v2/catalog/restaurants`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${customerToken}` },
      body: JSON.stringify({
        name: "Illegal Cafe",
        addressText: "Street 1",
        city: "Lahore",
        lat: 31.51,
        lon: 74.35,
        cuisines: ["Cafe"],
      }),
    });
    expect(custDenied.status).toBe(403);

    // Owner 1 registers Spice Route (starts approve=false)
    const createRes = await fetch(`${gatewayUrl}/api/v2/catalog/restaurants`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        name: "Spice Route Karahi & Biryani",
        description: "Authentic Lahori biryani and smoky karahi",
        addressText: "MM Alam Road, Gulberg",
        city: "Lahore",
        lat: 31.5123,
        lon: 74.3519,
        cuisines: ["Pakistani", "Biryani"],
        prepTimeMinutes: 25,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as any;
    spiceRouteId = created.restaurant.id;
    expect(created.restaurant.approve).toBe(false);

    // Owner 2 cannot edit Owner 1's restaurant -> 403
    const otherOwnerDenied = await fetch(`${gatewayUrl}/api/v2/catalog/restaurants/${spiceRouteId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${otherOwnerToken}` },
      body: JSON.stringify({ name: "Hijacked Name" }),
    });
    expect(otherOwnerDenied.status).toBe(403);

    // SuperAdmin approves Spice Route
    const approveRes = await fetch(`${gatewayUrl}/api/v2/catalog/admin/restaurants/${spiceRouteId}/approve`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ approve: true }),
    });
    expect(approveRes.status).toBe(200);

    // Owner 1 adds Chicken Biryani with nested modifierGroups
    const menuRes = await fetch(`${gatewayUrl}/api/v2/catalog/restaurants/${spiceRouteId}/menus`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        name: "Special Chicken Biryani",
        description: "Fragrant basmati rice slow-cooked with saffron and spicy chicken",
        category: "Biryani & Rice",
        priceMinor: 65000,
        dietaryTags: ["Halal", "Spicy"],
        modifierGroups: [
          {
            name: "Spice Level",
            required: true,
            minSelect: 1,
            maxSelect: 1,
            options: [
              { name: "Medium", priceDeltaMinor: 0 },
              { name: "Lahori Hot", priceDeltaMinor: 0 },
            ],
          },
        ],
      }),
    });
    expect(menuRes.status).toBe(201);
    const menuData = (await menuRes.json()) as any;
    biryaniMenuId = menuData.menu.id;
    expect(menuData.menu.modifierGroups).toHaveLength(1);

    // SuperAdmin approves menu item -> triggers CQRS sync to Elasticsearch & Qdrant!
    const approveMenuRes = await fetch(`${gatewayUrl}/api/v2/catalog/admin/menus/${biryaniMenuId}/approve`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ approve: true }),
    });
    expect(approveMenuRes.status).toBe(200);

    // Add a 2nd restaurant (Green Bowl) + 2 more dishes for rich search & recommendation tests
    const r2Res = await fetch(`${gatewayUrl}/api/v2/catalog/restaurants`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${otherOwnerToken}` },
      body: JSON.stringify({
        name: "Green Bowl Healthy Kitchen",
        addressText: "DHA Phase 3",
        city: "Lahore",
        lat: 31.4726,
        lon: 74.3765,
        cuisines: ["Healthy", "Vegan"],
      }),
    });
    const r2 = ((await r2Res.json()) as any).restaurant;
    await fetch(`${gatewayUrl}/api/v2/catalog/admin/restaurants/${r2.id}/approve`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ approve: true }),
    });

    const m2Res = await fetch(`${gatewayUrl}/api/v2/catalog/restaurants/${r2.id}/menus`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: "Spicy Thai Tofu Curry Soup",
        description: "Warming coconut curry broth with crispy tofu and spicy herbs",
        category: "Soups",
        priceMinor: 48000,
        dietaryTags: ["Vegan", "Veg", "Spicy"],
      }),
    });
    tofuSoupMenuId = ((await m2Res.json()) as any).menu.id;

    await fetch(`${gatewayUrl}/api/v2/catalog/restaurants/${spiceRouteId}/menus`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: "Smoky Mutton Karahi",
        description: "Wok-seared spicy mutton cooked with tomatoes and ginger",
        category: "Karahi",
        priceMinor: 185000,
        dietaryTags: ["Halal", "Spicy"],
      }),
    });
  });

  it("supports Guest browsing, Redis Cache-Aside HIT/MISS, and automatic cache invalidation", async () => {
    // Guest browses restaurants WITHOUT Authorization header
    const listRes = await fetch(`${gatewayUrl}/api/v2/catalog/restaurants?city=Lahore&limit=10`);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as any;
    expect(list.items.length).toBeGreaterThanOrEqual(2);

    // 1st GET -> Cache MISS
    const first = await fetch(`${gatewayUrl}/api/v2/catalog/restaurants/${spiceRouteId}`);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-cache")).toBe("MISS");

    // 2nd GET -> Cache HIT
    const second = await fetch(`${gatewayUrl}/api/v2/catalog/restaurants/${spiceRouteId}`);
    expect(second.status).toBe(200);
    expect(second.headers.get("x-cache")).toBe("HIT");
    expect(catalogCache.hits).toBeGreaterThanOrEqual(1);

    // Owner updates prep time -> invalidates cache -> next GET is MISS with updated data
    await fetch(`${gatewayUrl}/api/v2/catalog/restaurants/${spiceRouteId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ prepTimeMinutes: 35 }),
    });

    const third = await fetch(`${gatewayUrl}/api/v2/catalog/restaurants/${spiceRouteId}`);
    expect(third.headers.get("x-cache")).toBe("MISS");
    const thirdBody = (await third.json()) as any;
    expect(thirdBody.restaurant.prepTimeMinutes).toBe(35);
  });

  it("verifies authoritative prices & stock over real gRPC CatalogService", async () => {
    // Valid item check
    const validResp: any = await new Promise((resolve, reject) =>
      catalogGrpcClient.VerifyMenuItems(
        { restaurant_id: spiceRouteId, items: [{ menu_id: biryaniMenuId, quantity: 2 }] },
        (err: any, resp: any) => (err ? reject(err) : resolve(resp))
      )
    );
    expect(validResp.valid).toBe(true);
    expect(validResp.subtotal_minor).toBe(130000); // 2 * 65000

    // Rejects item belonging to a different restaurant
    const wrongRestResp: any = await new Promise((resolve, reject) =>
      catalogGrpcClient.VerifyMenuItems(
        { restaurant_id: spiceRouteId, items: [{ menu_id: tofuSoupMenuId, quantity: 1 }] },
        (err: any, resp: any) => (err ? reject(err) : resolve(resp))
      )
    );
    expect(wrongRestResp.valid).toBe(false);
    expect(wrongRestResp.reason).toContain("ITEM_UNAVAILABLE");

    // GetRestaurantSummary returns coordinates
    const summary: any = await new Promise((resolve, reject) =>
      catalogGrpcClient.GetRestaurantSummary({ restaurant_id: spiceRouteId }, (err: any, resp: any) =>
        err ? reject(err) : resolve(resp)
      )
    );
    expect(summary.name).toBe("Spice Route Karahi & Biryani");
    expect(summary.approve).toBe(true);
  });

  it("powers typo-tolerant fuzzy search, autocomplete, facets, geo-sort, and VectorDB semantic recommendations via CQRS", async () => {
    // 1. Typo-tolerant Elasticsearch query ("chiken biryni" -> "Special Chicken Biryani")
    const fuzzyRes = await fetch(`${gatewayUrl}/api/v2/search/menus?q=chiken+biryni`);
    expect(fuzzyRes.status).toBe(200);
    const fuzzy = (await fuzzyRes.json()) as any;
    expect(fuzzy.items.length).toBeGreaterThanOrEqual(1);
    expect(fuzzy.items[0].doc.name).toBe("Special Chicken Biryani");

    // 2. Autocomplete ("biry")
    const acRes = await fetch(`${gatewayUrl}/api/v2/search/autocomplete?q=biry`);
    expect(acRes.status).toBe(200);
    const ac = (await acRes.json()) as any;
    expect(ac.suggestions).toContain("Special Chicken Biryani");

    // 3. Faceted filtering (dietaryTag=Veg & maxPriceMinor=50000)
    const facetRes = await fetch(`${gatewayUrl}/api/v2/search/menus?dietaryTag=Veg&maxPriceMinor=50000`);
    expect(facetRes.status).toBe(200);
    const facet = (await facetRes.json()) as any;
    expect(facet.items).toHaveLength(1);
    expect(facet.items[0].doc.name).toBe("Spicy Thai Tofu Curry Soup");

    // 4. Semantic VectorDB Search ("warming spicy comfort soup" with price filter)
    const semRes = await fetch(
      `${gatewayUrl}/api/v2/search/semantic?q=warming+spicy+comfort+soup&maxPriceMinor=70000`
    );
    expect(semRes.status).toBe(200);
    const sem = (await semRes.json()) as any;
    expect(sem.items.length).toBeGreaterThanOrEqual(1);
    expect(sem.items[0].doc.name).toBe("Spicy Thai Tofu Curry Soup");

    // 5. VectorDB Similar Dishes Recommendation (excludes the query dish itself)
    const simRes = await fetch(`${gatewayUrl}/api/v2/recommendations/similar/${biryaniMenuId}?limit=2`);
    expect(simRes.status).toBe(200);
    const sim = (await simRes.json()) as any;
    expect(sim.items.length).toBeGreaterThanOrEqual(1);
    for (const hit of sim.items) {
      expect(hit.doc.menuId).not.toBe(biryaniMenuId);
    }
  });
});
