import { MenuModel, RestaurantModel } from "../models/schemas";
import type { CatalogRepository, MenuItemRecord, RestaurantRecord } from "./types";

function mapRestaurant(doc: any): RestaurantRecord {
  return {
    id: String(doc._id),
    ownerId: doc.ownerId,
    name: doc.name,
    slug: doc.slug,
    description: doc.description ?? "",
    addressText: doc.addressText,
    city: doc.city,
    country: doc.country,
    location: doc.location,
    cuisines: doc.cuisines ?? [],
    prepTimeMinutes: doc.prepTimeMinutes,
    isOpen: doc.isOpen,
    approve: doc.approve,
    averageRating: doc.averageRating ?? 0,
    reviewCount: doc.reviewCount ?? 0,
    imageUrl: doc.imageUrl ?? "",
    createdAt: new Date(doc.createdAt),
    updatedAt: new Date(doc.updatedAt),
  };
}

function mapMenu(doc: any): MenuItemRecord {
  return {
    id: String(doc._id),
    restaurantId: String(doc.restaurantId),
    name: doc.name,
    description: doc.description ?? "",
    category: doc.category,
    priceMinor: doc.priceMinor,
    currency: doc.currency ?? "PKR",
    dietaryTags: doc.dietaryTags ?? [],
    modifierGroups: doc.modifierGroups ?? [],
    available: doc.available,
    approve: doc.approve,
    imageUrl: doc.imageUrl ?? "",
    createdAt: new Date(doc.createdAt),
    updatedAt: new Date(doc.updatedAt),
  };
}

export class MongoCatalogRepository implements CatalogRepository {
  async createRestaurant(
    input: Omit<RestaurantRecord, "id" | "averageRating" | "reviewCount" | "createdAt" | "updatedAt">
  ): Promise<RestaurantRecord> {
    const doc = await RestaurantModel.create(input);
    return mapRestaurant(doc.toObject());
  }

  async findRestaurantById(id: string): Promise<RestaurantRecord | null> {
    const doc = await RestaurantModel.findById(id).lean();
    return doc ? mapRestaurant(doc) : null;
  }

  async findRestaurantBySlug(slug: string): Promise<RestaurantRecord | null> {
    const doc = await RestaurantModel.findOne({ slug: slug.toLowerCase() }).lean();
    return doc ? mapRestaurant(doc) : null;
  }

  async updateRestaurant(id: string, patch: Partial<RestaurantRecord>): Promise<RestaurantRecord | null> {
    const doc = await RestaurantModel.findByIdAndUpdate(id, { $set: patch }, { new: true }).lean();
    return doc ? mapRestaurant(doc) : null;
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
    const filter: Record<string, any> = { approve: true };
    if (params.city) filter.city = new RegExp(`^${params.city}$`, "i");
    if (params.cuisine) filter.cuisines = { $in: [new RegExp(params.cuisine, "i")] };

    if (params.lat !== undefined && params.lon !== undefined) {
      const radiusMeters = (params.radiusKm ?? 10) * 1000;
      filter.location = {
        $geoWithin: {
          $centerSphere: [[params.lon, params.lat], radiusMeters / 6378100],
        },
      };
    }

    if (params.cursor) {
      const cursorDate = new Date(params.cursor.createdAt);
      filter.$or = [
        { createdAt: { $lt: cursorDate } },
        { createdAt: cursorDate, _id: { $lt: params.cursor.id } },
      ];
    }

    const docs = await RestaurantModel.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(params.limit)
      .lean();
    return docs.map(mapRestaurant);
  }

  async listPendingRestaurants(): Promise<RestaurantRecord[]> {
    const docs = await RestaurantModel.find({ approve: false }).sort({ createdAt: -1 }).lean();
    return docs.map(mapRestaurant);
  }

  async createMenuItem(
    input: Omit<MenuItemRecord, "id" | "createdAt" | "updatedAt">
  ): Promise<MenuItemRecord> {
    const doc = await MenuModel.create(input);
    return mapMenu(doc.toObject());
  }

  async findMenuItemById(id: string): Promise<MenuItemRecord | null> {
    const doc = await MenuModel.findById(id).lean();
    return doc ? mapMenu(doc) : null;
  }

  async findMenuItemsByIds(ids: string[]): Promise<MenuItemRecord[]> {
    const docs = await MenuModel.find({ _id: { $in: ids } }).lean();
    return docs.map(mapMenu);
  }

  async listMenusByRestaurant(restaurantId: string, onlyApprovedAndAvailable = false): Promise<MenuItemRecord[]> {
    const filter: Record<string, any> = { restaurantId };
    if (onlyApprovedAndAvailable) {
      filter.approve = true;
      filter.available = true;
    }
    const docs = await MenuModel.find(filter).sort({ category: 1, name: 1 }).lean();
    return docs.map(mapMenu);
  }

  async listPendingMenus(): Promise<MenuItemRecord[]> {
    const docs = await MenuModel.find({ approve: false }).sort({ createdAt: -1 }).lean();
    return docs.map(mapMenu);
  }

  async updateMenuItem(id: string, patch: Partial<MenuItemRecord>): Promise<MenuItemRecord | null> {
    const doc = await MenuModel.findByIdAndUpdate(id, { $set: patch }, { new: true }).lean();
    return doc ? mapMenu(doc) : null;
  }

  async deleteMenuItem(id: string): Promise<boolean> {
    const res = await MenuModel.findByIdAndDelete(id);
    return Boolean(res);
  }
}
