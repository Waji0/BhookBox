import path from "path";
import dotenv from "dotenv";
import { Pool } from "pg";
import amqp from "amqplib";
import { EXCHANGES } from "@bhookbox/shared-events";
import { createLogger } from "@bhookbox/shared-utils";
import { PgPaymentRepository } from "./store/pgPaymentRepository";
import { PaymentService } from "./services/paymentService";
import { createPaymentApp } from "./app";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

const logger = createLogger("payment-service");
const PORT = Number(process.env.PAYMENT_SERVICE_PORT ?? 4004);

async function bootstrap() {
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ?? "postgresql://bhookbox:bhookbox_dev_pass@localhost:5433/bhookbox_db",
  });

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

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET ?? "whsec_bhookbox_dev_secret";
  const paymentService = new PaymentService(new PgPaymentRepository(pool), publisher, webhookSecret);

  const app = createPaymentApp(paymentService);
  app.listen(PORT, () => {
    logger.info("Payment HTTP server listening", { port: PORT });
  });
}

bootstrap().catch((err) => {
  logger.error("Failed to start payment-service", { error: String(err) });
  process.exit(1);
});
