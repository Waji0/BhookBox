import crypto from "crypto";
import type Redis from "ioredis";
import { ConflictError } from "@bhookbox/shared-utils";

export interface DeliveryLock {
  withLock<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T>;
}

const RELEASE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export class RedisDeliveryLock implements DeliveryLock {
  constructor(private readonly redis: Redis) {}

  async withLock<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const token = crypto.randomUUID();
    const ok = await this.redis.set(key, token, "PX", ttlMs, "NX");
    if (ok !== "OK") {
      throw new ConflictError("Delivery assignment is already being claimed by another rider");
    }
    try {
      return await fn();
    } finally {
      await this.redis.eval(RELEASE_LUA, 1, key, token);
    }
  }
}

export class MemoryDeliveryLock implements DeliveryLock {
  private held = new Set<string>();

  async withLock<T>(key: string, _ttlMs: number, fn: () => Promise<T>): Promise<T> {
    if (this.held.has(key)) {
      throw new ConflictError("Delivery assignment is already being claimed by another rider");
    }
    this.held.add(key);
    try {
      return await fn();
    } finally {
      this.held.delete(key);
    }
  }
}
