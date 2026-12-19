import { buildSchema, graphql } from "graphql";
import type express from "express";
import type { CircuitBreaker } from "../utils/circuitBreaker";

const schema = buildSchema(`
  type MenuItem {
    id: ID!
    name: String!
    description: String!
    category: String!
    priceMinor: Int!
    currency: String!
    dietaryTags: [String!]!
    available: Boolean!
  }

  type Restaurant {
    id: ID!
    name: String!
    description: String!
    city: String!
    cuisines: [String!]!
    prepTimeMinutes: Int!
    isOpen: Boolean!
  }

  type Review {
    id: ID!
    userName: String!
    rating: Int!
    comment: String!
    ownerReply: String
    createdAt: String!
  }

  type RatingSummary {
    averageRating: Float!
    reviewCount: Int!
  }

  type RestaurantPage {
    restaurant: Restaurant!
    menus: [MenuItem!]!
    ratingSummary: RatingSummary!
    reviews: [Review!]!
  }

  type CircuitStatus {
    name: String!
    state: String!
    failureCount: Int!
  }

  type AdminOverview {
    totalOrders: Int!
    confirmedOrders: Int!
    cancelledOrders: Int!
    completedDeliveries: Int!
    gmvMinor: Int!
    totalReviews: Int!
  }

  type AdminDashboard {
    overview: AdminOverview!
    circuits: [CircuitStatus!]!
  }

  type Query {
    restaurantPage(id: ID!): RestaurantPage!
    homeFeed(city: String, limit: Int): [Restaurant!]!
    adminDashboard: AdminDashboard!
  }
`);

export interface GraphqlBffDeps {
  services: {
    catalog?: string;
    review?: string;
  };
  getCircuitSnapshots: () => Array<{ name: string; state: string; failureCount: number }>;
}

/**
 * GraphQL BFF (Backend-for-Frontend) mounted at `POST /graphql`:
 * Aggregates Catalog + Reviews + CQRS Analytics in parallel in a single round-trip!
 */
export function createGraphqlBffHandler(deps: GraphqlBffDeps) {
  return async (req: express.Request, res: express.Response) => {
    const { query, variables, operationName } = req.body ?? {};
    if (typeof query !== "string" || !query.trim()) {
      return res.status(400).json({ errors: [{ message: "GraphQL query string is required" }] });
    }

    const forwardHeaders: Record<string, string> = {};
    if (req.headers["x-user-id"]) forwardHeaders["x-user-id"] = String(req.headers["x-user-id"]);
    if (req.headers["x-user-role"]) forwardHeaders["x-user-role"] = String(req.headers["x-user-role"]);
    if (req.requestId) forwardHeaders["x-request-id"] = req.requestId;

    const rootValue = {
      restaurantPage: async ({ id }: { id: string }) => {
        if (!deps.services.catalog) throw new Error("Catalog service not configured");
        const [catRes, revRes] = await Promise.all([
          fetch(`${deps.services.catalog}/api/v2/catalog/restaurants/${encodeURIComponent(id)}`, {
            headers: forwardHeaders,
          }),
          deps.services.review
            ? fetch(`${deps.services.review}/api/v2/reviews/target/${encodeURIComponent(id)}?limit=10`, {
                headers: forwardHeaders,
              })
            : Promise.resolve(null),
        ]);

        if (!catRes.ok) throw new Error("Restaurant not found");
        const catData = (await catRes.json()) as any;
        const revData = revRes && revRes.ok ? ((await revRes.json()) as any) : null;

        return {
          restaurant: catData.restaurant,
          menus: catData.menus ?? [],
          ratingSummary: revData?.summary ?? { averageRating: 0, reviewCount: 0 },
          reviews: revData?.items ?? [],
        };
      },

      homeFeed: async ({ city, limit }: { city?: string; limit?: number }) => {
        if (!deps.services.catalog) return [];
        const qs = new URLSearchParams();
        if (city) qs.set("city", city);
        if (limit) qs.set("limit", String(limit));
        const res = await fetch(`${deps.services.catalog}/api/v2/catalog/restaurants?${qs.toString()}`, {
          headers: forwardHeaders,
        });
        if (!res.ok) return [];
        const data = (await res.json()) as any;
        return data.items ?? [];
      },

      adminDashboard: async () => {
        if (req.headers["x-user-role"] !== "superAdmin") {
          throw new Error("FORBIDDEN: superAdmin role required");
        }
        let overview = {
          totalOrders: 0,
          confirmedOrders: 0,
          cancelledOrders: 0,
          completedDeliveries: 0,
          gmvMinor: 0,
          totalReviews: 0,
        };
        if (deps.services.review) {
          const res = await fetch(`${deps.services.review}/api/v2/analytics/admin/overview`, {
            headers: forwardHeaders,
          });
          if (res.ok) {
            const data = (await res.json()) as any;
            overview = data.overview ?? overview;
          }
        }
        return {
          overview,
          circuits: deps.getCircuitSnapshots(),
        };
      },
    };

    const result = await graphql({
      schema,
      source: query,
      rootValue,
      variableValues: variables,
      operationName,
    });

    const status = result.errors?.some((e) => e.message.startsWith("FORBIDDEN")) ? 403 : 200;
    return res.status(status).json(result);
  };
}
