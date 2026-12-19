import path from "path";
import dotenv from "dotenv";
import Redis from "ioredis";
import { createLogger } from "@bhookbox/shared-utils";
import { RedisSlidingWindowStore } from "./middleware/rateLimiter";
import { createGatewayApp } from "./app";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

const logger = createLogger("api-gateway");
const PORT = Number(process.env.API_GATEWAY_PORT ?? 4000);

function bootstrap() {
  const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
  const rateLimitStore = new RedisSlidingWindowStore(redis);

  const { app } = createGatewayApp({
    services: {
      auth: process.env.AUTH_SERVICE_URL ?? `http://localhost:${process.env.AUTH_SERVICE_PORT ?? 4001}`,
      catalog: process.env.CATALOG_SERVICE_URL ?? `http://localhost:${process.env.CATALOG_SERVICE_PORT ?? 4002}`,
      order: process.env.ORDER_SERVICE_URL ?? `http://localhost:${process.env.ORDER_SERVICE_PORT ?? 4003}`,
      payment: process.env.PAYMENT_SERVICE_URL ?? `http://localhost:${process.env.PAYMENT_SERVICE_PORT ?? 4004}`,
      delivery: process.env.DELIVERY_SERVICE_URL ?? `http://localhost:${process.env.DELIVERY_SERVICE_PORT ?? 4005}`,
      search: process.env.SEARCH_SERVICE_URL ?? `http://localhost:${process.env.SEARCH_SERVICE_PORT ?? 4006}`,
      notification: process.env.NOTIFICATION_SERVICE_URL ?? `http://localhost:${process.env.NOTIFICATION_SERVICE_PORT ?? 4007}`,
      review: process.env.REVIEW_SERVICE_URL ?? `http://localhost:${process.env.REVIEW_SERVICE_PORT ?? 4008}`,
    },
    rateLimitStore,
    isTokenRevoked: async (payload) => {
      const [jtiRevoked, sidRevoked] = await redis.mget(
        `bb:jti:revoked:${payload.jti}`,
        `bb:session:revoked:${payload.sid}`
      );
      return Boolean(jtiRevoked || sidRevoked);
    },
  });

  app.listen(PORT, () => {
    logger.info("BhookBox API Gateway listening", { port: PORT });
  });
}

bootstrap();
