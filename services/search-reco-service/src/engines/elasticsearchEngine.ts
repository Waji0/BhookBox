import { Client } from "@elastic/elasticsearch";
import type {
  FullTextSearchEngine,
  IndexedMenuDoc,
  SearchHit,
  SearchQueryParams,
} from "../types";

const MENUS_INDEX = "menus_v2";

export class ElasticsearchEngine implements FullTextSearchEngine {
  constructor(private readonly client: Client) {}

  async ensureIndex(): Promise<void> {
    const exists = await this.client.indices.exists({ index: MENUS_INDEX });
    if (exists) return;

    await this.client.indices.create({
      index: MENUS_INDEX,
      mappings: {
        properties: {
          menuId: { type: "keyword" },
          restaurantId: { type: "keyword" },
          restaurantName: { type: "text", fields: { keyword: { type: "keyword" } } },
          city: { type: "keyword" },
          name: { type: "text", fields: { keyword: { type: "keyword" } } },
          description: { type: "text" },
          category: { type: "keyword" },
          cuisines: { type: "keyword" },
          dietaryTags: { type: "keyword" },
          priceMinor: { type: "long" },
          available: { type: "boolean" },
          approve: { type: "boolean" },
          location: { type: "geo_point" },
        },
      },
    });
  }

  async upsertMenu(doc: IndexedMenuDoc): Promise<void> {
    if (!doc.approve || !doc.available) {
      await this.deleteMenu(doc.menuId);
      return;
    }
    await this.client.index({
      index: MENUS_INDEX,
      id: doc.menuId,
      document: doc,
    });
  }

  async deleteMenu(menuId: string): Promise<void> {
    try {
      await this.client.delete({ index: MENUS_INDEX, id: menuId });
    } catch {
      // Ignore 404 if document was not indexed
    }
  }

  async searchMenus(params: SearchQueryParams): Promise<{ hits: SearchHit[]; total: number }> {
    const must: any[] = [];
    const filter: any[] = [{ term: { approve: true } }, { term: { available: true } }];

    if (params.q) {
      must.push({
        multi_match: {
          query: params.q,
          fields: ["name^3", "restaurantName^2", "cuisines^2", "description", "category"],
          fuzziness: "AUTO",
          prefix_length: 1,
        },
      });
    }
    if (params.city) filter.push({ term: { city: params.city } });
    if (params.cuisine) filter.push({ term: { cuisines: params.cuisine } });
    if (params.dietaryTag) filter.push({ term: { dietaryTags: params.dietaryTag } });
    if (params.maxPriceMinor !== undefined) {
      filter.push({ range: { priceMinor: { lte: params.maxPriceMinor } } });
    }

    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(Math.max(1, params.limit ?? 20), 100);

    const sort: any[] = [];
    if (params.lat !== undefined && params.lon !== undefined && !params.q) {
      sort.push({
        _geo_distance: {
          location: { lat: params.lat, lon: params.lon },
          order: "asc",
          unit: "km",
        },
      });
    } else {
      sort.push("_score");
    }

    const res = await this.client.search<IndexedMenuDoc>({
      index: MENUS_INDEX,
      from: (page - 1) * limit,
      size: limit,
      query: { bool: { must: must.length ? must : [{ match_all: {} }], filter } },
      sort,
    });

    const total =
      typeof res.hits.total === "number" ? res.hits.total : res.hits.total?.value ?? 0;

    const hits: SearchHit[] = res.hits.hits
      .filter((h) => Boolean(h._source))
      .map((h) => ({
        doc: h._source!,
        score: h._score ?? 1,
        distanceKm:
          params.lat !== undefined && params.lon !== undefined && Array.isArray(h.sort) && typeof h.sort[0] === "number"
            ? Number(h.sort[0].toFixed(2))
            : undefined,
      }));

    return { hits, total };
  }

  async autocomplete(prefix: string, limit = 5): Promise<string[]> {
    if (!prefix.trim()) return [];
    const res = await this.client.search<IndexedMenuDoc>({
      index: MENUS_INDEX,
      size: limit * 2,
      query: {
        bool: {
          filter: [{ term: { approve: true } }, { term: { available: true } }],
          should: [
            { match_phrase_prefix: { name: { query: prefix } } },
            { match_phrase_prefix: { restaurantName: { query: prefix } } },
          ],
          minimum_should_match: 1,
        },
      },
      _source: ["name", "restaurantName"],
    });

    const suggestions = new Set<string>();
    for (const h of res.hits.hits) {
      if (h._source?.name) suggestions.add(h._source.name);
      if (suggestions.size >= limit) break;
    }
    return Array.from(suggestions).slice(0, limit);
  }
}
