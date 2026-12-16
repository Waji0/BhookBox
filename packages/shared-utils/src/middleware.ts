import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { AppError } from "./errors";
import type { Logger } from "./logger";

declare global {
  namespace Express {
    interface Request {
      requestId?: string;
    }
  }
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction) {
  const existing = req.headers["x-request-id"];
  const reqId = typeof existing === "string" && existing.trim() ? existing : crypto.randomUUID();
  req.requestId = reqId;
  res.setHeader("X-Request-ID", reqId);
  next();
}

export function createErrorHandler(logger: Logger) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      return res.status(err.statusCode).json({
        success: false,
        error: {
          code: err.code,
          message: err.message,
          details: err.details,
          requestId: req.requestId,
        },
      });
    }

    if (err instanceof ZodError) {
      return res.status(400).json({
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "Request validation failed",
          details: err.flatten(),
          requestId: req.requestId,
        },
      });
    }

    logger.error("Unhandled error", {
      requestId: req.requestId,
      path: req.originalUrl,
      error: err instanceof Error ? err.message : String(err),
    });

    return res.status(500).json({
      success: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
        requestId: req.requestId,
      },
    });
  };
}
