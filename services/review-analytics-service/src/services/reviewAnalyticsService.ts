import {
  buildCursorPage,
  ConflictError,
  decodeCursor,
  NotFoundError,
} from "@bhookbox/shared-utils";
import { ROUTING_KEYS } from "@bhookbox/shared-events";
import type {
  AdminOverviewProjection,
  OwnerAnalyticsProjection,
  ReviewRepository,
  ReviewTargetType,
} from "../store/types";

export class ReviewAnalyticsService {
  // CQRS Pre-Aggregated Read Models (updated asynchronously from RabbitMQ events)
  private overview: AdminOverviewProjection = {
    totalOrders: 0,
    confirmedOrders: 0,
    cancelledOrders: 0,
    completedDeliveries: 0,
    gmvMinor: 0,
    totalReviews: 0,
    updatedAt: new Date().toISOString(),
  };

  private perRestaurant = new Map<string, { totalOrders: number; revenueMinor: number }>();

  constructor(private readonly repo: ReviewRepository) {}

  async submitReview(input: {
    userId: string;
    userName: string;
    orderId: string;
    targetType: ReviewTargetType;
    targetId: string;
    rating: 1 | 2 | 3 | 4 | 5;
    comment: string;
  }) {
    const dup = await this.repo.findDuplicate(input.userId, input.orderId, input.targetType);
    if (dup) {
      throw new ConflictError("You have already reviewed this target for this order");
    }

    const review = await this.repo.createReview(input);
    this.overview.totalReviews += 1;
    this.overview.updatedAt = new Date().toISOString();

    const summary = await this.repo.getRatingSummary(input.targetId);
    return { review, summary };
  }

  async replyToReview(reviewId: string, reply: string) {
    const updated = await this.repo.addOwnerReply(reviewId, reply.trim());
    if (!updated) throw new NotFoundError("Review not found");
    return updated;
  }

  async listTargetReviews(targetId: string, params: { limit?: number; cursor?: string }) {
    const safeLimit = Math.min(Math.max(1, params.limit ?? 20), 100);
    const decoded = params.cursor ? decodeCursor(params.cursor) : undefined;
    const [rows, summary] = await Promise.all([
      this.repo.listByTargetCursor({
        targetId,
        limit: safeLimit + 1,
        cursor: decoded ? { createdAt: String(decoded.sortValue), id: decoded.id } : undefined,
      }),
      this.repo.getRatingSummary(targetId),
    ]);

    const page = buildCursorPage(rows, safeLimit, (r) => ({
      id: r.id,
      sortValue: r.createdAt.toISOString(),
    }));
    return { summary, ...page };
  }

  /**
   * CQRS Analytics Projection Consumer:
   * Processes domain events from `bhookbox.events` to keep KPI dashboards instant O(1).
   */
  handleDomainEvent(routingKey: string, envelope: { data?: any }) {
    const data = envelope.data ?? {};
    if (routingKey === ROUTING_KEYS.ORDER_PLACED) {
      this.overview.totalOrders += 1;
      const restIds: string[] = Array.isArray(data.restaurantIds) ? data.restaurantIds : [];
      const share = restIds.length > 0 ? Math.floor(Number(data.grandTotalMinor ?? 0) / restIds.length) : 0;
      for (const rid of restIds) {
        const curr = this.perRestaurant.get(rid) ?? { totalOrders: 0, revenueMinor: 0 };
        curr.totalOrders += 1;
        curr.revenueMinor += share;
        this.perRestaurant.set(rid, curr);
      }
    } else if (routingKey === ROUTING_KEYS.ORDER_CONFIRMED) {
      this.overview.confirmedOrders += 1;
    } else if (routingKey === ROUTING_KEYS.ORDER_CANCELLED) {
      this.overview.cancelledOrders += 1;
    } else if (routingKey === ROUTING_KEYS.PAYMENT_SUCCEEDED) {
      this.overview.gmvMinor += Number(data.amountMinor ?? 0);
    } else if (routingKey === ROUTING_KEYS.DELIVERY_COMPLETED) {
      this.overview.completedDeliveries += 1;
    }
    this.overview.updatedAt = new Date().toISOString();
  }

  getAdminOverview(): AdminOverviewProjection {
    return { ...this.overview };
  }

  async getOwnerAnalytics(restaurantId: string): Promise<OwnerAnalyticsProjection> {
    const stats = this.perRestaurant.get(restaurantId) ?? { totalOrders: 0, revenueMinor: 0 };
    const summary = await this.repo.getRatingSummary(restaurantId);
    return {
      restaurantId,
      totalOrders: stats.totalOrders,
      revenueMinor: stats.revenueMinor,
      averageRating: summary.averageRating,
      reviewCount: summary.reviewCount,
    };
  }
}
