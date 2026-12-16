import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import type { AccessTokenPayload } from "@bhookbox/shared-auth";
import { UnauthorizedError } from "@bhookbox/shared-utils";

export interface JwksVerifierOptions {
  jwksUrl: string;
  isRevoked?: (payload: AccessTokenPayload) => Promise<boolean>;
  cacheTtlMs?: number;
}

/**
 * Fetches & caches Auth Service's public RSA keys from `/.well-known/jwks.json`.
 * Verifies RS256 JWTs at the Gateway edge without calling Auth Service on every request,
 * and injects trusted `X-User-Id`, `X-User-Role`, and `X-Session-Id` headers downstream.
 */
export function createGatewayJwtMiddleware(options: JwksVerifierOptions) {
  let cachedKeys = new Map<string, string>();
  let cacheExpiresAt = 0;
  const cacheTtlMs = options.cacheTtlMs ?? 5 * 60 * 1000;

  async function getPublicKeyPem(kid?: string): Promise<string | null> {
    if (Date.now() > cacheExpiresAt || cachedKeys.size === 0 || (kid && !cachedKeys.has(kid))) {
      const res = await fetch(options.jwksUrl);
      if (!res.ok) return null;
      const body = (await res.json()) as { keys: Array<Record<string, unknown>> };
      const nextMap = new Map<string, string>();
      for (const jwk of body.keys ?? []) {
        const keyObj = crypto.createPublicKey({ key: jwk as any, format: "jwk" });
        const pem = keyObj.export({ type: "spki", format: "pem" }).toString();
        nextMap.set(String(jwk.kid ?? "default"), pem);
      }
      cachedKeys = nextMap;
      cacheExpiresAt = Date.now() + cacheTtlMs;
    }
    if (kid && cachedKeys.has(kid)) return cachedKeys.get(kid)!;
    return cachedKeys.values().next().value ?? null;
  }

  return async (req: Request, _res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
    const cookieToken = req.cookies?.bb_access as string | undefined;
    const token = bearer || cookieToken;

    // Guest requests pass through without headers; downstream protected routes enforce auth
    if (!token) {
      delete req.headers["x-user-id"];
      delete req.headers["x-user-role"];
      delete req.headers["x-session-id"];
      return next();
    }

    try {
      const decodedComplete = jwt.decode(token, { complete: true }) as { header?: { kid?: string } } | null;
      const pem = await getPublicKeyPem(decodedComplete?.header?.kid);
      if (!pem) {
        return next(new UnauthorizedError("Unable to load signing keys"));
      }

      const payload = jwt.verify(token, pem, { algorithms: ["RS256"] }) as AccessTokenPayload;
      if (options.isRevoked && (await options.isRevoked(payload))) {
        return next(new UnauthorizedError("Session has been revoked"));
      }

      req.auth = payload;
      req.headers["x-user-id"] = payload.sub;
      req.headers["x-user-role"] = payload.role;
      req.headers["x-session-id"] = payload.sid;
      return next();
    } catch {
      return next(new UnauthorizedError("Invalid or expired access token"));
    }
  };
}
