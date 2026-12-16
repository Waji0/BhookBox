// =============================================================================
// ForkSquare v2 — NEW MongoDB Database Initialization (forksquare_v2)
// Completely isolated from ForkSquare v1!
// Creates collections and production indexes (2dsphere, compound, unique, TTL).
// =============================================================================

const dbV2 = db.getSiblingDB("forksquare_v2");

// 1. Restaurants Collection
dbV2.createCollection("restaurants");
dbV2.restaurants.createIndex({ location: "2dsphere" }, { name: "idx_restaurants_geo" });
dbV2.restaurants.createIndex({ city: 1, approve: 1, isOpen: 1 }, { name: "idx_restaurants_city_active" });
dbV2.restaurants.createIndex({ ownerId: 1 }, { name: "idx_restaurants_owner" });
dbV2.restaurants.createIndex({ cuisines: 1 }, { name: "idx_restaurants_cuisines" });

// 2. Menus Collection (with nested modifiers/add-ons/variants)
dbV2.createCollection("menus");
dbV2.menus.createIndex({ restaurantId: 1, available: 1, approve: 1 }, { name: "idx_menus_restaurant_active" });
dbV2.menus.createIndex({ category: 1, priceMinor: 1 }, { name: "idx_menus_category_price" });

// 3. Reviews Collection (1 review per user per order/restaurant)
dbV2.createCollection("reviews");
dbV2.reviews.createIndex({ userId: 1, orderId: 1, targetType: 1 }, { unique: true, name: "idx_reviews_unique_per_order" });
dbV2.reviews.createIndex({ targetId: 1, createdAt: -1 }, { name: "idx_reviews_target_recent" });

// 4. Delivery Trip Breadcrumbs (GPS history with 90-day TTL auto-expiration)
dbV2.createCollection("trip_breadcrumbs");
dbV2.trip_breadcrumbs.createIndex({ deliveryId: 1, recordedAt: 1 }, { name: "idx_trip_delivery_time" });
dbV2.trip_breadcrumbs.createIndex({ recordedAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90, name: "idx_trip_ttl_90d" });

// 5. In-App Order Chat Messages
dbV2.createCollection("chat_messages");
dbV2.chat_messages.createIndex({ orderId: 1, createdAt: -1 }, { name: "idx_chat_order_recent" });

print("✅ ForkSquare v2 MongoDB (forksquare_v2) collections and indexes initialized.");
