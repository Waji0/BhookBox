import crypto from "crypto";
import type { UserRole } from "@bhookbox/shared-auth";
import type {
  AddressRecord,
  AuthRepository,
  OAuthAccountRecord,
  SessionCache,
  SessionRecord,
  UserRecord,
  VerificationTokenRecord,
} from "./types";

export class MemoryAuthRepository implements AuthRepository {
  private users = new Map<string, UserRecord>();
  private sessions = new Map<string, SessionRecord>();
  private oauthAccounts = new Map<string, OAuthAccountRecord>();
  private tokens = new Map<string, VerificationTokenRecord>();
  private addresses = new Map<string, AddressRecord>();

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const lower = email.toLowerCase();
    for (const u of this.users.values()) {
      if (u.email.toLowerCase() === lower) return { ...u };
    }
    return null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    const u = this.users.get(id);
    return u ? { ...u } : null;
  }

  async createUser(input: {
    fullName: string;
    email: string;
    passwordHash: string | null;
    phone?: string | null;
    role: UserRole;
    avatarUrl?: string;
    isVerified?: boolean;
  }): Promise<UserRecord> {
    const now = new Date();
    const record: UserRecord = {
      id: crypto.randomUUID(),
      fullName: input.fullName,
      email: input.email.toLowerCase(),
      passwordHash: input.passwordHash,
      phone: input.phone ?? null,
      role: input.role,
      avatarUrl: input.avatarUrl ?? "",
      isVerified: input.isVerified ?? false,
      isActive: true,
      lastLoginAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(record.id, record);
    return { ...record };
  }

  async updateUser(
    id: string,
    patch: Partial<Pick<UserRecord, "fullName" | "phone" | "avatarUrl" | "isVerified" | "passwordHash" | "role" | "isActive" | "lastLoginAt">>
  ): Promise<UserRecord | null> {
    const existing = this.users.get(id);
    if (!existing) return null;
    const updated: UserRecord = { ...existing, ...patch, updatedAt: new Date() };
    this.users.set(id, updated);
    return { ...updated };
  }

  async listUsersCursor(params: {
    limit: number;
    cursor?: { createdAt: string; id: string };
    role?: UserRole;
  }): Promise<UserRecord[]> {
    let rows = Array.from(this.users.values());
    if (params.role) {
      rows = rows.filter((u) => u.role === params.role);
    }
    rows.sort((a, b) => {
      const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
      if (timeDiff !== 0) return timeDiff;
      return b.id.localeCompare(a.id);
    });
    if (params.cursor) {
      const cursorTime = new Date(params.cursor.createdAt).getTime();
      rows = rows.filter(
        (u) =>
          u.createdAt.getTime() < cursorTime ||
          (u.createdAt.getTime() === cursorTime && u.id.localeCompare(params.cursor!.id) < 0)
      );
    }
    return rows.slice(0, params.limit).map((u) => ({ ...u }));
  }

  async createSession(input: {
    userId: string;
    familyId: string;
    refreshTokenHash: string;
    userAgent: string;
    ipAddress: string;
    expiresAt: Date;
  }): Promise<SessionRecord> {
    const record: SessionRecord = {
      id: crypto.randomUUID(),
      userId: input.userId,
      familyId: input.familyId,
      refreshTokenHash: input.refreshTokenHash,
      userAgent: input.userAgent,
      ipAddress: input.ipAddress,
      expiresAt: input.expiresAt,
      revokedAt: null,
      replacedBySessionId: null,
      createdAt: new Date(),
    };
    this.sessions.set(record.id, record);
    return { ...record };
  }

  async findSessionByRefreshHash(hash: string): Promise<SessionRecord | null> {
    for (const s of this.sessions.values()) {
      if (s.refreshTokenHash === hash) return { ...s };
    }
    return null;
  }

  async findSessionById(id: string): Promise<SessionRecord | null> {
    const s = this.sessions.get(id);
    return s ? { ...s } : null;
  }

  async listActiveSessions(userId: string): Promise<SessionRecord[]> {
    const now = Date.now();
    return Array.from(this.sessions.values())
      .filter((s) => s.userId === userId && !s.revokedAt && s.expiresAt.getTime() > now)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((s) => ({ ...s }));
  }

  async revokeSession(sessionId: string, replacedBySessionId?: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) {
      s.revokedAt = new Date();
      if (replacedBySessionId) s.replacedBySessionId = replacedBySessionId;
    }
  }

  async revokeSessionFamily(familyId: string): Promise<string[]> {
    const revokedIds: string[] = [];
    const now = new Date();
    for (const s of this.sessions.values()) {
      if (s.familyId === familyId && !s.revokedAt) {
        s.revokedAt = now;
        revokedIds.push(s.id);
      }
    }
    return revokedIds;
  }

  async revokeAllUserSessions(userId: string): Promise<string[]> {
    const revokedIds: string[] = [];
    const now = new Date();
    for (const s of this.sessions.values()) {
      if (s.userId === userId && !s.revokedAt) {
        s.revokedAt = now;
        revokedIds.push(s.id);
      }
    }
    return revokedIds;
  }

  async findOAuthAccount(provider: "google" | "github", providerUserId: string): Promise<OAuthAccountRecord | null> {
    for (const acc of this.oauthAccounts.values()) {
      if (acc.provider === provider && acc.providerUserId === providerUserId) return { ...acc };
    }
    return null;
  }

  async createOAuthAccount(input: {
    userId: string;
    provider: "google" | "github";
    providerUserId: string;
    email: string;
  }): Promise<OAuthAccountRecord> {
    const rec: OAuthAccountRecord = { id: crypto.randomUUID(), ...input, createdAt: new Date() };
    this.oauthAccounts.set(rec.id, rec);
    return { ...rec };
  }

  async createVerificationToken(input: {
    userId: string;
    type: "email_verify" | "password_reset";
    tokenHash: string;
    expiresAt: Date;
  }): Promise<VerificationTokenRecord> {
    const rec: VerificationTokenRecord = {
      id: crypto.randomUUID(),
      ...input,
      usedAt: null,
      createdAt: new Date(),
    };
    this.tokens.set(rec.id, rec);
    return { ...rec };
  }

  async findValidVerificationToken(
    type: "email_verify" | "password_reset",
    tokenHash: string
  ): Promise<VerificationTokenRecord | null> {
    const now = Date.now();
    for (const t of this.tokens.values()) {
      if (t.type === type && t.tokenHash === tokenHash && !t.usedAt && t.expiresAt.getTime() > now) {
        return { ...t };
      }
    }
    return null;
  }

  async markVerificationTokenUsed(id: string): Promise<void> {
    const t = this.tokens.get(id);
    if (t) t.usedAt = new Date();
  }

  async listAddresses(userId: string): Promise<AddressRecord[]> {
    return Array.from(this.addresses.values())
      .filter((a) => a.userId === userId)
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  }

  async createAddress(input: Omit<AddressRecord, "id" | "createdAt">): Promise<AddressRecord> {
    if (input.isDefault) {
      for (const a of this.addresses.values()) {
        if (a.userId === input.userId) a.isDefault = false;
      }
    }
    const rec: AddressRecord = { id: crypto.randomUUID(), ...input, createdAt: new Date() };
    this.addresses.set(rec.id, rec);
    return { ...rec };
  }

  async deleteAddress(userId: string, addressId: string): Promise<boolean> {
    const a = this.addresses.get(addressId);
    if (!a || a.userId !== userId) return false;
    return this.addresses.delete(addressId);
  }
}

export class MemorySessionCache implements SessionCache {
  private revokedSessions = new Set<string>();
  private revokedJtis = new Set<string>();
  private oauthStates = new Map<string, { codeVerifier: string; role: UserRole; expiresAt: number }>();

  async markSessionActive(sessionId: string): Promise<void> {
    this.revokedSessions.delete(sessionId);
  }

  async revokeSession(sessionId: string): Promise<void> {
    this.revokedSessions.add(sessionId);
  }

  async revokeJti(jti: string): Promise<void> {
    this.revokedJtis.add(jti);
  }

  async isTokenOrSessionRevoked(jti: string, sessionId: string): Promise<boolean> {
    return this.revokedJtis.has(jti) || this.revokedSessions.has(sessionId);
  }

  async storeOAuthState(state: string, payload: { codeVerifier: string; role: UserRole }, ttlSeconds: number): Promise<void> {
    this.oauthStates.set(state, { ...payload, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async consumeOAuthState(state: string): Promise<{ codeVerifier: string; role: UserRole } | null> {
    const entry = this.oauthStates.get(state);
    this.oauthStates.delete(state);
    if (!entry || entry.expiresAt < Date.now()) return null;
    return { codeVerifier: entry.codeVerifier, role: entry.role };
  }
}
