import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import { z } from "zod";
import {
  createErrorHandler,
  createLogger,
  requestIdMiddleware,
  UnauthorizedError,
} from "@bhookbox/shared-utils";
import { createAuthMiddleware, requireRoles } from "@bhookbox/shared-auth";
import type { KeyPairBundle } from "./config/keys";
import type { SessionCache } from "./store/types";
import type { AuthService } from "./services/authService";

const logger = createLogger("auth-service");

const signupSchema = z.object({
  fullName: z.string().min(2).max(120),
  email: z.string().email(),
  password: z.string().min(8).max(128),
  phone: z.string().min(7).max(32).optional(),
  role: z.enum(["customer", "owner", "rider"]).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const addressSchema = z.object({
  label: z.string().min(1).max(32).default("Home"),
  addressText: z.string().min(5).max(300),
  city: z.string().min(2).max(80),
  country: z.string().min(2).max(80).default("Pakistan"),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  isDefault: z.boolean().optional(),
});

const updateProfileSchema = z.object({
  fullName: z.string().min(2).max(120).optional(),
  phone: z.string().min(7).max(32).optional(),
  avatarUrl: z.string().url().optional(),
});

function setAuthCookies(res: express.Response, accessToken: string, refreshToken: string) {
  const secure = process.env.NODE_ENV === "production";
  res.cookie("bb_access", accessToken, {
    httpOnly: true,
    sameSite: "lax",
    secure,
    maxAge: 15 * 60 * 1000,
  });
  res.cookie("bb_refresh", refreshToken, {
    httpOnly: true,
    sameSite: "strict",
    secure,
    path: "/api/v2/auth",
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

export function createAuthApp(deps: {
  authService: AuthService;
  keys: KeyPairBundle;
  cache: SessionCache;
}) {
  const { authService, keys, cache } = deps;
  const app = express();

  app.use(requestIdMiddleware);
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());

  const authenticate = createAuthMiddleware({
    publicKeyOrSecret: keys.publicKeyPem,
    algorithms: ["RS256"],
    isRevoked: (payload) => cache.isTokenOrSessionRevoked(payload.jti, payload.sid),
  });

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "auth-service" });
  });

  const router = express.Router();

  // JWKS endpoint for offline RS256 verification by API Gateway & other services
  router.get("/.well-known/jwks.json", (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(keys.jwks);
  });

  router.post("/signup", async (req, res, next) => {
    try {
      const body = signupSchema.parse(req.body);
      const result = await authService.signup({
        ...body,
        userAgent: req.headers["user-agent"] ?? "",
        ipAddress: req.ip ?? "",
      });
      setAuthCookies(res, result.tokens.accessToken, result.tokens.refreshToken);
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.post("/login", async (req, res, next) => {
    try {
      const body = loginSchema.parse(req.body);
      const result = await authService.login({
        ...body,
        userAgent: req.headers["user-agent"] ?? "",
        ipAddress: req.ip ?? "",
      });
      setAuthCookies(res, result.tokens.accessToken, result.tokens.refreshToken);
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.post("/refresh", async (req, res, next) => {
    try {
      const refreshToken = (req.cookies?.bb_refresh as string | undefined) ?? (req.body?.refreshToken as string | undefined);
      if (!refreshToken) {
        throw new UnauthorizedError("Missing refresh token");
      }
      const result = await authService.refresh({
        refreshToken,
        userAgent: req.headers["user-agent"] ?? "",
        ipAddress: req.ip ?? "",
      });
      setAuthCookies(res, result.tokens.accessToken, result.tokens.refreshToken);
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.post("/logout", authenticate, async (req, res, next) => {
    try {
      await authService.logout(req.auth!);
      res.clearCookie("bb_access");
      res.clearCookie("bb_refresh", { path: "/api/v2/auth" });
      res.json({ success: true, message: "Logged out" });
    } catch (err) {
      next(err);
    }
  });

  router.post("/logout-all", authenticate, async (req, res, next) => {
    try {
      const result = await authService.logoutAll(req.auth!);
      res.clearCookie("bb_access");
      res.clearCookie("bb_refresh", { path: "/api/v2/auth" });
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.post("/verify-email", async (req, res, next) => {
    try {
      const { code } = z.object({ code: z.string().min(4) }).parse(req.body);
      const user = await authService.verifyEmail(code);
      res.json({ success: true, user });
    } catch (err) {
      next(err);
    }
  });

  router.post("/forgot-password", async (req, res, next) => {
    try {
      const { email } = z.object({ email: z.string().email() }).parse(req.body);
      const result = await authService.forgotPassword(email);
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.post("/reset-password", async (req, res, next) => {
    try {
      const { token, newPassword } = z
        .object({ token: z.string().min(10), newPassword: z.string().min(8).max(128) })
        .parse(req.body);
      const result = await authService.resetPassword(token, newPassword);
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  // OAuth 2.0 + PKCE (Google)
  router.get("/oauth/google", async (req, res, next) => {
    try {
      const role = z.enum(["customer", "owner", "rider"]).optional().parse(req.query.role);
      const result = await authService.startGoogleOAuth(role ?? "customer");
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.get("/oauth/google/callback", async (req, res, next) => {
    try {
      const { code, state } = z
        .object({ code: z.string().min(1), state: z.string().min(1) })
        .parse(req.query);
      const result = await authService.handleGoogleOAuthCallback({
        code,
        state,
        userAgent: req.headers["user-agent"] ?? "",
        ipAddress: req.ip ?? "",
      });
      setAuthCookies(res, result.tokens.accessToken, result.tokens.refreshToken);
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  // Authenticated Profile, Sessions & Address Book
  router.get("/me", authenticate, async (req, res, next) => {
    try {
      const user = await authService.getUserById(req.auth!.sub);
      res.json({ success: true, user });
    } catch (err) {
      next(err);
    }
  });

  router.put("/me", authenticate, async (req, res, next) => {
    try {
      const patch = updateProfileSchema.parse(req.body);
      const user = await authService.updateProfile(req.auth!.sub, patch);
      res.json({ success: true, user });
    } catch (err) {
      next(err);
    }
  });

  router.get("/sessions", authenticate, async (req, res, next) => {
    try {
      const sessions = await authService.listSessions(req.auth!.sub);
      res.json({ success: true, sessions });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/sessions/:sid", authenticate, async (req, res, next) => {
    try {
      await authService.revokeOwnSession(req.auth!.sub, req.params.sid);
      res.json({ success: true, message: "Session revoked" });
    } catch (err) {
      next(err);
    }
  });

  router.get("/addresses", authenticate, async (req, res, next) => {
    try {
      const addresses = await authService.listAddresses(req.auth!.sub);
      res.json({ success: true, addresses });
    } catch (err) {
      next(err);
    }
  });

  router.post("/addresses", authenticate, async (req, res, next) => {
    try {
      const body = addressSchema.parse(req.body);
      const address = await authService.addAddress(req.auth!.sub, body);
      res.status(201).json({ success: true, address });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/addresses/:id", authenticate, async (req, res, next) => {
    try {
      await authService.deleteAddress(req.auth!.sub, req.params.id);
      res.json({ success: true, message: "Address deleted" });
    } catch (err) {
      next(err);
    }
  });

  // SuperAdmin RBAC Endpoints (Cursor-Paginated)
  router.get("/admin/users", authenticate, requireRoles("superAdmin"), async (req, res, next) => {
    try {
      const limit = req.query.limit ? Number(req.query.limit) : 20;
      const cursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
      const role = z
        .enum(["customer", "owner", "rider", "superAdmin"])
        .optional()
        .parse(req.query.role);

      const page = await authService.adminListUsers({ limit, cursor, role });
      res.json({ success: true, ...page });
    } catch (err) {
      next(err);
    }
  });

  router.patch("/admin/users/:id/role", authenticate, requireRoles("superAdmin"), async (req, res, next) => {
    try {
      const { role } = z
        .object({ role: z.enum(["customer", "owner", "rider", "superAdmin"]) })
        .parse(req.body);
      const user = await authService.adminUpdateRole(req.params.id, role);
      res.json({ success: true, user });
    } catch (err) {
      next(err);
    }
  });

  // Mount under both /api/v2/auth and / (so direct & gateway-rewritten calls both work)
  app.use("/api/v2/auth", router);
  app.use("/", router);

  app.use(createErrorHandler(logger));
  return app;
}
