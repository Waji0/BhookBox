import path from "path";
import dotenv from "dotenv";
import { Pool } from "pg";
import Redis from "ioredis";
import amqp from "amqplib";
import { EXCHANGES } from "@bhookbox/shared-events";
import { createLogger } from "@bhookbox/shared-utils";
import { PgOrderRepository, runOrderPaymentMigrations } from "./store/pgOrderRepository";
import { GrpcCatalogClient } from "./grpc/catalogClient";
import { RedisDistributedLock } from "./lock/distributedLock";
import { OrderService } from "./services/orderService";
import { createOrderApp } from "./app";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

const logger = createLogger("order-service");
const PORT = Number(process.env.ORDER_SERVICE_PORT ?? 4003);

async function bootstrap() {
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ?? "postgresql://bhookbox:bhookbox_dev_pass@localhost:5433/bhookbox_db",
  });
  await runOrderPaymentMigrations(pool);

  const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
  const catalogClient = new GrpcCatalogClient(
    process.env.CATALOG_GRPC_URL ?? `localhost:${process.env.CATALOG_GRPC_PORT ?? 50052}`
  );

  const rmqConn = await amqp.connect(
    process.env.RABBITMQ_URL ?? "amqp://bhookbox:bhookbox_dev_pass@localhost:5672"
  );
  rmqConn.on("error", (err) => logger.warn("RabbitMQ connection error", { error: String(err) }));
  const channel = await rmqConn.createChannel();
  await channel.assertExchange(EXCHANGES.EVENTS, "topic", { durable: true });

  const publisher = {
    publish: async (routingKey: string, payload: unknown) => {
      channel.publish(EXCHANGES.EVENTS, routingKey, Buffer.from(JSON.stringify(payload)), {
        persistent: true,
        contentType: "application/json",
      });
    },
  };

  const repo = new PgOrderRepository(pool);
  const orderService = new OrderService(repo, catalogClient, new RedisDistributedLock(redis), publisher);

  // Consume payment.* events to confirm/cancel ONLINE orders
  const q = await channel.assertQueue("q.order.payment-sync", { durable: true });
  await channel.bindQueue(q.queue, EXCHANGES.EVENTS, "payment.#");
  await channel.consume(q.queue, async (msg) => {
    if (!msg) return;
    try {
      const envelope = JSON.parse(msg.content.toString("utf8"));
      await orderService.handlePaymentEvent(msg.fields.routingKey, envelope);
      channel.ack(msg);
    } catch (err) {
      logger.error("Failed to process payment event", { error: String(err) });
      channel.nack(msg, false, false);
    }
  });

  // Outbox Relay background loop (every 2 seconds)
  setInterval(() => {
    orderService.flushOutbox().catch((err) => logger.error("Outbox relay error", { error: String(err) }));
  }, 2000);

  const app = createOrderApp(orderService);
  app.listen(PORT, () => {
    logger.info("Order HTTP server listening", { port: PORT });
  });
}

bootstrap().catch((err) => {
  logger.error("Failed to start order-service", { error: String(err) });
  process.exit(1);
});
