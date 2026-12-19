import http from "http";
import path from "path";
import dotenv from "dotenv";
import amqp from "amqplib";
import { Server as SocketIOServer } from "socket.io";
import { EXCHANGES, QUEUES } from "@bhookbox/shared-events";
import { createLogger } from "@bhookbox/shared-utils";
import { NotificationWebhookService } from "./services/notificationWebhookService";
import { createNotificationWebhookApp } from "./app";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

const logger = createLogger("notification-webhook-service");
const PORT = Number(process.env.NOTIFICATION_SERVICE_PORT ?? 4007);

async function bootstrap() {
  const httpServer = http.createServer();
  const io = new SocketIOServer(httpServer, {
    path: "/ws/notifications",
    cors: { origin: "*", credentials: true },
  });

  io.on("connection", (socket) => {
    socket.on("join:user", (userId: string) => {
      if (typeof userId === "string" && userId) socket.join(`user:${userId}`);
    });
  });

  const service = new NotificationWebhookService({
    realtime: {
      emitToUser(userId, event, payload) {
        io.to(`user:${userId}`).emit(event, payload);
      },
    },
  });

  const app = createNotificationWebhookApp(service);
  httpServer.on("request", app);

  const rmqConn = await amqp.connect(
    process.env.RABBITMQ_URL ?? "amqp://bhookbox:bhookbox_dev_pass@127.0.0.1:5672"
  );
  rmqConn.on("error", (err) => logger.warn("RabbitMQ connection error", { error: String(err) }));
  const channel = await rmqConn.createChannel();
  await channel.assertExchange(EXCHANGES.EVENTS, "topic", { durable: true });

  await channel.assertQueue(QUEUES.WEBHOOKS_OUTBOUND, {
    durable: true,
    arguments: {
      "x-dead-letter-exchange": EXCHANGES.DLX,
      "x-dead-letter-routing-key": "dlq.webhooks.outbound",
    },
  });
  await channel.bindQueue(QUEUES.WEBHOOKS_OUTBOUND, EXCHANGES.EVENTS, "order.#");
  await channel.consume(QUEUES.WEBHOOKS_OUTBOUND, async (msg) => {
    if (!msg) return;
    try {
      const envelope = JSON.parse(msg.content.toString("utf8"));
      await service.dispatchWebhookEvent(msg.fields.routingKey, envelope.data ?? {});
      channel.ack(msg);
    } catch (err) {
      logger.error("Outbound webhook worker error; routing to DLQ", { error: String(err) });
      channel.nack(msg, false, false);
    }
  });

  await channel.assertQueue(QUEUES.NOTIFICATIONS_EVENTS, {
    durable: true,
    arguments: {
      "x-dead-letter-exchange": EXCHANGES.DLX,
      "x-dead-letter-routing-key": "dlq.notifications.events",
    },
  });
  await channel.bindQueue(QUEUES.NOTIFICATIONS_EVENTS, EXCHANGES.EVENTS, "order.#");
  await channel.bindQueue(QUEUES.NOTIFICATIONS_EVENTS, EXCHANGES.EVENTS, "delivery.#");
  await channel.consume(QUEUES.NOTIFICATIONS_EVENTS, (msg) => {
    if (!msg) return;
    try {
      const envelope = JSON.parse(msg.content.toString("utf8"));
      const userId = envelope.data?.userId;
      if (userId) {
        service.recordNotification({
          userId,
          title: `Update: ${msg.fields.routingKey}`,
          body: `Your order update (${msg.fields.routingKey}) has been processed.`,
          eventType: msg.fields.routingKey,
        });
      }
      channel.ack(msg);
    } catch {
      channel.nack(msg, false, false);
    }
  });

  httpServer.listen(PORT, () => {
    logger.info("Notification & Outbound Webhook server listening", { port: PORT, wsPath: "/ws/notifications" });
  });
}

bootstrap().catch((err) => {
  logger.error("Failed to start notification-webhook-service", { error: String(err) });
  process.exit(1);
});
