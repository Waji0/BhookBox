import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import {
  AppError,
  createErrorHandler,
  createLogger,
  requestIdMiddleware,
} from "@bhookbox/shared-utils";
import type { AccessTokenPayload } from "@bhookbox/shared-auth";
import { CircuitBreaker } from "./utils/circuitBreaker";
import { createRateLimiter, type RateLimitStore } from "./middleware/rateLimiter";
import { createGatewayJwtMiddleware } from "./middleware/jwksVerifier";
import { createGraphqlBffHandler } from "./graphql/bff";

const logger = createLogger("api-gateway");

export interface GatewayConfig {
  services: {
    auth: string;
    catalog?: string;
    order?: string;
    payment?: string;
    delivery?: string;
    search?: string;
    review?: string;
    notification?: string;
  };
  rateLimitStore: RateLimitStore;
  authRateLimit?: { limit: number; windowMs: number };
  apiRateLimit?: { limit: number; windowMs: number };
  circuitBreakerOptions?: { failureThreshold?: number; resetTimeoutMs?: number };
  isTokenRevoked?: (payload: AccessTokenPayload) => Promise<boolean>;
}

/**
 * Proxies an Express request to a target microservice with Circuit Breaker protection,
 * request-id forwarding, and Set-Cookie preservation.
 */
function createServiceProxy(targetBaseUrl: string, breaker: CircuitBreaker) {
  return async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!breaker.canRequest()) {
      return next(
        new AppError(
          `Upstream service '${breaker.name}' is temporarily unavailable (circuit OPEN)`,
          503,
          "CIRCUIT_OPEN"
        )
      );
    }

    const targetUrl = `${targetBaseUrl.replace(/\/$/, "")}${req.originalUrl}`;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "content-length" || lower === "connection") continue;
      headers[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    if (req.requestId) headers["x-request-id"] = req.requestId;

    const hasBody = !["GET", "HEAD"].includes(req.method.toUpperCase());
    const rawBody = (req as express.Request & { rawBody?: Buffer }).rawBody;
    const body = hasBody
      ? rawBody && rawBody.length > 0
        ? rawBody
        : req.body !== undefined
          ? JSON.stringify(req.body)
          : undefined
      : undefined;
    if (body && !headers["content-type"]) headers["content-type"] = "application/json";

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);

    try {
      const upstreamRes = await fetch(targetUrl, {
        method: req.method,
        headers,
        body,
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (upstreamRes.status >= 500) {
        breaker.recordFailure();
      } else {
        breaker.recordSuccess();
      }

      // Forward response headers including Set-Cookie
      const setCookies = upstreamRes.headers.getSetCookie?.() ?? [];
      if (setCookies.length > 0) {
        res.setHeader("Set-Cookie", setCookies);
      }
      upstreamRes.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower === "set-cookie" || lower === "transfer-encoding" || lower === "content-encoding") return;
        res.setHeader(key, value);
      });

      const responseBuffer = Buffer.from(await upstreamRes.arrayBuffer());
      res.status(upstreamRes.status).send(responseBuffer);
    } catch (err) {
      clearTimeout(timeout);
      breaker.recordFailure();
      logger.error("Upstream proxy error", {
        service: breaker.name,
        targetUrl,
        error: err instanceof Error ? err.message : String(err),
      });
      return next(
        new AppError(`Upstream service '${breaker.name}' failed to respond`, 502, "BAD_GATEWAY")
      );
    }
  };
}

export function createGatewayApp(config: GatewayConfig) {
  const app = express();

  app.use(requestIdMiddleware);
  app.use(cors({ origin: true, credentials: true }));
  app.use(
    express.json({
      limit: "2mb",
      verify: (req, _res, buf) => {
        // Preserve raw bytes so inbound Stripe webhook HMAC-SHA256 signatures remain intact
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use(cookieParser());

  const authBreaker = new CircuitBreaker({
    name: "auth-service",
    ...config.circuitBreakerOptions,
  });
  const catalogBreaker = new CircuitBreaker({
    name: "catalog-service",
    ...config.circuitBreakerOptions,
  });
  const searchBreaker = new CircuitBreaker({
    name: "search-reco-service",
    ...config.circuitBreakerOptions,
  });
  const orderBreaker = new CircuitBreaker({
    name: "order-service",
    ...config.circuitBreakerOptions,
  });
  const paymentBreaker = new CircuitBreaker({
    name: "payment-service",
    ...config.circuitBreakerOptions,
  });
  const deliveryBreaker = new CircuitBreaker({
    name: "delivery-service",
    ...config.circuitBreakerOptions,
  });
  const reviewBreaker = new CircuitBreaker({
    name: "review-analytics-service",
    ...config.circuitBreakerOptions,
  });
  const notificationBreaker = new CircuitBreaker({
    name: "notification-webhook-service",
    ...config.circuitBreakerOptions,
  });

  const getCircuitSnapshots = () => [
    authBreaker.snapshot(),
    catalogBreaker.snapshot(),
    searchBreaker.snapshot(),
    orderBreaker.snapshot(),
    paymentBreaker.snapshot(),
    deliveryBreaker.snapshot(),
    reviewBreaker.snapshot(),
    notificationBreaker.snapshot(),
  ];

  // Aggregated health check
  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      service: "api-gateway",
      circuits: getCircuitSnapshots(),
      routes: {
        auth: config.services.auth,
        ...(config.services.catalog ? { catalog: config.services.catalog } : {}),
        ...(config.services.search ? { search: config.services.search } : {}),
        ...(config.services.order ? { order: config.services.order } : {}),
        ...(config.services.payment ? { payment: config.services.payment } : {}),
        ...(config.services.delivery ? { delivery: config.services.delivery } : {}),
        ...(config.services.review ? { review: config.services.review } : {}),
        ...(config.services.notification ? { notification: config.services.notification } : {}),
      },
    });
  });

  // Stricter rate limit on sensitive auth endpoints (brute-force protection)
  const strictAuthLimiter = createRateLimiter({
    store: config.rateLimitStore,
    prefix: "auth-strict",
    limit: config.authRateLimit?.limit ?? 10,
    windowMs: config.authRateLimit?.windowMs ?? 60_000,
    keyGenerator: (req) => req.ip || "anonymous",
  });

  // General sliding-window API rate limiter
  const generalApiLimiter = createRateLimiter({
    store: config.rateLimitStore,
    prefix: "api-general",
    limit: config.apiRateLimit?.limit ?? 100,
    windowMs: config.apiRateLimit?.windowMs ?? 60_000,
  });

  const gatewayJwt = createGatewayJwtMiddleware({
    jwksUrl: `${config.services.auth.replace(/\/$/, "")}/api/v2/auth/.well-known/jwks.json`,
    isRevoked: config.isTokenRevoked,
  });

  app.use("/api/v2", generalApiLimiter);
  app.use("/api/v2/auth/login", strictAuthLimiter);
  app.use("/api/v2/auth/signup", strictAuthLimiter);
  app.use("/api/v2/auth/forgot-password", strictAuthLimiter);

  app.use("/api/v2/auth", gatewayJwt, createServiceProxy(config.services.auth, authBreaker));

  if (config.services.catalog) {
    app.use("/api/v2/catalog", gatewayJwt, createServiceProxy(config.services.catalog, catalogBreaker));
  }
  if (config.services.search) {
    app.use("/api/v2/search", gatewayJwt, createServiceProxy(config.services.search, searchBreaker));
    app.use("/api/v2/recommendations", gatewayJwt, createServiceProxy(config.services.search, searchBreaker));
  }
  if (config.services.order) {
    app.use("/api/v2/orders", gatewayJwt, createServiceProxy(config.services.order, orderBreaker));
  }
  if (config.services.payment) {
    app.use("/api/v2/payments", gatewayJwt, createServiceProxy(config.services.payment, paymentBreaker));
  }
  if (config.services.delivery) {
    app.use("/api/v2/delivery", gatewayJwt, createServiceProxy(config.services.delivery, deliveryBreaker));
  }
  if (config.services.review) {
    app.use("/api/v2/reviews", gatewayJwt, createServiceProxy(config.services.review, reviewBreaker));
    app.use("/api/v2/analytics", gatewayJwt, createServiceProxy(config.services.review, reviewBreaker));
  }
  if (config.services.notification) {
    app.use("/api/v2/webhooks", gatewayJwt, createServiceProxy(config.services.notification, notificationBreaker));
    app.use("/api/v2/notifications", gatewayJwt, createServiceProxy(config.services.notification, notificationBreaker));
  }

  // GraphQL BFF endpoint aggregating Catalog + Reviews + CQRS Analytics
  app.post(
    "/graphql",
    generalApiLimiter,
    gatewayJwt,
    createGraphqlBffHandler({
      services: { catalog: config.services.catalog, review: config.services.review },
      getCircuitSnapshots,
    })
  );

  app.use(createErrorHandler(logger));
  return {
    app,
    breakers: {
      auth: authBreaker,
      catalog: catalogBreaker,
      search: searchBreaker,
      order: orderBreaker,
      payment: paymentBreaker,
      delivery: deliveryBreaker,
      review: reviewBreaker,
      notification: notificationBreaker,
    },
  };
}
