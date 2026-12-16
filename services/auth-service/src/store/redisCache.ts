import type Redis from "ioredis";
import type { UserRole } from "@bhookbox/shared-auth";
import type { SessionCache } from "./types";

const SESSION_PREFIX = "bb:session:active:";
const REVOKED_SESSION_PREFIX = "bb:session:revoked:";
const REVOKED_JTI_PREFIX = "bb:jti:revoked:";
const OAUTH_STATE_PREFIX = "bb:oauth:state:";

export class RedisSessionCache implements SessionCache {
  constructor(private readonly redis: Redis) {}

  async markSessionActive(sessionId: string, userId: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${SESSION_PREFIX}${sessionId}`, userId, "EX", ttlSeconds);
  }

  async revokeSession(sessionId: string, ttlSeconds = 7 * 24 * 3600): Promise<void> {
    const pipeline = this.redis.pipeline();
    pipeline.del(`${SESSION_PREFIX}${sessionId}`);
    pipeline.set(`${REVOKED_SESSION_PREFIX}${sessionId}`, "1", "EX", ttlSeconds);
    await pipeline.exec();
  }

  async revokeJti(jti: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${REVOKED_JTI_PREFIX}${jti}`, "1", "EX", Math.max(1, ttlSeconds));
  }

  async isTokenOrSessionRevoked(jti: string, sessionId: string): Promise<boolean> {
    const [jtiRevoked, sidRevoked] = await this.redis.mget(
      `${REVOKED_JTI_PREFIX}${jti}`,
      `${REVOKED_SESSION_PREFIX}${sessionId}`
    );
    return Boolean(jtiRevoked || sidRevoked);
  }

  async storeOAuthState(
    state: string,
    payload: { codeVerifier: string; role: UserRole },
    ttlSeconds: number
  ): Promise<void> {
    await this.redis.set(`${OAUTH_STATE_PREFIX}${state}`, JSON.stringify(payload), "EX", ttlSeconds);
  }

  async consumeOAuthState(state: string): Promise<{ codeVerifier: string; role: UserRole } | null> {
    const key = `${OAUTH_STATE_PREFIX}${state}`;
    const raw = await this.redis.get(key);
    if (!raw) return null;
    await this.redis.del(key);
    return JSON.parse(raw) as { codeVerifier: string; role: UserRole };
  }
}
