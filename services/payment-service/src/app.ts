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
import type { PaymentService } from "./services/paymentService";

const logger = createLogger("payment-service");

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

export function createPaymentApp(paymentService: PaymentService) {
  const app = express();
  app.use(requestIdMiddleware);
  app.use(cors({ origin: true, credentials: true }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "payment-service" });
  });

  // Stripe Webhook MUST receive raw bytes BEFORE express.json() parses the body!
  app.post(
    "/api/v2/payments/webhooks/stripe",
    express.raw({ type: "application/json" }),
    async (req, res, next) => {
      try {
        const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));
        const signature = req.headers["stripe-signature"] as string | undefined;
        const result = await paymentService.handleStripeWebhook(rawBody, signature);
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    }
  );

  app.use(express.json({ limit: "1mb" }));

  const router = express.Router();

  router.post("/checkout-session", async (req, res, next) => {
    try {
      const actor = getActor(req);
      const body = z
        .object({
          orderId: z.string().uuid(),
          amountMinor: z.number().int().positive(),
          currency: z.string().length(3).optional(),
          restaurantAccountId: z.string().uuid().optional(),
        })
        .parse(req.body);

      const idempotencyKey =
        (req.headers["idempotency-key"] as string | undefined)?.trim() || `pay-init:${body.orderId}`;

      const result = await paymentService.createCheckoutSession({
        ...body,
        userId: actor.id,
        idempotencyKey,
      });
      res.status(result.deduplicated ? 200 : 201).json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:orderId/refund", requireGatewayRoles("superAdmin"), async (req, res, next) => {
    try {
      const payment = await paymentService.refundPayment(req.params.orderId);
      res.json({ success: true, payment });
    } catch (err) {
      next(err);
    }
  });

  router.get("/ledger", requireGatewayRoles("superAdmin", "owner"), async (req, res, next) => {
    try {
      const orderId = typeof req.query.orderId === "string" ? req.query.orderId : undefined;
      const entries = await paymentService.listLedger(orderId);
      res.json({ success: true, entries });
    } catch (err) {
      next(err);
    }
  });

  app.use("/api/v2/payments", router);
  app.use("/", router);
  app.use(createErrorHandler(logger));
  return app;
}
