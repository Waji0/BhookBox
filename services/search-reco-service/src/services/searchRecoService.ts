import {
  CatalogMenuUpsertedDataSchema,
  ROUTING_KEYS,
} from "@bhookbox/shared-events";
import { buildOffsetPage } from "@bhookbox/shared-utils";
import type {
  FullTextSearchEngine,
  IndexedMenuDoc,
  SearchQueryParams,
  SemanticSearchParams,
  TextEmbedder,
  VectorSearchEngine,
} from "../types";

export class SearchRecoService {
  constructor(
    private readonly searchEngine: FullTextSearchEngine,
    private readonly vectorEngine: VectorSearchEngine,
    private readonly embedder: TextEmbedder
  ) {}

  async init(): Promise<void> {
    await Promise.all([
      this.searchEngine.ensureIndex(),
      this.vectorEngine.ensureCollection(this.embedder.dimensions),
    ]);
  }

  private buildEmbeddingText(doc: IndexedMenuDoc): string {
    return [
      doc.name,
      doc.description,
      doc.category,
      doc.cuisines.join(" "),
      doc.dietaryTags.join(" "),
      doc.restaurantName,
      doc.city,
    ].join(" ");
  }

  /**
   * CQRS Event Projection Handler:
   * Updates BOTH Elasticsearch (full-text/geo/facets) and Qdrant VectorDB (semantic embeddings)
   * whenever Catalog Service emits `catalog.menu.upserted` or `catalog.menu.deleted`.
   */
  async handleCatalogEvent(routingKey: string, envelope: { data?: unknown }): Promise<void> {
    if (routingKey === ROUTING_KEYS.CATALOG_MENU_UPSERTED) {
      const doc = CatalogMenuUpsertedDataSchema.parse(envelope.data) as IndexedMenuDoc;
      const vector = await this.embedder.embed(this.buildEmbeddingText(doc));
      await Promise.all([
        this.searchEngine.upsertMenu(doc),
        this.vectorEngine.upsertMenuVector(doc, vector),
      ]);
      return;
    }

    if (routingKey === ROUTING_KEYS.CATALOG_MENU_DELETED) {
      const data = envelope.data as { menuId?: string };
      if (data?.menuId) {
        await Promise.all([
          this.searchEngine.deleteMenu(data.menuId),
          this.vectorEngine.deleteMenuVector(data.menuId),
        ]);
      }
    }
  }

  async searchMenus(params: SearchQueryParams) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(Math.max(1, params.limit ?? 20), 100);
    const { hits, total } = await this.searchEngine.searchMenus({ ...params, page, limit });
    return buildOffsetPage(hits, page, limit, total);
  }

  async autocomplete(q: string, limit = 5) {
    return this.searchEngine.autocomplete(q, limit);
  }

  async semanticSearch(params: SemanticSearchParams) {
    const queryVector = await this.embedder.embed(params.q);
    return this.vectorEngine.semanticSearch(queryVector, {
      city: params.city,
      dietaryTag: params.dietaryTag,
      maxPriceMinor: params.maxPriceMinor,
      limit: params.limit ?? 6,
    });
  }

  async findSimilarDishes(menuId: string, limit = 4) {
    return this.vectorEngine.findSimilar(menuId, limit);
  }
}
