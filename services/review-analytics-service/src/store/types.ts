export type ReviewTargetType = "restaurant" | "rider";

export interface ReviewRecord {
  id: string;
  userId: string;
  userName: string;
  orderId: string;
  targetType: ReviewTargetType;
  targetId: string;
  rating: 1 | 2 | 3 | 4 | 5;
  comment: string;
  ownerReply: string | null;
  repliedAt: Date | null;
  createdAt: Date;
}

export interface RatingSummary {
  targetId: string;
  averageRating: number;
  reviewCount: number;
  distribution: Record<1 | 2 | 3 | 4 | 5, number>;
}

export interface AdminOverviewProjection {
  totalOrders: number;
  confirmedOrders: number;
  cancelledOrders: number;
  completedDeliveries: number;
  gmvMinor: number;
  totalReviews: number;
  updatedAt: string;
}

export interface OwnerAnalyticsProjection {
  restaurantId: string;
  totalOrders: number;
  revenueMinor: number;
  averageRating: number;
  reviewCount: number;
}

export interface ReviewRepository {
  createReview(
    input: Omit<ReviewRecord, "id" | "ownerReply" | "repliedAt" | "createdAt">
  ): Promise<ReviewRecord>;
  findDuplicate(userId: string, orderId: string, targetType: ReviewTargetType): Promise<ReviewRecord | null>;
  findById(reviewId: string): Promise<ReviewRecord | null>;
  addOwnerReply(reviewId: string, reply: string): Promise<ReviewRecord | null>;
  listByTargetCursor(params: {
    targetId: string;
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): Promise<ReviewRecord[]>;
  getRatingSummary(targetId: string): Promise<RatingSummary>;
}
