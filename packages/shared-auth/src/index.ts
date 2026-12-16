import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { ForbiddenError, UnauthorizedError } from "@forksquare/shared-utils";

export type UserRole = "customer" | "owner" | "rider" | "superAdmin";

export interface AccessTokenPayload {
  sub: string;       // userId (UUID)
  email: string;
  role: UserRole;
  sid: string;       // sessionId (for stateful revocation in Redis/PG)
  jti: string;       // unique token id (for blacklisting)
  iat?: number;
  exp?: number;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AccessTokenPayload;
    }
  }
}

export interface VerifyOptions {
  publicKeyOrSecret: string;
  algorithms?: jwt.Algorithm[];
  isRevoked?: (payload: AccessTokenPayload) => Promise<boolean>;
}

/**
 * Verifies an Access Token (Bearer header or `fs2_access` cookie)
 * and optionally checks Redis revocation/session validity.
 */
export function createAuthMiddleware(options: VerifyOptions) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
      const cookieToken = (req as Request & { cookies?: Record<string, string> }).cookies?.fs2_access;
      const token = bearerToken || cookieToken;

      if (!token) {
        return next(new UnauthorizedError("Missing access token"));
      }

      const decoded = jwt.verify(token, options.publicKeyOrSecret, {
        algorithms: options.algorithms ?? ["RS256", "HS256"],
      }) as AccessTokenPayload;

      if (options.isRevoked && (await options.isRevoked(decoded))) {
        return next(new UnauthorizedError("Session has been revoked"));
      }

      req.auth = decoded;
      return next();
    } catch {
      return next(new UnauthorizedError("Invalid or expired access token"));
    }
  };
}

/**
 * RBAC Guard: ensures the authenticated user has one of the allowed roles.
 * Fixes v1's missing role checks on admin/owner/rider routes.
 */
export function requireRoles(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) {
      return next(new UnauthorizedError("Authentication required"));
    }
    if (!allowedRoles.includes(req.auth.role)) {
      return next(
        new ForbiddenError(`Role '${req.auth.role}' is not permitted; requires: ${allowedRoles.join(", ")}`)
      );
    }
    return next();
  };
}
