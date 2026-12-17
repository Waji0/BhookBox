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
import type { DeliveryService } from "./services/deliveryService";

const logger = createLogger("delivery-service");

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

export function createDeliveryApp(deliveryService: DeliveryService) {
  const app = express();
  app.use(requestIdMiddleware);
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: "1mb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "delivery-service" });
  });

  const router = express.Router();

  // ---------------- Rider Vehicle KYC ----------------
  router.post("/vehicles", requireGatewayRoles("rider", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      const body = z
        .object({
          companyName: z.string().min(2),
          model: z.string().min(1),
          year: z.string().min(4),
          registrationNumber: z.string().min(3),
          numberPlate: z.string().min(3),
        })
        .parse(req.body);
      const vehicle = await deliveryService.registerVehicle(actor.id, body);
      res.status(201).json({ success: true, vehicle });
    } catch (err) {
      next(err);
    }
  });

  router.get("/admin/vehicles/pending", requireGatewayRoles("superAdmin"), async (_req, res, next) => {
    try {
      const vehicles = await deliveryService.listPendingVehicles();
      res.json({ success: true, vehicles });
    } catch (err) {
      next(err);
    }
  });

  router.patch("/admin/vehicles/:id/approve", requireGatewayRoles("superAdmin"), async (req, res, next) => {
    try {
      const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
      const vehicle = await deliveryService.approveVehicle(req.params.id, approve);
      res.json({ success: true, vehicle });
    } catch (err) {
      next(err);
    }
  });

  // ---------------- Rider Shift & GPS Heartbeat ----------------
  router.post("/riders/shift", requireGatewayRoles("rider", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      const body = z
        .object({
          online: z.boolean(),
          lat: z.number().min(-90).max(90).optional(),
          lon: z.number().min(-180).max(180).optional(),
        })
        .parse(req.body);
      const result = await deliveryService.setRiderShift(
        actor.id,
        body.online,
        body.lat !== undefined && body.lon !== undefined ? { lat: body.lat, lon: body.lon } : undefined
      );
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.post("/riders/location", requireGatewayRoles("rider", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      const { lat, lon } = z
        .object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) })
        .parse(req.body);
      const result = await deliveryService.updateRiderLocation(actor.id, { lat, lon });
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  // ---------------- Assignments, Atomic Accept, Status & OTP ----------------
  router.get("/assignments/available", requireGatewayRoles("rider", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      const assignments = await deliveryService.listAvailableAssignments(actor.id);
      res.json({ success: true, assignments });
    } catch (err) {
      next(err);
    }
  });

  router.patch("/assignments/:id/accept", requireGatewayRoles("rider", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      const assignment = await deliveryService.acceptAssignment(req.params.id, actor.id);
      res.json({ success: true, assignment });
    } catch (err) {
      next(err);
    }
  });

  router.patch("/assignments/:id/status", requireGatewayRoles("rider", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      const { status } = z
        .object({
          status: z.enum(["arrived_at_restaurant", "picked_up", "on_the_way", "arrived_at_customer"]),
        })
        .parse(req.body);
      const result = await deliveryService.updateDeliveryStatus(req.params.id, actor.id, status);
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.post("/assignments/:id/verify-otp", requireGatewayRoles("rider", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      const { otp } = z.object({ otp: z.string().length(6) }).parse(req.body);
      const assignment = await deliveryService.verifyDeliveryOtp(req.params.id, actor.id, otp);
      res.json({ success: true, assignment });
    } catch (err) {
      next(err);
    }
  });

  router.get("/dashboard", requireGatewayRoles("rider", "superAdmin"), async (req, res, next) => {
    try {
      const actor = getActor(req);
      const dashboard = await deliveryService.getRiderDashboard(actor.id);
      res.json({ success: true, dashboard });
    } catch (err) {
      next(err);
    }
  });

  // ---------------- Live Customer Tracking & In-App Chat ----------------
  router.get("/track/:orderId", async (req, res, next) => {
    try {
      getActor(req);
      const tracking = await deliveryService.getOrderTracking(req.params.orderId);
      res.json({ success: true, ...tracking });
    } catch (err) {
      next(err);
    }
  });

  router.get("/chat/:orderId", async (req, res, next) => {
    try {
      getActor(req);
      const messages = await deliveryService.listChatMessages(req.params.orderId);
      res.json({ success: true, messages });
    } catch (err) {
      next(err);
    }
  });

  router.post("/chat/:orderId", async (req, res, next) => {
    try {
      const actor = getActor(req);
      const { message } = z.object({ message: z.string().min(1).max(500) }).parse(req.body);
      const saved = await deliveryService.sendChatMessage(req.params.orderId, actor, message);
      res.status(201).json({ success: true, message: saved });
    } catch (err) {
      next(err);
    }
  });

  app.use("/api/v2/delivery", router);
  app.use("/", router);
  app.use(createErrorHandler(logger));
  return app;
}
