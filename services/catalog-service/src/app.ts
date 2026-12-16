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
import type { CatalogService } from "./services/catalogService";

const logger = createLogger("catalog-service");

const createRestaurantSchema = z.object({
  name: z.string().min(2).max(120),
  description: z.string().max(600).optional(),
  addressText: z.string().min(5).max(300),
  city: z.string().min(2).max(80),
  country: z.string().min(2).max(80).optional(),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  cuisines: z.array(z.string().min(1)).min(1),
  prepTimeMinutes: z.number().int().min(5).max(180).optional(),
  imageUrl: z.string().url().optional(),
});

const modifierGroupSchema = z.object({
  name: z.string().min(1),
  required: z.boolean().default(false),
  minSelect: z.number().int().min(0).default(0),
  maxSelect: z.number().int().min(1).default(1),
  options: z.array(
    z.object({
      name: z.string().min(1),
      priceDeltaMinor: z.number().int().min(0).default(0),
    })
  ),
});

const createMenuSchema = z.object({
  name: z.string().min(2).max(120),
  description: z.string().max(500).optional(),
  category: z.string().min(2).max(60),
  priceMinor: z.number().int().min(0),
  currency: z.string().length(3).optional(),
  dietaryTags: z.array(z.string()).optional(),
  modifierGroups: z.array(modifierGroupSchema).optional(),
  imageUrl: z.string().url().optional(),
});

function getActor(req: express.Request): { id: string; role: UserRole } {
  const id = req.headers["x-user-id"] as string | undefined;
  const role = req.headers["x-user-role"] as UserRole | undefined;
  if (!id || !role) {
    throw new UnauthorizedError("Authentication required");
  }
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

export function createCatalogApp(catalogService: CatalogService) {
  const app = express();
  app.use(requestIdMiddleware);
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: "2mb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "catalog-service" });
  });

  const router = express.Router();

  // ---------------- Public Guest Browsing ----------------
  router.get("/restaurants", async (req, res, next) => {
    try {
      const page = await catalogService.listActiveRestaurants({
        limit: req.query.limit ? Number(req.query.limit) : 20,
        cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined,
        city: typeof req.query.city === "string" ? req.query.city : undefined,
        cuisine: typeof req.query.cuisine === "string" ? req.query.cuisine : undefined,
        lat: req.query.lat !== undefined ? Number(req.query.lat) : undefined,
        lon: req.query.lon !== undefined ? Number(req.query.lon) : undefined,
        radiusKm: req.query.radiusKm !== undefined ? Number(req.query.radiusKm) : undefined,
      });
      res.json({ success: true, ...page });
    } catch (err) {
      next(err);
    }
  });

  router.get("/restaurants/:id", async (req, res, next) => {
    try {
      const result = await catalogService.getRestaurantById(req.params.id);
      res.setHeader("X-Cache", result.fromCache ? "HIT" : "MISS");
      res.json({ success: true, restaurant: result.restaurant, menus: result.menus });
    } catch (err) {
      next(err);
    }
  });

  router.get("/restaurants/:id/menus", async (req, res, next) => {
    try {
      const result = await catalogService.getRestaurantMenus(req.params.id);
      res.setHeader("X-Cache", result.fromCache ? "HIT" : "MISS");
      res.json({ success: true, menus: result.menus });
    } catch (err) {
      next(err);
    }
  });

  // ---------------- Owner Management ----------------
  router.post("/restaurants", requireGatewayRoles("owner", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      const body = createRestaurantSchema.parse(req.body);
      const restaurant = await catalogService.createRestaurant(actor.id, body);
      res.status(201).json({ success: true, restaurant });
    } catch (err) {
      next(err);
    }
  });

  router.put("/restaurants/:id", requireGatewayRoles("owner", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      const patch = z
        .object({
          name: z.string().min(2).max(120).optional(),
          description: z.string().max(600).optional(),
          prepTimeMinutes: z.number().int().min(5).max(180).optional(),
          isOpen: z.boolean().optional(),
          cuisines: z.array(z.string().min(1)).optional(),
        })
        .parse(req.body);
      const restaurant = await catalogService.updateRestaurant(req.params.id, actor, patch);
      res.json({ success: true, restaurant });
    } catch (err) {
      next(err);
    }
  });

  router.post("/restaurants/:id/menus", requireGatewayRoles("owner", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      const body = createMenuSchema.parse(req.body);
      const menu = await catalogService.addMenuItem(req.params.id, actor, body);
      res.status(201).json({ success: true, menu });
    } catch (err) {
      next(err);
    }
  });

  router.patch("/menus/:id/availability", requireGatewayRoles("owner", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      const { available } = z.object({ available: z.boolean() }).parse(req.body);
      const menu = await catalogService.updateMenuItem(req.params.id, actor, { available });
      res.json({ success: true, menu });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/menus/:id", requireGatewayRoles("owner", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      await catalogService.deleteMenuItem(req.params.id, actor);
      res.json({ success: true, message: "Menu item deleted" });
    } catch (err) {
      next(err);
    }
  });

  // ---------------- SuperAdmin Approvals ----------------
  router.get("/admin/restaurants/pending", requireGatewayRoles("superAdmin"), async (_req, res, next) => {
    try {
      const pending = await catalogService.listPendingRestaurants();
      res.json({ success: true, restaurants: pending });
    } catch (err) {
      next(err);
    }
  });

  router.patch("/admin/restaurants/:id/approve", requireGatewayRoles("superAdmin"), async (req, res, next) => {
    try {
      const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
      const restaurant = await catalogService.approveRestaurant(req.params.id, approve);
      res.json({ success: true, restaurant });
    } catch (err) {
      next(err);
    }
  });

  router.get("/admin/menus/pending", requireGatewayRoles("superAdmin"), async (_req, res, next) => {
    try {
      const pending = await catalogService.listPendingMenus();
      res.json({ success: true, menus: pending });
    } catch (err) {
      next(err);
    }
  });

  router.patch("/admin/menus/:id/approve", requireGatewayRoles("superAdmin"), async (req, res, next) => {
    try {
      const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
      const menu = await catalogService.approveMenuItem(req.params.id, approve);
      res.json({ success: true, menu });
    } catch (err) {
      next(err);
    }
  });

  app.use("/api/v2/catalog", router);
  app.use("/", router);
  app.use(createErrorHandler(logger));
  return app;
}
