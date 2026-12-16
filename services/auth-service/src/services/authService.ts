import crypto from "crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import {
  buildCursorPage,
  ConflictError,
  decodeCursor,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "@bhookbox/shared-utils";
import type { AccessTokenPayload, UserRole } from "@bhookbox/shared-auth";
import type { KeyPairBundle } from "../config/keys";
import type { AuthRepository, SessionCache, UserRecord } from "../store/types";

export interface OAuthProfile {
  provider: "google" | "github";
  providerUserId: string;
  email: string;
  fullName: string;
  avatarUrl?: string;
  emailVerified: boolean;
}

export type OAuthCodeExchanger = (params: {
  code: string;
  codeVerifier: string;
}) => Promise<OAuthProfile>;

const ACCESS_TTL_SECONDS = 15 * 60; // 15 minutes
const REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

function sha256(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function sanitizeUser(user: UserRecord) {
  return {
    id: user.id,
    fullName: user.fullName,
    email: user.email,
    phone: user.phone,
    role: user.role,
    avatarUrl: user.avatarUrl,
    isVerified: user.isVerified,
    isActive: user.isActive,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
  };
}

export class AuthService {
  constructor(
    private readonly repo: AuthRepository,
    private readonly cache: SessionCache,
    private readonly keys: KeyPairBundle,
    private readonly oauthExchanger?: OAuthCodeExchanger
  ) {}

  private async issueSessionPair(
    user: UserRecord,
    meta: { userAgent: string; ipAddress: string; familyId?: string }
  ) {
    const refreshToken = crypto.randomBytes(48).toString("base64url");
    const refreshTokenHash = sha256(refreshToken);
    const familyId = meta.familyId ?? crypto.randomUUID();
    const expiresAt = new Date(Date.now() + REFRESH_TTL_SECONDS * 1000);

    const session = await this.repo.createSession({
      userId: user.id,
      familyId,
      refreshTokenHash,
      userAgent: meta.userAgent,
      ipAddress: meta.ipAddress,
      expiresAt,
    });

    await this.cache.markSessionActive(session.id, user.id, REFRESH_TTL_SECONDS);

    const jti = crypto.randomUUID();
    const payload: AccessTokenPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      sid: session.id,
      jti,
    };

    const accessToken = jwt.sign(payload, this.keys.privateKeyPem, {
      algorithm: "RS256",
      expiresIn: ACCESS_TTL_SECONDS,
      keyid: this.keys.kid,
    });

    return {
      accessToken,
      refreshToken,
      expiresIn: ACCESS_TTL_SECONDS,
      sessionId: session.id,
    };
  }

  async signup(input: {
    fullName: string;
    email: string;
    password: string;
    phone?: string;
    role?: "customer" | "owner" | "rider";
    userAgent: string;
    ipAddress: string;
  }) {
    const existing = await this.repo.findUserByEmail(input.email);
    if (existing) {
      throw new ConflictError("An account with this email already exists");
    }

    const passwordHash = await bcrypt.hash(input.password, 10);
    const user = await this.repo.createUser({
      fullName: input.fullName.trim(),
      email: input.email.trim().toLowerCase(),
      passwordHash,
      phone: input.phone ?? null,
      role: input.role ?? "customer", // Never allow self-assigning superAdmin
      isVerified: false,
    });

    const verificationCode = crypto.randomInt(100000, 999999).toString();
    await this.repo.createVerificationToken({
      userId: user.id,
      type: "email_verify",
      tokenHash: sha256(verificationCode),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    const tokens = await this.issueSessionPair(user, {
      userAgent: input.userAgent,
      ipAddress: input.ipAddress,
    });

    return {
      user: sanitizeUser(user),
      tokens,
      // Returned only in non-production so dev/tests can verify email without SMTP
      ...(process.env.NODE_ENV !== "production" ? { devVerificationCode: verificationCode } : {}),
    };
  }

  async login(input: { email: string; password: string; userAgent: string; ipAddress: string }) {
    const user = await this.repo.findUserByEmail(input.email);
    if (!user || !user.passwordHash) {
      throw new UnauthorizedError("Invalid email or password");
    }
    if (!user.isActive) {
      throw new ForbiddenError("Account is disabled");
    }

    const valid = await bcrypt.compare(input.password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedError("Invalid email or password");
    }

    const updated = (await this.repo.updateUser(user.id, { lastLoginAt: new Date() })) ?? user;
    const tokens = await this.issueSessionPair(updated, {
      userAgent: input.userAgent,
      ipAddress: input.ipAddress,
    });

    return { user: sanitizeUser(updated), tokens };
  }

  /**
   * Stateful Refresh Token Rotation + Reuse Attack Detection:
   * - If a valid active refresh token is presented, rotate it (revoke old, issue new in same family).
   * - If an ALREADY-REVOKED refresh token is replayed, treat it as token theft and revoke the ENTIRE family!
   */
  async refresh(input: { refreshToken: string; userAgent: string; ipAddress: string }) {
    const hash = sha256(input.refreshToken);
    const session = await this.repo.findSessionByRefreshHash(hash);

    if (!session) {
      throw new UnauthorizedError("Invalid refresh token");
    }

    if (session.revokedAt) {
      // Reuse detected! Revoke the entire session family across PG & Redis
      const revokedIds = await this.repo.revokeSessionFamily(session.familyId);
      await Promise.all([
        this.cache.revokeSession(session.id),
        ...revokedIds.map((sid) => this.cache.revokeSession(sid)),
      ]);
      throw new UnauthorizedError("Refresh token reuse detected — all sessions in this family were revoked");
    }

    if (session.expiresAt.getTime() <= Date.now()) {
      await this.repo.revokeSession(session.id);
      await this.cache.revokeSession(session.id);
      throw new UnauthorizedError("Refresh token expired");
    }

    const user = await this.repo.findUserById(session.userId);
    if (!user || !user.isActive) {
      throw new UnauthorizedError("User account inactive");
    }

    const nextTokens = await this.issueSessionPair(user, {
      userAgent: input.userAgent,
      ipAddress: input.ipAddress,
      familyId: session.familyId,
    });

    await this.repo.revokeSession(session.id, nextTokens.sessionId);
    await this.cache.revokeSession(session.id);

    return { user: sanitizeUser(user), tokens: nextTokens };
  }

  async logout(auth: AccessTokenPayload) {
    await this.repo.revokeSession(auth.sid);
    const remainingSeconds = auth.exp ? Math.max(1, auth.exp - Math.floor(Date.now() / 1000)) : ACCESS_TTL_SECONDS;
    await Promise.all([
      this.cache.revokeSession(auth.sid),
      this.cache.revokeJti(auth.jti, remainingSeconds),
    ]);
  }

  async logoutAll(auth: AccessTokenPayload) {
    const revokedIds = await this.repo.revokeAllUserSessions(auth.sub);
    const remainingSeconds = auth.exp ? Math.max(1, auth.exp - Math.floor(Date.now() / 1000)) : ACCESS_TTL_SECONDS;
    await Promise.all([
      this.cache.revokeJti(auth.jti, remainingSeconds),
      this.cache.revokeSession(auth.sid),
      ...revokedIds.map((sid) => this.cache.revokeSession(sid)),
    ]);
    return { revokedCount: revokedIds.length };
  }

  async verifyEmail(code: string) {
    const token = await this.repo.findValidVerificationToken("email_verify", sha256(code));
    if (!token) {
      throw new ValidationError("Invalid or expired verification code");
    }
    await this.repo.markVerificationTokenUsed(token.id);
    const user = await this.repo.updateUser(token.userId, { isVerified: true });
    if (!user) throw new NotFoundError("User not found");
    return sanitizeUser(user);
  }

  async forgotPassword(email: string) {
    const user = await this.repo.findUserByEmail(email);
    if (!user) {
      // Prevent user enumeration
      return { message: "If an account exists, a reset link has been sent." };
    }
    const rawToken = crypto.randomBytes(32).toString("hex");
    await this.repo.createVerificationToken({
      userId: user.id,
      type: "password_reset",
      tokenHash: sha256(rawToken),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    return {
      message: "If an account exists, a reset link has been sent.",
      ...(process.env.NODE_ENV !== "production" ? { devResetToken: rawToken } : {}),
    };
  }

  async resetPassword(rawToken: string, newPassword: string) {
    const token = await this.repo.findValidVerificationToken("password_reset", sha256(rawToken));
    if (!token) {
      throw new ValidationError("Invalid or expired password reset token");
    }
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await this.repo.updateUser(token.userId, { passwordHash });
    await this.repo.markVerificationTokenUsed(token.id);

    // Revoke all active sessions on password reset
    const revokedIds = await this.repo.revokeAllUserSessions(token.userId);
    await Promise.all(revokedIds.map((sid) => this.cache.revokeSession(sid)));
    return { message: "Password reset successfully" };
  }

  /**
   * OAuth 2.0 Authorization Code + PKCE Flow (Google)
   * Stores cryptographic `state` & `code_verifier` in Redis to block CSRF & code interception.
   */
  async startGoogleOAuth(role: "customer" | "owner" | "rider" = "customer") {
    const state = crypto.randomBytes(24).toString("base64url");
    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

    await this.cache.storeOAuthState(state, { codeVerifier, role }, 600);

    const clientId = process.env.GOOGLE_CLIENT_ID ?? "bhookbox-dev-client-id";
    const redirectUri =
      process.env.GOOGLE_CALLBACK_URL ?? "http://localhost:8080/api/v2/auth/oauth/google/callback";

    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "openid email profile");
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");

    return { authorizationUrl: url.toString(), state };
  }

  async handleGoogleOAuthCallback(input: {
    code: string;
    state: string;
    userAgent: string;
    ipAddress: string;
  }) {
    const stored = await this.cache.consumeOAuthState(input.state);
    if (!stored) {
      throw new UnauthorizedError("Invalid or expired OAuth state (possible CSRF)");
    }

    const profile = await this.exchangeGoogleCode({
      code: input.code,
      codeVerifier: stored.codeVerifier,
    });

    if (!profile.emailVerified) {
      throw new ForbiddenError("Google account email is not verified");
    }

    let user: UserRecord | null = null;
    const existingOAuth = await this.repo.findOAuthAccount("google", profile.providerUserId);
    if (existingOAuth) {
      user = await this.repo.findUserById(existingOAuth.userId);
    } else {
      user = await this.repo.findUserByEmail(profile.email);
      if (!user) {
        user = await this.repo.createUser({
          fullName: profile.fullName,
          email: profile.email,
          passwordHash: null, // OAuth-only user (fixes v1's required password bug!)
          role: stored.role,
          avatarUrl: profile.avatarUrl ?? "",
          isVerified: true,
        });
      }
      await this.repo.createOAuthAccount({
        userId: user.id,
        provider: "google",
        providerUserId: profile.providerUserId,
        email: profile.email,
      });
    }

    if (!user || !user.isActive) {
      throw new ForbiddenError("Account is disabled");
    }

    const updated = (await this.repo.updateUser(user.id, { lastLoginAt: new Date() })) ?? user;
    const tokens = await this.issueSessionPair(updated, {
      userAgent: input.userAgent,
      ipAddress: input.ipAddress,
    });
    return { user: sanitizeUser(updated), tokens };
  }

  private async exchangeGoogleCode(params: { code: string; codeVerifier: string }): Promise<OAuthProfile> {
    if (this.oauthExchanger) {
      return this.oauthExchanger(params);
    }

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: params.code,
        client_id: process.env.GOOGLE_CLIENT_ID ?? "",
        client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "",
        redirect_uri:
          process.env.GOOGLE_CALLBACK_URL ?? "http://localhost:8080/api/v2/auth/oauth/google/callback",
        grant_type: "authorization_code",
        code_verifier: params.codeVerifier,
      }),
    });

    if (!tokenRes.ok) {
      throw new UnauthorizedError("Failed to exchange Google OAuth code");
    }

    const tokenJson = (await tokenRes.json()) as { id_token?: string };
    if (!tokenJson.id_token) {
      throw new UnauthorizedError("Google did not return an ID token");
    }

    // Verify ID token via Google's tokeninfo endpoint
    const infoRes = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tokenJson.id_token)}`
    );
    if (!infoRes.ok) {
      throw new UnauthorizedError("Invalid Google ID token");
    }

    const info = (await infoRes.json()) as {
      sub: string;
      email: string;
      name?: string;
      picture?: string;
      email_verified?: string | boolean;
    };

    return {
      provider: "google",
      providerUserId: info.sub,
      email: info.email,
      fullName: info.name ?? info.email.split("@")[0],
      avatarUrl: info.picture,
      emailVerified: info.email_verified === true || info.email_verified === "true",
    };
  }

  async verifyAccessToken(accessToken: string): Promise<{
    valid: boolean;
    payload?: AccessTokenPayload;
    reason?: string;
  }> {
    try {
      const decoded = jwt.verify(accessToken, this.keys.publicKeyPem, {
        algorithms: ["RS256"],
      }) as AccessTokenPayload;

      if (await this.cache.isTokenOrSessionRevoked(decoded.jti, decoded.sid)) {
        return { valid: false, reason: "SESSION_REVOKED" };
      }

      return { valid: true, payload: decoded };
    } catch {
      return { valid: false, reason: "INVALID_OR_EXPIRED" };
    }
  }

  async getUserById(userId: string) {
    const user = await this.repo.findUserById(userId);
    if (!user) throw new NotFoundError("User not found");
    return sanitizeUser(user);
  }

  async updateProfile(userId: string, patch: { fullName?: string; phone?: string; avatarUrl?: string }) {
    const updated = await this.repo.updateUser(userId, patch);
    if (!updated) throw new NotFoundError("User not found");
    return sanitizeUser(updated);
  }

  async listSessions(userId: string) {
    const sessions = await this.repo.listActiveSessions(userId);
    return sessions.map((s) => ({
      id: s.id,
      userAgent: s.userAgent,
      ipAddress: s.ipAddress,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
    }));
  }

  async revokeOwnSession(userId: string, sessionId: string) {
    const session = await this.repo.findSessionById(sessionId);
    if (!session || session.userId !== userId) {
      throw new NotFoundError("Session not found");
    }
    await this.repo.revokeSession(sessionId);
    await this.cache.revokeSession(sessionId);
  }

  async listAddresses(userId: string) {
    return this.repo.listAddresses(userId);
  }

  async addAddress(
    userId: string,
    input: { label: string; addressText: string; city: string; country: string; lat: number; lon: number; isDefault?: boolean }
  ) {
    return this.repo.createAddress({
      userId,
      label: input.label,
      addressText: input.addressText,
      city: input.city,
      country: input.country,
      lat: input.lat,
      lon: input.lon,
      isDefault: input.isDefault ?? false,
    });
  }

  async deleteAddress(userId: string, addressId: string) {
    const ok = await this.repo.deleteAddress(userId, addressId);
    if (!ok) throw new NotFoundError("Address not found");
  }

  async adminListUsers(params: { limit?: number; cursor?: string; role?: UserRole }) {
    const safeLimit = Math.min(Math.max(1, params.limit ?? 20), 100);
    const decoded = params.cursor ? decodeCursor(params.cursor) : undefined;
    const rows = await this.repo.listUsersCursor({
      limit: safeLimit + 1,
      cursor: decoded ? { createdAt: String(decoded.sortValue), id: decoded.id } : undefined,
      role: params.role,
    });

    return buildCursorPage(
      rows.map(sanitizeUser),
      safeLimit,
      (u) => ({ id: u.id, sortValue: u.createdAt.toISOString() })
    );
  }

  async adminUpdateRole(userId: string, role: UserRole) {
    const updated = await this.repo.updateUser(userId, { role });
    if (!updated) throw new NotFoundError("User not found");
    return sanitizeUser(updated);
  }
}
