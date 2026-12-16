import type { UserRole } from "@bhookbox/shared-auth";

export interface UserRecord {
  id: string;
  fullName: string;
  email: string;
  passwordHash: string | null;
  phone: string | null;
  role: UserRole;
  avatarUrl: string;
  isVerified: boolean;
  isActive: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SessionRecord {
  id: string;
  userId: string;
  familyId: string;
  refreshTokenHash: string;
  userAgent: string;
  ipAddress: string;
  expiresAt: Date;
  revokedAt: Date | null;
  replacedBySessionId: string | null;
  createdAt: Date;
}

export interface AddressRecord {
  id: string;
  userId: string;
  label: string;
  addressText: string;
  city: string;
  country: string;
  lat: number;
  lon: number;
  isDefault: boolean;
  createdAt: Date;
}

export interface VerificationTokenRecord {
  id: string;
  userId: string;
  type: "email_verify" | "password_reset";
  tokenHash: string;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}

export interface OAuthAccountRecord {
  id: string;
  userId: string;
  provider: "google" | "github";
  providerUserId: string;
  email: string;
  createdAt: Date;
}

export interface AuthRepository {
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserById(id: string): Promise<UserRecord | null>;
  createUser(input: {
    fullName: string;
    email: string;
    passwordHash: string | null;
    phone?: string | null;
    role: UserRole;
    avatarUrl?: string;
    isVerified?: boolean;
  }): Promise<UserRecord>;
  updateUser(
    id: string,
    patch: Partial<Pick<UserRecord, "fullName" | "phone" | "avatarUrl" | "isVerified" | "passwordHash" | "role" | "isActive" | "lastLoginAt">>
  ): Promise<UserRecord | null>;
  listUsersCursor(params: {
    limit: number;
    cursor?: { createdAt: string; id: string };
    role?: UserRole;
  }): Promise<UserRecord[]>;

  createSession(input: {
    userId: string;
    familyId: string;
    refreshTokenHash: string;
    userAgent: string;
    ipAddress: string;
    expiresAt: Date;
  }): Promise<SessionRecord>;
  findSessionByRefreshHash(hash: string): Promise<SessionRecord | null>;
  findSessionById(id: string): Promise<SessionRecord | null>;
  listActiveSessions(userId: string): Promise<SessionRecord[]>;
  revokeSession(sessionId: string, replacedBySessionId?: string): Promise<void>;
  revokeSessionFamily(familyId: string): Promise<string[]>;
  revokeAllUserSessions(userId: string): Promise<string[]>;

  findOAuthAccount(provider: "google" | "github", providerUserId: string): Promise<OAuthAccountRecord | null>;
  createOAuthAccount(input: {
    userId: string;
    provider: "google" | "github";
    providerUserId: string;
    email: string;
  }): Promise<OAuthAccountRecord>;

  createVerificationToken(input: {
    userId: string;
    type: "email_verify" | "password_reset";
    tokenHash: string;
    expiresAt: Date;
  }): Promise<VerificationTokenRecord>;
  findValidVerificationToken(
    type: "email_verify" | "password_reset",
    tokenHash: string
  ): Promise<VerificationTokenRecord | null>;
  markVerificationTokenUsed(id: string): Promise<void>;

  listAddresses(userId: string): Promise<AddressRecord[]>;
  createAddress(input: Omit<AddressRecord, "id" | "createdAt">): Promise<AddressRecord>;
  deleteAddress(userId: string, addressId: string): Promise<boolean>;
}

export interface SessionCache {
  markSessionActive(sessionId: string, userId: string, ttlSeconds: number): Promise<void>;
  revokeSession(sessionId: string, ttlSeconds?: number): Promise<void>;
  revokeJti(jti: string, ttlSeconds: number): Promise<void>;
  isTokenOrSessionRevoked(jti: string, sessionId: string): Promise<boolean>;
  storeOAuthState(state: string, payload: { codeVerifier: string; role: UserRole }, ttlSeconds: number): Promise<void>;
  consumeOAuthState(state: string): Promise<{ codeVerifier: string; role: UserRole } | null>;
}
