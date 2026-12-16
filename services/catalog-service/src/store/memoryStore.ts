import crypto from "crypto";
import type {
  CatalogCache,
  CatalogEventPublisher,
  CatalogRepository,
  MenuItemRecord,
  RestaurantRecord,
} from "./types";

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export class MemoryCatalogRepository implements CatalogRepository {
  private restaurants = new Map<string, RestaurantRecord>();
  private menus = new Map<string, MenuItemRecord>();
  private seq = 0;

  async createRestaurant(
    input: Omit<RestaurantRecord, "id" | "averageRating" | "reviewCount" | "createdAt" | "updatedAt">
  ): Promise<RestaurantRecord> {
    const now = new Date(Date.now() + ++this.seq);
    const rec: RestaurantRecord = {
      ...input,
      id: crypto.randomUUID(),
      averageRating: 0,
      reviewCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.restaurants.set(rec.id, rec);
    return { ...rec };
  }

  async findRestaurantById(id: string): Promise<RestaurantRecord | null> {
    const r = this.restaurants.get(id);
    return r ? { ...r } : null;
  }

  async findRestaurantBySlug(slug: string): Promise<RestaurantRecord | null> {
    const lower = slug.toLowerCase();
    for (const r of this.restaurants.values()) {
      if (r.slug.toLowerCase() === lower) return { ...r };
    }
    return null;
  }

  async updateRestaurant(id: string, patch: Partial<RestaurantRecord>): Promise<RestaurantRecord | null> {
    const existing = this.restaurants.get(id);
    if (!existing) return null;
    const updated: RestaurantRecord = { ...existing, ...patch, updatedAt: new Date() };
    this.restaurants.set(id, updated);
    return { ...updated };
  }

  async listActiveRestaurantsCursor(params: {
    limit: number;
    cursor?: { createdAt: string; id: string };
    city?: string;
    cuisine?: string;
    lat?: number;
    lon?: number;
    radiusKm?: number;
  }): Promise<RestaurantRecord[]> {
    let rows = Array.from(this.restaurants.values()).filter((r) => r.approve);
    if (params.city) {
      const target = params.city.toLowerCase();
      rows = rows.filter((r) => r.city.toLowerCase() === target);
    }
    if (params.cuisine) {
      const target = params.cuisine.toLowerCase();
      rows = rows.filter((r) => r.cuisines.some((c) => c.toLowerCase().includes(target)));
    }
    if (params.lat !== undefined && params.lon !== undefined) {
      const maxKm = params.radiusKm ?? 10;
      rows = rows.filter(
        (r) => haversineKm(params.lat!, params.lon!, r.location.coordinates[1], r.location.coordinates[0]) <= maxKm
      );
    }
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

  async listPendingRestaurants(): Promise<RestaurantRecord[]> {
    return Array.from(this.restaurants.values())
      .filter((r) => !r.approve)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async createMenuItem(input: Omit<MenuItemRecord, "id" | "createdAt" | "updatedAt">): Promise<MenuItemRecord> {
    const now = new Date(Date.now() + ++this.seq);
    const rec: MenuItemRecord = { ...input, id: crypto.randomUUID(), createdAt: now, updatedAt: now };
    this.menus.set(rec.id, rec);
    return { ...rec };
  }

  async findMenuItemById(id: string): Promise<MenuItemRecord | null> {
    const m = this.menus.get(id);
    return m ? { ...m } : null;
  }

  async findMenuItemsByIds(ids: string[]): Promise<MenuItemRecord[]> {
    const set = new Set(ids);
    return Array.from(this.menus.values()).filter((m) => set.has(m.id)).map((m) => ({ ...m }));
  }

  async listMenusByRestaurant(restaurantId: string, onlyApprovedAndAvailable = false): Promise<MenuItemRecord[]> {
    return Array.from(this.menus.values())
      .filter(
        (m) =>
          m.restaurantId === restaurantId &&
          (!onlyApprovedAndAvailable || (m.approve && m.available))
      )
      .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
  }

  async listPendingMenus(): Promise<MenuItemRecord[]> {
    return Array.from(this.menus.values()).filter((m) => !m.approve);
  }

  async updateMenuItem(id: string, patch: Partial<MenuItemRecord>): Promise<MenuItemRecord | null> {
    const existing = this.menus.get(id);
    if (!existing) return null;
    const updated: MenuItemRecord = { ...existing, ...patch, updatedAt: new Date() };
    this.menus.set(id, updated);
    return { ...updated };
  }

  async deleteMenuItem(id: string): Promise<boolean> {
    return this.menus.delete(id);
  }
}

export class MemoryCatalogCache implements CatalogCache {
  public hits = 0;
  public misses = 0;
  private store = new Map<string, { value: string; expiresAt: number }>();

  async get<T>(key: string): Promise<T | null> {
    const entry = this.store.get(key);
    if (!entry || entry.expiresAt < Date.now()) {
      this.store.delete(key);
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    return JSON.parse(entry.value) as T;
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    this.store.set(key, {
      value: JSON.stringify(value),
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  async del(...keys: string[]): Promise<void> {
    for (const k of keys) this.store.delete(k);
  }
}

export class InMemoryEventBus implements CatalogEventPublisher {
  private subscribers: Array<(routingKey: string, payload: any) => Promise<void> | void> = [];
  public published: Array<{ routingKey: string; payload: any }> = [];

  subscribe(handler: (routingKey: string, payload: any) => Promise<void> | void) {
    this.subscribers.push(handler);
  }

  async publish(routingKey: string, payload: unknown): Promise<void> {
    this.published.push({ routingKey, payload });
    for (const sub of this.subscribers) {
      await sub(routingKey, payload);
    }
  }
}
