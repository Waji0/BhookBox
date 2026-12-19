import path from "path";
import dotenv from "dotenv";
import mongoose from "mongoose";
import amqp from "amqplib";
import { EXCHANGES, QUEUES } from "@bhookbox/shared-events";
import { createLogger } from "@bhookbox/shared-utils";
import { MongoReviewRepository } from "./store/mongoStore";
import { ReviewAnalyticsService } from "./services/reviewAnalyticsService";
import { createReviewAnalyticsApp } from "./app";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

const logger = createLogger("review-analytics-service");
const PORT = Number(process.env.REVIEW_SERVICE_PORT ?? 4008);

async function bootstrap() {
  const mongoUri =
    process.env.MONGO_URI ??
    "mongodb://bhookbox:bhookbox_dev_pass@127.0.0.1:27018/bhookbox_db?authSource=admin";
  await mongoose.connect(mongoUri);

  const service = new ReviewAnalyticsService(new MongoReviewRepository());

  const rmqConn = await amqp.connect(
    process.env.RABBITMQ_URL ?? "amqp://bhookbox:bhookbox_dev_pass@127.0.0.1:5672"
  );
  rmqConn.on("error", (err) => logger.warn("RabbitMQ connection error", { error: String(err) }));
  const channel = await rmqConn.createChannel();
  await channel.assertExchange(EXCHANGES.EVENTS, "topic", { durable: true });
  await channel.assertQueue(QUEUES.ANALYTICS_PROJECTIONS, {
    durable: true,
    arguments: {
      "x-dead-letter-exchange": EXCHANGES.DLX,
      "x-dead-letter-routing-key": "dlq.analytics.projections",
    },
  });
  await channel.bindQueue(QUEUES.ANALYTICS_PROJECTIONS, EXCHANGES.EVENTS, "#");

  await channel.consume(QUEUES.ANALYTICS_PROJECTIONS, (msg) => {
    if (!msg) return;
    try {
      const envelope = JSON.parse(msg.content.toString("utf8"));
      service.handleDomainEvent(msg.fields.routingKey, envelope);
      channel.ack(msg);
    } catch (err) {
      logger.error("Analytics projection error; routing to DLQ", { error: String(err) });
      channel.nack(msg, false, false);
    }
  });

  const app = createReviewAnalyticsApp(service);
  app.listen(PORT, () => {
    logger.info("Review & CQRS Analytics HTTP server listening", { port: PORT });
  });
}

bootstrap().catch((err) => {
  logger.error("Failed to start review-analytics-service", { error: String(err) });
  process.exit(1);
});
