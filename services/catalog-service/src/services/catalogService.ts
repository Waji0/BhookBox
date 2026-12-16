import {
  buildCursorPage,
  ConflictError,
  decodeCursor,
  ForbiddenError,
  NotFoundError,
} from "@bhookbox/shared-utils";
import { createEventEnvelope, ROUTING_KEYS } from "@bhookbox/shared-events";
import type { UserRole } from "@bhookbox/shared-auth";
import type {
  CatalogCache,
  CatalogEventPublisher,
  CatalogRepository,
  MenuItemRecord,
  ModifierGroup,
  RestaurantRecord,
} from "../store/types";

const CACHE_TTL_SECONDS = 300;
const restaurantCacheKey = (id: string) => `bb:cat:restaurant:${id}`;
const menusCacheKey = (restaurantId: string) => `bb:cat:menus:${restaurantId}`;

function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export class CatalogService {
  constructor(
    private readonly repo: CatalogRepository,
    private readonly cache: CatalogCache,
    private readonly publisher: CatalogEventPublisher
  ) {}

  private async emitMenuUpsert(restaurant: RestaurantRecord, menu: MenuItemRecord) {
    const envelope = createEventEnvelope({
      eventType: ROUTING_KEYS.CATALOG_MENU_UPSERTED,
      producer: "catalog-service",
      data: {
        menuId: menu.id,
        restaurantId: restaurant.id,
        restaurantName: restaurant.name,
        city: restaurant.city,
        name: menu.name,
        description: menu.description,
        category: menu.category,
        cuisines: restaurant.cuisines,
        dietaryTags: menu.dietaryTags,
        priceMinor: menu.priceMinor,
        available: menu.available,
        approve: menu.approve && restaurant.approve,
        location: {
          lat: restaurant.location.coordinates[1],
          lon: restaurant.location.coordinates[0],
        },
      },
    });
    await this.publisher.publish(ROUTING_KEYS.CATALOG_MENU_UPSERTED, envelope);
  }

  async createRestaurant(
    ownerId: string,
    input: {
      name: string;
      description?: string;
      addressText: string;
      city: string;
      country?: string;
      lat: number;
      lon: number;
      cuisines: string[];
      prepTimeMinutes?: number;
      imageUrl?: string;
    }
  ) {
    const slug = slugify(`${input.name}-${input.city}`);
    const existing = await this.repo.findRestaurantBySlug(slug);
    if (existing) {
      throw new ConflictError("A restaurant with this name already exists in this city");
    }

    const restaurant = await this.repo.createRestaurant({
      ownerId,
      name: input.name.trim(),
      slug,
      description: input.description ?? "",
      addressText: input.addressText,
      city: input.city.trim(),
      country: input.country ?? "Pakistan",
      location: { type: "Point", coordinates: [input.lon, input.lat] },
      cuisines: input.cuisines,
      prepTimeMinutes: input.prepTimeMinutes ?? 30,
      isOpen: true,
      approve: false,
      imageUrl: input.imageUrl ?? "",
    });

    await this.publisher.publish(
      ROUTING_KEYS.CATALOG_RESTAURANT_UPSERTED,
      createEventEnvelope({
        eventType: ROUTING_KEYS.CATALOG_RESTAURANT_UPSERTED,
        producer: "catalog-service",
        data: restaurant,
      })
    );

    return restaurant;
  }

  async listActiveRestaurants(params: {
    limit?: number;
    cursor?: string;
    city?: string;
    cuisine?: string;
    lat?: number;
    lon?: number;
    radiusKm?: number;
  }) {
    const safeLimit = Math.min(Math.max(1, params.limit ?? 20), 100);
    const decoded = params.cursor ? decodeCursor(params.cursor) : undefined;
    const rows = await this.repo.listActiveRestaurantsCursor({
      limit: safeLimit + 1,
      cursor: decoded ? { createdAt: String(decoded.sortValue), id: decoded.id } : undefined,
      city: params.city,
      cuisine: params.cuisine,
      lat: params.lat,
      lon: params.lon,
      radiusKm: params.radiusKm,
    });

    return buildCursorPage(rows, safeLimit, (r) => ({
      id: r.id,
      sortValue: r.createdAt.toISOString(),
    }));
  }

  /**
   * Cache-Aside Pattern:
   * 1. Check Redis first (`bb:cat:restaurant:<id>`).
   * 2. On miss, fetch from MongoDB `bhookbox_db` and populate Redis with 5m TTL.
   */
  async getRestaurantById(id: string): Promise<{ restaurant: RestaurantRecord; menus: MenuItemRecord[]; fromCache: boolean }> {
    const cached = await this.cache.get<{ restaurant: RestaurantRecord; menus: MenuItemRecord[] }>(
      restaurantCacheKey(id)
    );
    if (cached) {
      return { ...cached, fromCache: true };
    }

    const restaurant = await this.repo.findRestaurantById(id);
    if (!restaurant) throw new NotFoundError("Restaurant not found");

    const menus = await this.repo.listMenusByRestaurant(id, true);
    await this.cache.set(restaurantCacheKey(id), { restaurant, menus }, CACHE_TTL_SECONDS);
    return { restaurant, menus, fromCache: false };
  }

  async getRestaurantMenus(restaurantId: string): Promise<{ menus: MenuItemRecord[]; fromCache: boolean }> {
    const cached = await this.cache.get<MenuItemRecord[]>(menusCacheKey(restaurantId));
    if (cached) return { menus: cached, fromCache: true };

    const restaurant = await this.repo.findRestaurantById(restaurantId);
    if (!restaurant) throw new NotFoundError("Restaurant not found");

    const menus = await this.repo.listMenusByRestaurant(restaurantId, true);
    await this.cache.set(menusCacheKey(restaurantId), menus, CACHE_TTL_SECONDS);
    return { menus, fromCache: false };
  }

  private assertOwnership(restaurant: RestaurantRecord, actorId: string, actorRole: UserRole) {
    if (actorRole !== "superAdmin" && restaurant.ownerId !== actorId) {
      throw new ForbiddenError("You do not own this restaurant");
    }
  }

  async updateRestaurant(
    id: string,
    actor: { id: string; role: UserRole },
    patch: Partial<{ name: string; description: string; prepTimeMinutes: number; isOpen: boolean; cuisines: string[] }>
  ) {
    const existing = await this.repo.findRestaurantById(id);
    if (!existing) throw new NotFoundError("Restaurant not found");
    this.assertOwnership(existing, actor.id, actor.role);

    const updated = await this.repo.updateRestaurant(id, patch);
    if (!updated) throw new NotFoundError("Restaurant not found");

    // Invalidate Cache-Aside entries
    await this.cache.del(restaurantCacheKey(id), menusCacheKey(id));
    await this.publisher.publish(
      ROUTING_KEYS.CATALOG_RESTAURANT_UPSERTED,
      createEventEnvelope({
        eventType: ROUTING_KEYS.CATALOG_RESTAURANT_UPSERTED,
        producer: "catalog-service",
        data: updated,
      })
    );
    return updated;
  }

  async approveRestaurant(id: string, approve: boolean) {
    const updated = await this.repo.updateRestaurant(id, { approve });
    if (!updated) throw new NotFoundError("Restaurant not found");

    await this.cache.del(restaurantCacheKey(id), menusCacheKey(id));
    const menus = await this.repo.listMenusByRestaurant(id, false);
    for (const m of menus) {
      await this.emitMenuUpsert(updated, m);
    }
    return updated;
  }

  async addMenuItem(
    restaurantId: string,
    actor: { id: string; role: UserRole },
    input: {
      name: string;
      description?: string;
      category: string;
      priceMinor: number;
      currency?: string;
      dietaryTags?: string[];
      modifierGroups?: ModifierGroup[];
      imageUrl?: string;
    }
  ) {
    const restaurant = await this.repo.findRestaurantById(restaurantId);
    if (!restaurant) throw new NotFoundError("Restaurant not found");
    this.assertOwnership(restaurant, actor.id, actor.role);

    const menu = await this.repo.createMenuItem({
      restaurantId,
      name: input.name.trim(),
      description: input.description ?? "",
      category: input.category.trim(),
      priceMinor: input.priceMinor,
      currency: input.currency ?? "PKR",
      dietaryTags: input.dietaryTags ?? [],
      modifierGroups: input.modifierGroups ?? [],
      available: true,
      approve: actor.role === "superAdmin",
      imageUrl: input.imageUrl ?? "",
    });

    await this.cache.del(restaurantCacheKey(restaurantId), menusCacheKey(restaurantId));
    await this.emitMenuUpsert(restaurant, menu);
    return menu;
  }

  async updateMenuItem(
    menuId: string,
    actor: { id: string; role: UserRole },
    patch: Partial<Pick<MenuItemRecord, "name" | "description" | "category" | "priceMinor" | "dietaryTags" | "modifierGroups" | "available">>
  ) {
    const existing = await this.repo.findMenuItemById(menuId);
    if (!existing) throw new NotFoundError("Menu item not found");

    const restaurant = await this.repo.findRestaurantById(existing.restaurantId);
    if (!restaurant) throw new NotFoundError("Parent restaurant not found");
    this.assertOwnership(restaurant, actor.id, actor.role);

    const updated = await this.repo.updateMenuItem(menuId, patch);
    if (!updated) throw new NotFoundError("Menu item not found");

    await this.cache.del(restaurantCacheKey(restaurant.id), menusCacheKey(restaurant.id));
    await this.emitMenuUpsert(restaurant, updated);
    return updated;
  }

  async approveMenuItem(menuId: string, approve: boolean) {
    const updated = await this.repo.updateMenuItem(menuId, { approve });
    if (!updated) throw new NotFoundError("Menu item not found");

    const restaurant = await this.repo.findRestaurantById(updated.restaurantId);
    await this.cache.del(restaurantCacheKey(updated.restaurantId), menusCacheKey(updated.restaurantId));
    if (restaurant) {
      await this.emitMenuUpsert(restaurant, updated);
    }
    return updated;
  }

  async deleteMenuItem(menuId: string, actor: { id: string; role: UserRole }) {
    const existing = await this.repo.findMenuItemById(menuId);
    if (!existing) throw new NotFoundError("Menu item not found");

    const restaurant = await this.repo.findRestaurantById(existing.restaurantId);
    if (restaurant) {
      this.assertOwnership(restaurant, actor.id, actor.role);
    }

    await this.repo.deleteMenuItem(menuId);
    await this.cache.del(restaurantCacheKey(existing.restaurantId), menusCacheKey(existing.restaurantId));
    await this.publisher.publish(
      ROUTING_KEYS.CATALOG_MENU_DELETED,
      createEventEnvelope({
        eventType: ROUTING_KEYS.CATALOG_MENU_DELETED,
        producer: "catalog-service",
        data: { menuId, restaurantId: existing.restaurantId },
      })
    );
  }

  async listPendingRestaurants() {
    return this.repo.listPendingRestaurants();
  }

  async listPendingMenus() {
    return this.repo.listPendingMenus();
  }

  /**
   * Authoritative Price & Availability Verification (called via gRPC by Order Service)
   */
  async verifyMenuItems(restaurantId: string, items: Array<{ menuId: string; quantity: number }>) {
    const restaurant = await this.repo.findRestaurantById(restaurantId);
    if (!restaurant || !restaurant.approve || !restaurant.isOpen) {
      return {
        valid: false,
        reason: "RESTAURANT_UNAVAILABLE",
        items: [],
        subtotalMinor: 0,
      };
    }

    const menuDocs = await this.repo.findMenuItemsByIds(items.map((i) => i.menuId));
    const menuMap = new Map(menuDocs.map((m) => [m.id, m]));

    let subtotalMinor = 0;
    const verified: Array<{
      menu_id: string;
      name: string;
      unit_price_minor: number;
      quantity: number;
      line_total_minor: number;
      available: boolean;
    }> = [];

    for (const reqItem of items) {
      const menu = menuMap.get(reqItem.menuId);
      if (!menu || menu.restaurantId !== restaurantId || !menu.approve || !menu.available) {
        return {
          valid: false,
          reason: `ITEM_UNAVAILABLE:${reqItem.menuId}`,
          items: [],
          subtotalMinor: 0,
        };
      }
      if (reqItem.quantity <= 0) {
        return { valid: false, reason: `INVALID_QUANTITY:${reqItem.menuId}`, items: [], subtotalMinor: 0 };
      }

      const lineTotal = menu.priceMinor * reqItem.quantity;
      subtotalMinor += lineTotal;
      verified.push({
        menu_id: menu.id,
        name: menu.name,
        unit_price_minor: menu.priceMinor,
        quantity: reqItem.quantity,
        line_total_minor: lineTotal,
        available: menu.available,
      });
    }

    return { valid: true, reason: "", items: verified, subtotalMinor };
  }
}
