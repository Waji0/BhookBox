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
import type { NotificationWebhookService } from "./services/notificationWebhookService";

const logger = createLogger("notification-webhook-service");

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

export function createNotificationWebhookApp(service: NotificationWebhookService) {
  const app = express();
  app.use(requestIdMiddleware);
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: "1mb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "notification-webhook-service" });
  });

  // ---------------- Outbound Partner POS Webhooks ----------------
  const webhookRouter = express.Router();

  webhookRouter.post(
    "/endpoints",
    requireGatewayRoles("owner", "superAdmin"),
    (req, res, next) => {
      try {
        const actor = getActor(req);
        const body = z
          .object({
            restaurantId: z.string().min(1),
            url: z.string().url(),
            events: z.array(z.string().min(1)).min(1),
            allowLocalForTest: z.boolean().optional(),
          })
          .parse(req.body);
        const endpoint = service.registerEndpoint({ ...body, ownerId: actor.id });
        res.status(201).json({ success: true, endpoint });
      } catch (err) {
        next(err);
      }
    }
  );

  webhookRouter.get("/endpoints", requireGatewayRoles("owner", "superAdmin"), (req, res, next) => {
    try {
      const actor = getActor(req);
      const endpoints = service.listEndpoints(actor.id, actor.role === "superAdmin");
      res.json({ success: true, endpoints });
    } catch (err) {
      next(err);
    }
  });

  webhookRouter.delete("/endpoints/:id", requireGatewayRoles("owner", "superAdmin"), (req, res, next) => {
    try {
      const actor = getActor(req);
      service.deleteEndpoint(req.params.id, actor.id, actor.role === "superAdmin");
      res.json({ success: true, message: "Webhook endpoint deleted" });
    } catch (err) {
      next(err);
    }
  });

  webhookRouter.get("/deliveries", requireGatewayRoles("owner", "superAdmin"), (req, res, next) => {
    try {
      const endpointId = typeof req.query.endpointId === "string" ? req.query.endpointId : undefined;
      const deliveries = service.listDeliveryLogs(endpointId);
      res.json({ success: true, deliveries });
    } catch (err) {
      next(err);
    }
  });

  // ---------------- User Notifications ----------------
  const notifRouter = express.Router();

  notifRouter.get("/me", (req, res, next) => {
    try {
      const actor = getActor(req);
      const notifications = service.listUserNotifications(actor.id);
      res.json({ success: true, notifications });
    } catch (err) {
      next(err);
    }
  });

  app.use("/api/v2/webhooks", webhookRouter);
  app.use("/api/v2/notifications", notifRouter);
  app.use(createErrorHandler(logger));
  return app;
}
