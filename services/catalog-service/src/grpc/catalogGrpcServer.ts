import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { PROTO_PATHS } from "@bhookbox/proto";
import { createLogger } from "@bhookbox/shared-utils";
import type { CatalogService } from "../services/catalogService";

const logger = createLogger("catalog-grpc");

export function createCatalogGrpcServer(catalogService: CatalogService): grpc.Server {
  const packageDef = protoLoader.loadSync(PROTO_PATHS.CATALOG, {
    keepCase: true,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });

  const proto = grpc.loadPackageDefinition(packageDef) as any;
  const server = new grpc.Server();

  server.addService(proto.bhookbox.catalog.v1.CatalogService.service, {
    VerifyMenuItems: async (
      call: grpc.ServerUnaryCall<
        { restaurant_id: string; items: Array<{ menu_id: string; quantity: number }> },
        any
      >,
      callback: grpc.sendUnaryData<any>
    ) => {
      try {
        const result = await catalogService.verifyMenuItems(
          call.request.restaurant_id,
          (call.request.items ?? []).map((i) => ({ menuId: i.menu_id, quantity: i.quantity }))
        );
        return callback(null, {
          valid: result.valid,
          reason: result.reason,
          items: result.items,
          subtotal_minor: result.subtotalMinor,
        });
      } catch (err) {
        logger.error("gRPC VerifyMenuItems error", { error: String(err) });
        return callback({ code: grpc.status.INTERNAL, message: "Internal error" });
      }
    },

    GetRestaurantSummary: async (
      call: grpc.ServerUnaryCall<{ restaurant_id: string }, any>,
      callback: grpc.sendUnaryData<any>
    ) => {
      try {
        const { restaurant } = await catalogService.getRestaurantById(call.request.restaurant_id);
        return callback(null, {
          id: restaurant.id,
          name: restaurant.name,
          city: restaurant.city,
          lat: restaurant.location.coordinates[1],
          lon: restaurant.location.coordinates[0],
          is_open: restaurant.isOpen,
          approve: restaurant.approve,
        });
      } catch {
        return callback({ code: grpc.status.NOT_FOUND, message: "Restaurant not found" });
      }
    },
  });

  return server;
}

export function startCatalogGrpcServer(server: grpc.Server, port: number | string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.bindAsync(`0.0.0.0:${port}`, grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
      if (err) return reject(err);
      logger.info("Catalog gRPC server listening", { port: boundPort });
      return resolve(boundPort);
    });
  });
}
