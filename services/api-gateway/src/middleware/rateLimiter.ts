import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import type Redis from "ioredis";
import { TooManyRequestsError } from "@bhookbox/shared-utils";

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAtSeconds: number;
}

export interface RateLimitStore {
  consume(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
}

/**
 * Production Redis Sliding-Window Log Rate Limiter using Sorted Sets (ZSET).
 * More accurate than fixed-window counters (no burst doubling at minute boundaries).
 */
export class RedisSlidingWindowStore implements RateLimitStore {
  constructor(private readonly redis: Redis) {}

  async consume(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const now = Date.now();
    const windowStart = now - windowMs;
    const member = `${now}-${crypto.randomBytes(4).toString("hex")}`;

    const pipeline = this.redis.pipeline();
    pipeline.zremrangebyscore(key, 0, windowStart);
    pipeline.zadd(key, now, member);
    pipeline.zcard(key);
    pipeline.pexpire(key, windowMs);
    const results = await pipeline.exec();

    const count = Number(results?.[2]?.[1] ?? 0);
    const allowed = count <= limit;
    const remaining = Math.max(0, limit - count);
    const resetAtSeconds = Math.ceil((now + windowMs) / 1000);

    return { allowed, remaining, resetAtSeconds };
  }
}

/**
 * In-memory Sliding-Window Rate Limiter for deterministic unit/integration tests.
 */
export class MemorySlidingWindowStore implements RateLimitStore {
  private buckets = new Map<string, number[]>();

  async consume(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const now = Date.now();
    const windowStart = now - windowMs;
    const entries = (this.buckets.get(key) ?? []).filter((ts) => ts > windowStart);
    entries.push(now);
    this.buckets.set(key, entries);

    const allowed = entries.length <= limit;
    const remaining = Math.max(0, limit - entries.length);
    const resetAtSeconds = Math.ceil((now + windowMs) / 1000);
    return { allowed, remaining, resetAtSeconds };
  }
}

export function createRateLimiter(options: {
  store: RateLimitStore;
  prefix: string;
  limit: number;
  windowMs: number;
  keyGenerator?: (req: Request) => string;
}) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const identity = options.keyGenerator
        ? options.keyGenerator(req)
        : (req.headers["x-user-id"] as string) || req.ip || "anonymous";
      const key = `bb:rl:${options.prefix}:${identity}`;
      const result = await options.store.consume(key, options.limit, options.windowMs);

      res.setHeader("X-RateLimit-Limit", String(options.limit));
      res.setHeader("X-RateLimit-Remaining", String(result.remaining));
      res.setHeader("X-RateLimit-Reset", String(result.resetAtSeconds));

      if (!result.allowed) {
        return next(new TooManyRequestsError("Rate limit exceeded. Please slow down."));
      }
      return next();
    } catch (err) {
      // Fail-open if rate-limit store has a transient blip so API stays available
      return next();
    }
  };
}
