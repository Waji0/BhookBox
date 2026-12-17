import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { PROTO_PATHS } from "@bhookbox/proto";
import { createLogger } from "@bhookbox/shared-utils";
import type { DeliveryService } from "../services/deliveryService";

const logger = createLogger("delivery-grpc");

export function createDeliveryGrpcServer(deliveryService: DeliveryService): grpc.Server {
  const packageDef = protoLoader.loadSync(PROTO_PATHS.DELIVERY, {
    keepCase: true,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });

  const proto = grpc.loadPackageDefinition(packageDef) as any;
  const server = new grpc.Server();

  server.addService(proto.bhookbox.delivery.v1.DeliveryService.service, {
    EstimateDeliveryEta: async (
      call: grpc.ServerUnaryCall<
        { pickup_lat: number; pickup_lon: number; dropoff_lat: number; dropoff_lon: number },
        any
      >,
      callback: grpc.sendUnaryData<any>
    ) => {
      try {
        const res = await deliveryService.estimateEta(
          { lat: call.request.pickup_lat, lon: call.request.pickup_lon },
          { lat: call.request.dropoff_lat, lon: call.request.dropoff_lon }
        );
        return callback(null, {
          distance_km: res.distanceKm,
          estimated_minutes: res.estimatedMinutes,
          delivery_fee_minor: res.deliveryFeeMinor,
          nearby_riders_count: res.nearbyRidersCount,
        });
      } catch (err) {
        logger.error("gRPC EstimateDeliveryEta error", { error: String(err) });
        return callback({ code: grpc.status.INTERNAL, message: "Internal error" });
      }
    },
  });

  return server;
}

export function startDeliveryGrpcServer(server: grpc.Server, port: number | string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.bindAsync(`0.0.0.0:${port}`, grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
      if (err) return reject(err);
      logger.info("Delivery gRPC server listening", { port: boundPort });
      return resolve(boundPort);
    });
  });
}
