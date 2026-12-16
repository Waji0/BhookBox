import fs from "fs";
import path from "path";
import type { Pool } from "pg";
import type { UserRole } from "@bhookbox/shared-auth";
import type {
  AddressRecord,
  AuthRepository,
  OAuthAccountRecord,
  SessionRecord,
  UserRecord,
  VerificationTokenRecord,
} from "./types";

function mapUser(row: any): UserRecord {
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    passwordHash: row.password_hash,
    phone: row.phone,
    role: row.role as UserRole,
    avatarUrl: row.avatar_url ?? "",
    isVerified: row.is_verified,
    isActive: row.is_active,
    lastLoginAt: row.last_login_at ? new Date(row.last_login_at) : null,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

function mapSession(row: any): SessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    familyId: row.family_id,
    refreshTokenHash: row.refresh_token_hash,
    userAgent: row.user_agent ?? "",
    ipAddress: row.ip_address ?? "",
    expiresAt: new Date(row.expires_at),
    revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
    replacedBySessionId: row.replaced_by_session_id,
    createdAt: new Date(row.created_at),
  };
}

function mapAddress(row: any): AddressRecord {
  return {
    id: row.id,
    userId: row.user_id,
    label: row.label,
    addressText: row.address_text,
    city: row.city,
    country: row.country,
    lat: Number(row.lat),
    lon: Number(row.lon),
    isDefault: row.is_default,
    createdAt: new Date(row.created_at),
  };
}

export async function runAuthMigrations(pool: Pool): Promise<void> {
  const schemaPath = path.resolve(__dirname, "..", "..", "..", "..", "infra", "db-init", "postgres", "02-auth-schema.sql");
  if (fs.existsSync(schemaPath)) {
    const sql = fs.readFileSync(schemaPath, "utf8");
    await pool.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";');
    await pool.query(sql);
  }
}

export class PgAuthRepository implements AuthRepository {
  constructor(private readonly pool: Pool) {}

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const res = await this.pool.query(
      "SELECT * FROM auth_svc.users WHERE LOWER(email) = LOWER($1) LIMIT 1",
      [email]
    );
    return res.rows[0] ? mapUser(res.rows[0]) : null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    const res = await this.pool.query("SELECT * FROM auth_svc.users WHERE id = $1 LIMIT 1", [id]);
    return res.rows[0] ? mapUser(res.rows[0]) : null;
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
    const res = await this.pool.query(
      `INSERT INTO auth_svc.users (full_name, email, password_hash, phone, role, avatar_url, is_verified)
       VALUES ($1, LOWER($2), $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        input.fullName,
        input.email,
        input.passwordHash,
        input.phone ?? null,
        input.role,
        input.avatarUrl ?? "",
        input.isVerified ?? false,
      ]
    );
    return mapUser(res.rows[0]);
  }

  async updateUser(
    id: string,
    patch: Partial<Pick<UserRecord, "fullName" | "phone" | "avatarUrl" | "isVerified" | "passwordHash" | "role" | "isActive" | "lastLoginAt">>
  ): Promise<UserRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    const map: Record<string, string> = {
      fullName: "full_name",
      phone: "phone",
      avatarUrl: "avatar_url",
      isVerified: "is_verified",
      passwordHash: "password_hash",
      role: "role",
      isActive: "is_active",
      lastLoginAt: "last_login_at",
    };

    for (const [key, col] of Object.entries(map)) {
      if (patch[key as keyof typeof patch] !== undefined) {
        fields.push(`${col} = $${idx++}`);
        values.push(patch[key as keyof typeof patch]);
      }
    }
    if (fields.length === 0) return this.findUserById(id);

    fields.push(`updated_at = NOW()`);
    values.push(id);

    const res = await this.pool.query(
      `UPDATE auth_svc.users SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`,
      values
    );
    return res.rows[0] ? mapUser(res.rows[0]) : null;
  }

  async listUsersCursor(params: {
    limit: number;
    cursor?: { createdAt: string; id: string };
    role?: UserRole;
  }): Promise<UserRecord[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    if (params.role) {
      where.push(`role = $${idx++}`);
      values.push(params.role);
    }
    if (params.cursor) {
      where.push(`(created_at, id) < ($${idx++}::timestamptz, $${idx++}::uuid)`);
      values.push(params.cursor.createdAt, params.cursor.id);
    }

    values.push(params.limit);
    const sql = `
      SELECT * FROM auth_svc.users
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY created_at DESC, id DESC
      LIMIT $${idx}
    `;
    const res = await this.pool.query(sql, values);
    return res.rows.map(mapUser);
  }

  async createSession(input: {
    userId: string;
    familyId: string;
    refreshTokenHash: string;
    userAgent: string;
    ipAddress: string;
    expiresAt: Date;
  }): Promise<SessionRecord> {
    const res = await this.pool.query(
      `INSERT INTO auth_svc.sessions (user_id, family_id, refresh_token_hash, user_agent, ip_address, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [input.userId, input.familyId, input.refreshTokenHash, input.userAgent, input.ipAddress, input.expiresAt]
    );
    return mapSession(res.rows[0]);
  }

  async findSessionByRefreshHash(hash: string): Promise<SessionRecord | null> {
    const res = await this.pool.query(
      "SELECT * FROM auth_svc.sessions WHERE refresh_token_hash = $1 LIMIT 1",
      [hash]
    );
    return res.rows[0] ? mapSession(res.rows[0]) : null;
  }

  async findSessionById(id: string): Promise<SessionRecord | null> {
    const res = await this.pool.query("SELECT * FROM auth_svc.sessions WHERE id = $1 LIMIT 1", [id]);
    return res.rows[0] ? mapSession(res.rows[0]) : null;
  }

  async listActiveSessions(userId: string): Promise<SessionRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM auth_svc.sessions
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
       ORDER BY created_at DESC`,
      [userId]
    );
    return res.rows.map(mapSession);
  }

  async revokeSession(sessionId: string, replacedBySessionId?: string): Promise<void> {
    await this.pool.query(
      `UPDATE auth_svc.sessions
       SET revoked_at = NOW(), replaced_by_session_id = COALESCE($2, replaced_by_session_id)
       WHERE id = $1`,
      [sessionId, replacedBySessionId ?? null]
    );
  }

  async revokeSessionFamily(familyId: string): Promise<string[]> {
    const res = await this.pool.query(
      `UPDATE auth_svc.sessions
       SET revoked_at = NOW()
       WHERE family_id = $1 AND revoked_at IS NULL
       RETURNING id`,
      [familyId]
    );
    return res.rows.map((r) => r.id as string);
  }

  async revokeAllUserSessions(userId: string): Promise<string[]> {
    const res = await this.pool.query(
      `UPDATE auth_svc.sessions
       SET revoked_at = NOW()
       WHERE user_id = $1 AND revoked_at IS NULL
       RETURNING id`,
      [userId]
    );
    return res.rows.map((r) => r.id as string);
  }

  async findOAuthAccount(provider: "google" | "github", providerUserId: string): Promise<OAuthAccountRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM auth_svc.oauth_accounts WHERE provider = $1 AND provider_user_id = $2 LIMIT 1`,
      [provider, providerUserId]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      provider: r.provider,
      providerUserId: r.provider_user_id,
      email: r.email,
      createdAt: new Date(r.created_at),
    };
  }

  async createOAuthAccount(input: {
    userId: string;
    provider: "google" | "github";
    providerUserId: string;
    email: string;
  }): Promise<OAuthAccountRecord> {
    const res = await this.pool.query(
      `INSERT INTO auth_svc.oauth_accounts (user_id, provider, provider_user_id, email)
       VALUES ($1, $2, $3, LOWER($4))
       RETURNING *`,
      [input.userId, input.provider, input.providerUserId, input.email]
    );
    const r = res.rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      provider: r.provider,
      providerUserId: r.provider_user_id,
      email: r.email,
      createdAt: new Date(r.created_at),
    };
  }

  async createVerificationToken(input: {
    userId: string;
    type: "email_verify" | "password_reset";
    tokenHash: string;
    expiresAt: Date;
  }): Promise<VerificationTokenRecord> {
    const res = await this.pool.query(
      `INSERT INTO auth_svc.verification_tokens (user_id, type, token_hash, expires_at)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [input.userId, input.type, input.tokenHash, input.expiresAt]
    );
    const r = res.rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      type: r.type,
      tokenHash: r.token_hash,
      expiresAt: new Date(r.expires_at),
      usedAt: r.used_at ? new Date(r.used_at) : null,
      createdAt: new Date(r.created_at),
    };
  }

  async findValidVerificationToken(
    type: "email_verify" | "password_reset",
    tokenHash: string
  ): Promise<VerificationTokenRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM auth_svc.verification_tokens
       WHERE type = $1 AND token_hash = $2 AND used_at IS NULL AND expires_at > NOW()
       LIMIT 1`,
      [type, tokenHash]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      type: r.type,
      tokenHash: r.token_hash,
      expiresAt: new Date(r.expires_at),
      usedAt: null,
      createdAt: new Date(r.created_at),
    };
  }

  async markVerificationTokenUsed(id: string): Promise<void> {
    await this.pool.query("UPDATE auth_svc.verification_tokens SET used_at = NOW() WHERE id = $1", [id]);
  }

  async listAddresses(userId: string): Promise<AddressRecord[]> {
    const res = await this.pool.query(
      "SELECT * FROM auth_svc.user_addresses WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC",
      [userId]
    );
    return res.rows.map(mapAddress);
  }

  async createAddress(input: Omit<AddressRecord, "id" | "createdAt">): Promise<AddressRecord> {
    if (input.isDefault) {
      await this.pool.query("UPDATE auth_svc.user_addresses SET is_default = FALSE WHERE user_id = $1", [input.userId]);
    }
    const res = await this.pool.query(
      `INSERT INTO auth_svc.user_addresses (user_id, label, address_text, city, country, lat, lon, is_default)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [input.userId, input.label, input.addressText, input.city, input.country, input.lat, input.lon, input.isDefault]
    );
    return mapAddress(res.rows[0]);
  }

  async deleteAddress(userId: string, addressId: string): Promise<boolean> {
    const res = await this.pool.query(
      "DELETE FROM auth_svc.user_addresses WHERE id = $1 AND user_id = $2",
      [addressId, userId]
    );
    return (res.rowCount ?? 0) > 0;
  }
}
