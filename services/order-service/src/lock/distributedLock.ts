import crypto from "crypto";
import type Redis from "ioredis";
import { ConflictError } from "@bhookbox/shared-utils";

export interface DistributedLock {
  withLock<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T>;
}

const RELEASE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

/**
 * Production Redis Distributed Lock (SET NX PX + atomic Lua token check on release).
 * Prevents concurrent race conditions (e.g. two checkouts claiming the last coupon slot).
 */
export class RedisDistributedLock implements DistributedLock {
  constructor(private readonly redis: Redis) {}

  async withLock<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const token = crypto.randomUUID();
    const acquired = await this.redis.set(key, token, "PX", ttlMs, "NX");
    if (acquired !== "OK") {
      throw new ConflictError("Resource is currently locked by another request; please retry");
    }
    try {
      return await fn();
    } finally {
      await this.redis.eval(RELEASE_LUA, 1, key, token);
    }
  }
}

/**
 * Deterministic in-memory mutex lock for unit/integration concurrency tests.
 */
export class MemoryDistributedLock implements DistributedLock {
  private held = new Set<string>();

  async withLock<T>(key: string, _ttlMs: number, fn: () => Promise<T>): Promise<T> {
    if (this.held.has(key)) {
      throw new ConflictError("Resource is currently locked by another request; please retry");
    }
    this.held.add(key);
    try {
      return await fn();
    } finally {
      this.held.delete(key);
    }
  }
}
