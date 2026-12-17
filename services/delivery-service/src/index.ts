import http from "http";
import path from "path";
import dotenv from "dotenv";
import mongoose from "mongoose";
import Redis from "ioredis";
import amqp from "amqplib";
import { EXCHANGES, QUEUES } from "@bhookbox/shared-events";
import { createLogger } from "@bhookbox/shared-utils";
import { MongoDeliveryRepository } from "./store/mongoDeliveryRepository";
import { RedisRiderGeoIndex } from "./geo/riderGeoIndex";
import { RedisDeliveryLock } from "./lock/deliveryLock";
import { DeliveryService } from "./services/deliveryService";
import { attachDeliveryWebSocket } from "./ws/deliverySocket";
import { createDeliveryApp } from "./app";
import { createDeliveryGrpcServer, startDeliveryGrpcServer } from "./grpc/deliveryGrpcServer";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

const logger = createLogger("delivery-service");
const HTTP_PORT = Number(process.env.DELIVERY_SERVICE_PORT ?? 4005);
const GRPC_PORT = Number(process.env.DELIVERY_GRPC_PORT ?? 50055);

async function bootstrap() {
  const mongoUri =
    process.env.MONGO_URI ??
    "mongodb://bhookbox:bhookbox_dev_pass@127.0.0.1:27018/bhookbox_db?authSource=admin";
  await mongoose.connect(mongoUri);
  logger.info("Connected to MongoDB bhookbox_db");

  const redisUrl = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
  const redis = new Redis(redisUrl);
  const redisPub = new Redis(redisUrl);
  const redisSub = new Redis(redisUrl);

  const rmqConn = await amqp.connect(
    process.env.RABBITMQ_URL ?? "amqp://bhookbox:bhookbox_dev_pass@127.0.0.1:5672"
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

  let deliveryServiceRef: DeliveryService | null = null;
  const httpServer = http.createServer();
  const { emitter } = attachDeliveryWebSocket(httpServer, {
    redisPub,
    redisSub,
    onRiderLocation: async (riderId, lat, lon) => {
      await deliveryServiceRef?.updateRiderLocation(riderId, { lat, lon });
    },
  });

  const deliveryService = new DeliveryService(
    new MongoDeliveryRepository(),
    new RedisRiderGeoIndex(redis),
    new RedisDeliveryLock(redis),
    publisher,
    emitter
  );
  deliveryServiceRef = deliveryService;

  const app = createDeliveryApp(deliveryService);
  httpServer.on("request", app);

  // Consume order.ready_for_pickup from RabbitMQ to trigger Redis GEO dispatch
  await channel.assertQueue(QUEUES.DELIVERY_DISPATCH, {
    durable: true,
    arguments: {
      "x-dead-letter-exchange": EXCHANGES.DLX,
      "x-dead-letter-routing-key": "dlq.delivery.dispatch",
    },
  });
  await channel.bindQueue(QUEUES.DELIVERY_DISPATCH, EXCHANGES.EVENTS, "order.ready_for_pickup");
  await channel.consume(QUEUES.DELIVERY_DISPATCH, async (msg) => {
    if (!msg) return;
    try {
      const envelope = JSON.parse(msg.content.toString("utf8"));
      const data = envelope.data ?? {};
      await deliveryService.dispatchForReadyOrder({
        orderId: data.orderId,
        subOrderId: data.subOrderId,
        restaurantId: data.restaurantId,
        restaurantName: data.restaurantName ?? "BhookBox Restaurant",
        pickupLocation: data.pickupLocation ?? { lat: 31.5123, lon: 74.3519 },
        dropoffLocation: data.dropoffLocation ?? { lat: 31.5105, lon: 74.3487 },
        isCod: Boolean(data.isCod),
        amountToCollectMinor: Number(data.amountToCollectMinor ?? 0),
      });
      channel.ack(msg);
    } catch (err) {
      logger.error("Failed to dispatch delivery; sending to DLQ", { error: String(err) });
      channel.nack(msg, false, false);
    }
  });

  httpServer.listen(HTTP_PORT, () => {
    logger.info("Delivery HTTP + WebSocket server listening", { port: HTTP_PORT, wsPath: "/ws/delivery" });
  });

  const grpcServer = createDeliveryGrpcServer(deliveryService);
  await startDeliveryGrpcServer(grpcServer, GRPC_PORT);
}

bootstrap().catch((err) => {
  logger.error("Failed to start delivery-service", { error: String(err) });
  process.exit(1);
});
