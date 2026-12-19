import mongoose, { Schema } from "mongoose";
import type { RatingSummary, ReviewRecord, ReviewRepository, ReviewTargetType } from "./types";

const reviewSchema = new Schema(
  {
    userId: { type: String, required: true },
    userName: { type: String, required: true },
    orderId: { type: String, required: true },
    targetType: { type: String, enum: ["restaurant", "rider"], required: true },
    targetId: { type: String, required: true, index: true },
    rating: { type: Number, min: 1, max: 5, required: true },
    comment: { type: String, default: "", maxlength: 500 },
    ownerReply: { type: String, default: null },
    repliedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "reviews" }
);

reviewSchema.index({ userId: 1, orderId: 1, targetType: 1 }, { unique: true });
reviewSchema.index({ targetId: 1, createdAt: -1, _id: -1 });

export const ReviewModel = mongoose.models.Review || mongoose.model("Review", reviewSchema);

function mapReview(doc: any): ReviewRecord {
  return {
    id: String(doc._id),
    userId: doc.userId,
    userName: doc.userName,
    orderId: doc.orderId,
    targetType: doc.targetType,
    targetId: doc.targetId,
    rating: doc.rating,
    comment: doc.comment ?? "",
    ownerReply: doc.ownerReply ?? null,
    repliedAt: doc.repliedAt ? new Date(doc.repliedAt) : null,
    createdAt: new Date(doc.createdAt),
  };
}

export class MongoReviewRepository implements ReviewRepository {
  async createReview(
    input: Omit<ReviewRecord, "id" | "ownerReply" | "repliedAt" | "createdAt">
  ): Promise<ReviewRecord> {
    const doc = await ReviewModel.create(input);
    return mapReview(doc.toObject());
  }

  async findDuplicate(
    userId: string,
    orderId: string,
    targetType: ReviewTargetType
  ): Promise<ReviewRecord | null> {
    const doc = await ReviewModel.findOne({ userId, orderId, targetType }).lean();
    return doc ? mapReview(doc) : null;
  }

  async findById(reviewId: string): Promise<ReviewRecord | null> {
    const doc = await ReviewModel.findById(reviewId).lean();
    return doc ? mapReview(doc) : null;
  }

  async addOwnerReply(reviewId: string, reply: string): Promise<ReviewRecord | null> {
    const doc = await ReviewModel.findByIdAndUpdate(
      reviewId,
      { $set: { ownerReply: reply, repliedAt: new Date() } },
      { new: true }
    ).lean();
    return doc ? mapReview(doc) : null;
  }

  async listByTargetCursor(params: {
    targetId: string;
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): Promise<ReviewRecord[]> {
    const filter: Record<string, any> = { targetId: params.targetId };
    if (params.cursor) {
      const cd = new Date(params.cursor.createdAt);
      filter.$or = [
        { createdAt: { $lt: cd } },
        { createdAt: cd, _id: { $lt: params.cursor.id } },
      ];
    }
    const docs = await ReviewModel.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(params.limit)
      .lean();
    return docs.map(mapReview);
  }

  async getRatingSummary(targetId: string): Promise<RatingSummary> {
    const agg = await ReviewModel.aggregate([
      { $match: { targetId } },
      { $group: { _id: "$rating", count: { $sum: 1 } } },
    ]);
    const dist: Record<1 | 2 | 3 | 4 | 5, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let total = 0;
    let sum = 0;
    for (const row of agg) {
      const r = Number(row._id) as 1 | 2 | 3 | 4 | 5;
      if (dist[r] !== undefined) {
        dist[r] = Number(row.count);
        total += Number(row.count);
        sum += r * Number(row.count);
      }
    }
    return {
      targetId,
      reviewCount: total,
      averageRating: total > 0 ? Number((sum / total).toFixed(2)) : 0,
      distribution: dist,
    };
  }
}
