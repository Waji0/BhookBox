import type http from "http";
import { Server as SocketIOServer } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import type Redis from "ioredis";
import { createLogger } from "@bhookbox/shared-utils";
import type { RealtimeEmitter } from "../store/types";

const logger = createLogger("delivery-ws");

export interface DeliverySocketBundle {
  io: SocketIOServer;
  emitter: RealtimeEmitter;
}

/**
 * Attaches Socket.IO on `/ws/delivery` (matching Nginx `location /ws/delivery`).
 * When `redisPub` & `redisSub` are provided, attaches `@socket.io/redis-adapter`
 * so horizontally scaled replicas broadcast GPS & order updates seamlessly across instances!
 */
export function attachDeliveryWebSocket(
  httpServer: http.Server,
  options?: {
    redisPub?: Redis;
    redisSub?: Redis;
    onRiderLocation?: (riderId: string, lat: number, lon: number) => Promise<void> | void;
  }
): DeliverySocketBundle {
  const io = new SocketIOServer(httpServer, {
    path: "/ws/delivery",
    cors: { origin: "*", credentials: true },
  });

  if (options?.redisPub && options?.redisSub) {
    io.adapter(createAdapter(options.redisPub, options.redisSub));
    logger.info("Socket.IO Redis Pub/Sub adapter attached for horizontal scaling");
  }

  io.on("connection", (socket) => {
    socket.on("join:rider", (riderId: string) => {
      if (typeof riderId === "string" && riderId) {
        socket.join(`rider:${riderId}`);
      }
    });

    socket.on("join:order", (orderId: string) => {
      if (typeof orderId === "string" && orderId) {
        socket.join(`order:${orderId}`);
      }
    });

    socket.on("rider:location", async (payload: { riderId: string; lat: number; lon: number }) => {
      if (
        payload &&
        typeof payload.riderId === "string" &&
        typeof payload.lat === "number" &&
        typeof payload.lon === "number"
      ) {
        await options?.onRiderLocation?.(payload.riderId, payload.lat, payload.lon);
      }
    });
  });

  const emitter: RealtimeEmitter = {
    emitToRider(riderId, event, payload) {
      io.to(`rider:${riderId}`).emit(event, payload);
    },
    emitToOrder(orderId, event, payload) {
      io.to(`order:${orderId}`).emit(event, payload);
    },
  };

  return { io, emitter };
}
