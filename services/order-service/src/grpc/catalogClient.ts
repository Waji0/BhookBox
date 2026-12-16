import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { PROTO_PATHS } from "@bhookbox/proto";

export interface VerifiedMenuItemResult {
  valid: boolean;
  reason: string;
  subtotalMinor: number;
  items: Array<{
    menuId: string;
    name: string;
    unitPriceMinor: number;
    quantity: number;
    lineTotalMinor: number;
    available: boolean;
  }>;
}

export interface RestaurantSummary {
  id: string;
  name: string;
  city: string;
  lat: number;
  lon: number;
  isOpen: boolean;
  approve: boolean;
}

export interface CatalogVerifierClient {
  verifyMenuItems(
    restaurantId: string,
    items: Array<{ menuId: string; quantity: number }>
  ): Promise<VerifiedMenuItemResult>;
  getRestaurantSummary(restaurantId: string): Promise<RestaurantSummary>;
}

/**
 * Real gRPC client talking to `catalog-service` over HTTP/2 + Protobuf.
 * Guarantees checkout uses authoritative server-side menu prices & availability.
 */
export class GrpcCatalogClient implements CatalogVerifierClient {
  private readonly client: any;

  constructor(address: string) {
    const pkgDef = protoLoader.loadSync(PROTO_PATHS.CATALOG, {
      keepCase: true,
      longs: Number,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const proto = grpc.loadPackageDefinition(pkgDef) as any;
    this.client = new proto.bhookbox.catalog.v1.CatalogService(
      address,
      grpc.credentials.createInsecure()
    );
  }

  verifyMenuItems(
    restaurantId: string,
    items: Array<{ menuId: string; quantity: number }>
  ): Promise<VerifiedMenuItemResult> {
    return new Promise((resolve, reject) => {
      this.client.VerifyMenuItems(
        {
          restaurant_id: restaurantId,
          items: items.map((i) => ({ menu_id: i.menuId, quantity: i.quantity })),
        },
        (err: any, resp: any) => {
          if (err) return reject(err);
          resolve({
            valid: Boolean(resp.valid),
            reason: resp.reason ?? "",
            subtotalMinor: Number(resp.subtotal_minor ?? 0),
            items: (resp.items ?? []).map((it: any) => ({
              menuId: it.menu_id,
              name: it.name,
              unitPriceMinor: Number(it.unit_price_minor),
              quantity: Number(it.quantity),
              lineTotalMinor: Number(it.line_total_minor),
              available: Boolean(it.available),
            })),
          });
        }
      );
    });
  }

  getRestaurantSummary(restaurantId: string): Promise<RestaurantSummary> {
    return new Promise((resolve, reject) => {
      this.client.GetRestaurantSummary({ restaurant_id: restaurantId }, (err: any, resp: any) => {
        if (err) return reject(err);
        resolve({
          id: resp.id,
          name: resp.name,
          city: resp.city,
          lat: Number(resp.lat),
          lon: Number(resp.lon),
          isOpen: Boolean(resp.is_open),
          approve: Boolean(resp.approve),
        });
      });
    });
  }

  close() {
    this.client?.close();
  }
}
