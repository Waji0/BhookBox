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
import type { ReviewAnalyticsService } from "./services/reviewAnalyticsService";

const logger = createLogger("review-analytics-service");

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

export function createReviewAnalyticsApp(service: ReviewAnalyticsService) {
  const app = express();
  app.use(requestIdMiddleware);
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: "1mb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "review-analytics-service" });
  });

  // ---------------- Reviews ----------------
  const reviewRouter = express.Router();

  reviewRouter.get("/target/:targetId", async (req, res, next) => {
    try {
      const data = await service.listTargetReviews(req.params.targetId, {
        limit: req.query.limit ? Number(req.query.limit) : 20,
        cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined,
      });
      res.json({ success: true, ...data });
    } catch (err) {
      next(err);
    }
  });

  reviewRouter.post("/", async (req, res, next) => {
    try {
      const actor = getActor(req);
      const body = z
        .object({
          userName: z.string().min(1).default("BhookBox Customer"),
          orderId: z.string().min(1),
          targetType: z.enum(["restaurant", "rider"]),
          targetId: z.string().min(1),
          rating: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
          comment: z.string().max(500).default(""),
        })
        .parse(req.body);

      const result = await service.submitReview({ ...body, userId: actor.id });
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  reviewRouter.post(
    "/:reviewId/reply",
    requireGatewayRoles("owner", "superAdmin"),
    async (req, res, next) => {
      try {
        const { reply } = z.object({ reply: z.string().min(1).max(500) }).parse(req.body);
        const review = await service.replyToReview(req.params.reviewId, reply);
        res.json({ success: true, review });
      } catch (err) {
        next(err);
      }
    }
  );

  // ---------------- CQRS Analytics ----------------
  const analyticsRouter = express.Router();

  analyticsRouter.get("/admin/overview", requireGatewayRoles("superAdmin"), (_req, res) => {
    res.json({ success: true, overview: service.getAdminOverview() });
  });

  analyticsRouter.get(
    "/owner/:restaurantId",
    requireGatewayRoles("owner", "superAdmin"),
    async (req, res, next) => {
      try {
        const analytics = await service.getOwnerAnalytics(req.params.restaurantId);
        res.json({ success: true, analytics });
      } catch (err) {
        next(err);
      }
    }
  );

  app.use("/api/v2/reviews", reviewRouter);
  app.use("/api/v2/analytics", analyticsRouter);
  app.use(createErrorHandler(logger));
  return app;
}
