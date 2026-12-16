import crypto from "crypto";
import express from "express";
import cors from "cors";
import { z } from "zod";
import {
  createErrorHandler,
  createLogger,
  ForbiddenError,
  requestIdMiddleware,
  UnauthorizedError,
} from "@bhookbox/shared-utils";
import type { UserRole } from "@bhookbox/shared-auth";
import type { OrderService } from "./services/orderService";
import type { OrderStatus } from "./store/types";

const logger = createLogger("order-service");

const checkoutSchema = z.object({
  paymentMethod: z.enum(["COD", "ONLINE"]).default("ONLINE"),
  couponCode: z.string().min(2).max(40).optional(),
  deliveryAddress: z.object({
    name: z.string().min(2),
    phone: z.string().min(7),
    addressText: z.string().min(5),
    city: z.string().min(2),
    country: z.string().default("Pakistan"),
    lat: z.number(),
    lon: z.number(),
  }),
  restaurants: z
    .array(
      z.object({
        restaurantId: z.string().min(1),
        items: z.array(z.object({ menuId: z.string().min(1), quantity: z.number().int().min(1) })).min(1),
      })
    )
    .min(1),
});

function getActor(req: express.Request): { id: string; role: UserRole } {
  const id = req.headers["x-user-id"] as string | undefined;
  const role = req.headers["x-user-role"] as UserRole | undefined;
  if (!id || !role) throw new UnauthorizedError("Authentication required");
  return { id, role };
}

function requireGatewayRoles(...roles: UserRole[]) {
  return (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    try {
      const actor = getActor(req);
      if (!roles.includes(actor.role)) {
        return next(new ForbiddenError(`Requires role: ${roles.join(", ")}`));
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export function createOrderApp(orderService: OrderService) {
  const app = express();
  app.use(requestIdMiddleware);
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: "2mb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "order-service" });
  });

  const router = express.Router();

  // NOTE: Static routes (/checkout, /me, /admin/all, /restaurant/...) MUST come before /:orderId
  // (Directly fixes ForkSquare v1's route-swallowing bug!)

  router.post("/checkout", async (req, res, next) => {
    try {
      const actor = getActor(req);
      const body = checkoutSchema.parse(req.body);
      const idempotencyKey =
        (req.headers["idempotency-key"] as string | undefined)?.trim() || crypto.randomUUID();

      const result = await orderService.checkout({
        userId: actor.id,
        idempotencyKey,
        ...body,
      });

      res.status(result.deduplicated ? 200 : 201).json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.get("/me", async (req, res, next) => {
    try {
      const actor = getActor(req);
      const page = await orderService.listUserOrders(actor.id, {
        limit: req.query.limit ? Number(req.query.limit) : 20,
        cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined,
      });
      res.json({ success: true, ...page });
    } catch (err) {
      next(err);
    }
  });

  router.get("/admin/all", requireGatewayRoles("superAdmin"), async (req, res, next) => {
    try {
      const page = await orderService.adminListAllOrders({
        limit: req.query.limit ? Number(req.query.limit) : 20,
        cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined,
      });
      res.json({ success: true, ...page });
    } catch (err) {
      next(err);
    }
  });

  router.get(
    "/restaurant/:restaurantId",
    requireGatewayRoles("owner", "superAdmin"),
    async (req, res, next) => {
      try {
        const page = await orderService.listRestaurantSubOrders(req.params.restaurantId, {
          status: typeof req.query.status === "string" ? (req.query.status as OrderStatus) : undefined,
          limit: req.query.limit ? Number(req.query.limit) : 20,
          cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined,
        });
        res.json({ success: true, ...page });
      } catch (err) {
        next(err);
      }
    }
  );

  router.patch(
    "/restaurant-orders/:subOrderId/status",
    requireGatewayRoles("owner", "superAdmin"),
    async (req, res, next) => {
      try {
        const { status } = z
          .object({
            status: z.enum([
              "confirmed",
              "preparing",
              "ready_for_pickup",
              "out_for_delivery",
              "delivered",
              "cancelled",
            ]),
          })
          .parse(req.body);
        const subOrder = await orderService.updateSubOrderStatus(req.params.subOrderId, status);
        res.json({ success: true, subOrder });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post("/:orderId/cancel", async (req, res, next) => {
    try {
      const actor = getActor(req);
      const order = await orderService.cancelOrder(req.params.orderId, actor);
      res.json({ success: true, order });
    } catch (err) {
      next(err);
    }
  });

  router.get("/:orderId", async (req, res, next) => {
    try {
      const actor = getActor(req);
      const order = await orderService.getOrderById(req.params.orderId, actor);
      res.json({ success: true, order });
    } catch (err) {
      next(err);
    }
  });

  app.use("/api/v2/orders", router);
  app.use("/", router);
  app.use(createErrorHandler(logger));
  return app;
}
