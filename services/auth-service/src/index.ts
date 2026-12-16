import path from "path";
import dotenv from "dotenv";
import { Pool } from "pg";
import Redis from "ioredis";
import { createLogger } from "@bhookbox/shared-utils";
import { createKeyPairBundle } from "./config/keys";
import { PgAuthRepository, runAuthMigrations } from "./store/pgRepository";
import { RedisSessionCache } from "./store/redisCache";
import { AuthService } from "./services/authService";
import { createAuthApp } from "./app";
import { createAuthGrpcServer, startAuthGrpcServer } from "./grpc/authGrpcServer";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

const logger = createLogger("auth-service");
const HTTP_PORT = Number(process.env.AUTH_SERVICE_PORT ?? 4001);
const GRPC_PORT = Number(process.env.AUTH_GRPC_PORT ?? 50051);

async function bootstrap() {
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ?? "postgresql://bhookbox:bhookbox_dev_pass@localhost:5433/bhookbox_db",
  });
  await runAuthMigrations(pool);
  logger.info("PostgreSQL auth_svc schema ready");

  const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
  const keys = createKeyPairBundle();
  const repo = new PgAuthRepository(pool);
  const cache = new RedisSessionCache(redis);
  const authService = new AuthService(repo, cache, keys);

  const app = createAuthApp({ authService, keys, cache });
  app.listen(HTTP_PORT, () => {
    logger.info("Auth HTTP server listening", { port: HTTP_PORT });
  });

  const grpcServer = createAuthGrpcServer(authService);
  await startAuthGrpcServer(grpcServer, GRPC_PORT);
}

bootstrap().catch((err) => {
  logger.error("Failed to start auth-service", { error: String(err) });
  process.exit(1);
});
