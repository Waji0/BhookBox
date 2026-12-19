import crypto from "crypto";
import type { RatingSummary, ReviewRecord, ReviewRepository, ReviewTargetType } from "./types";

export class MemoryReviewRepository implements ReviewRepository {
  private reviews = new Map<string, ReviewRecord>();
  private seq = 0;

  async createReview(
    input: Omit<ReviewRecord, "id" | "ownerReply" | "repliedAt" | "createdAt">
  ): Promise<ReviewRecord> {
    const rec: ReviewRecord = {
      ...input,
      id: crypto.randomUUID(),
      ownerReply: null,
      repliedAt: null,
      createdAt: new Date(Date.now() + ++this.seq),
    };
    this.reviews.set(rec.id, rec);
    return { ...rec };
  }

  async findDuplicate(
    userId: string,
    orderId: string,
    targetType: ReviewTargetType
  ): Promise<ReviewRecord | null> {
    for (const r of this.reviews.values()) {
      if (r.userId === userId && r.orderId === orderId && r.targetType === targetType) {
        return { ...r };
      }
    }
    return null;
  }

  async findById(reviewId: string): Promise<ReviewRecord | null> {
    const r = this.reviews.get(reviewId);
    return r ? { ...r } : null;
  }

  async addOwnerReply(reviewId: string, reply: string): Promise<ReviewRecord | null> {
    const r = this.reviews.get(reviewId);
    if (!r) return null;
    r.ownerReply = reply;
    r.repliedAt = new Date();
    return { ...r };
  }

  async listByTargetCursor(params: {
    targetId: string;
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): Promise<ReviewRecord[]> {
    let rows = Array.from(this.reviews.values()).filter((r) => r.targetId === params.targetId);
    rows.sort((a, b) => {
      const t = b.createdAt.getTime() - a.createdAt.getTime();
      return t !== 0 ? t : b.id.localeCompare(a.id);
    });
    if (params.cursor) {
      const ct = new Date(params.cursor.createdAt).getTime();
      rows = rows.filter(
        (r) =>
          r.createdAt.getTime() < ct ||
          (r.createdAt.getTime() === ct && r.id.localeCompare(params.cursor!.id) < 0)
      );
    }
    return rows.slice(0, params.limit).map((r) => ({ ...r }));
  }

  async getRatingSummary(targetId: string): Promise<RatingSummary> {
    const rows = Array.from(this.reviews.values()).filter((r) => r.targetId === targetId);
    const dist: Record<1 | 2 | 3 | 4 | 5, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let sum = 0;
    for (const r of rows) {
      dist[r.rating] += 1;
      sum += r.rating;
    }
    return {
      targetId,
      reviewCount: rows.length,
      averageRating: rows.length > 0 ? Number((sum / rows.length).toFixed(2)) : 0,
      distribution: dist,
    };
  }
}
