import path from "path";
import dotenv from "dotenv";
import mongoose from "mongoose";
import Redis from "ioredis";
import { createLogger } from "@bhookbox/shared-utils";
import { MongoCatalogRepository } from "./store/mongoRepository";
import { RedisCatalogCache } from "./cache/redisCatalogCache";
import { RabbitCatalogPublisher } from "./events/rabbitPublisher";
import { CatalogService } from "./services/catalogService";
import { createCatalogApp } from "./app";
import { createCatalogGrpcServer, startCatalogGrpcServer } from "./grpc/catalogGrpcServer";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

const logger = createLogger("catalog-service");
const HTTP_PORT = Number(process.env.CATALOG_SERVICE_PORT ?? 4002);
const GRPC_PORT = Number(process.env.CATALOG_GRPC_PORT ?? 50052);

async function bootstrap() {
  const mongoUri =
    process.env.MONGO_URI ??
    "mongodb://bhookbox:bhookbox_dev_pass@localhost:27018/bhookbox_db?authSource=admin";
  await mongoose.connect(mongoUri);
  logger.info("Connected to brand-new MongoDB bhookbox_db");

  const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
  const publisher = new RabbitCatalogPublisher(
    process.env.RABBITMQ_URL ?? "amqp://bhookbox:bhookbox_dev_pass@localhost:5672"
  );
  await publisher.connect();

  const repo = new MongoCatalogRepository();
  const cache = new RedisCatalogCache(redis);
  const catalogService = new CatalogService(repo, cache, publisher);

  const app = createCatalogApp(catalogService);
  app.listen(HTTP_PORT, () => {
    logger.info("Catalog HTTP server listening", { port: HTTP_PORT });
  });

  const grpcServer = createCatalogGrpcServer(catalogService);
  await startCatalogGrpcServer(grpcServer, GRPC_PORT);
}

bootstrap().catch((err) => {
  logger.error("Failed to start catalog-service", { error: String(err) });
  process.exit(1);
});
