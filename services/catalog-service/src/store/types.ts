export interface ModifierOption {
  name: string;
  priceDeltaMinor: number;
}

export interface ModifierGroup {
  name: string;
  required: boolean;
  minSelect: number;
  maxSelect: number;
  options: ModifierOption[];
}

export interface RestaurantRecord {
  id: string;
  ownerId: string;
  name: string;
  slug: string;
  description: string;
  addressText: string;
  city: string;
  country: string;
  location: {
    type: "Point";
    coordinates: [number, number]; // [lon, lat]
  };
  cuisines: string[];
  prepTimeMinutes: number;
  isOpen: boolean;
  approve: boolean;
  averageRating: number;
  reviewCount: number;
  imageUrl: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface MenuItemRecord {
  id: string;
  restaurantId: string;
  name: string;
  description: string;
  category: string;
  priceMinor: number; // integer minor units (e.g., 65000 = 650.00)
  currency: string;
  dietaryTags: string[];
  modifierGroups: ModifierGroup[];
  available: boolean;
  approve: boolean;
  imageUrl: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CatalogRepository {
  createRestaurant(
    input: Omit<RestaurantRecord, "id" | "averageRating" | "reviewCount" | "createdAt" | "updatedAt">
  ): Promise<RestaurantRecord>;
  findRestaurantById(id: string): Promise<RestaurantRecord | null>;
  findRestaurantBySlug(slug: string): Promise<RestaurantRecord | null>;
  updateRestaurant(id: string, patch: Partial<RestaurantRecord>): Promise<RestaurantRecord | null>;
  listActiveRestaurantsCursor(params: {
    limit: number;
    cursor?: { createdAt: string; id: string };
    city?: string;
    cuisine?: string;
    lat?: number;
    lon?: number;
    radiusKm?: number;
  }): Promise<RestaurantRecord[]>;
  listPendingRestaurants(): Promise<RestaurantRecord[]>;

  createMenuItem(
    input: Omit<MenuItemRecord, "id" | "createdAt" | "updatedAt">
  ): Promise<MenuItemRecord>;
  findMenuItemById(id: string): Promise<MenuItemRecord | null>;
  findMenuItemsByIds(ids: string[]): Promise<MenuItemRecord[]>;
  listMenusByRestaurant(restaurantId: string, onlyApprovedAndAvailable?: boolean): Promise<MenuItemRecord[]>;
  listPendingMenus(): Promise<MenuItemRecord[]>;
  updateMenuItem(id: string, patch: Partial<MenuItemRecord>): Promise<MenuItemRecord | null>;
  deleteMenuItem(id: string): Promise<boolean>;
}

export interface CatalogCache {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
  del(...keys: string[]): Promise<void>;
}

export interface CatalogEventPublisher {
  publish(routingKey: string, payload: unknown): Promise<void>;
}
