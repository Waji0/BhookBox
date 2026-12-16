import crypto from "crypto";
import { QdrantClient } from "@qdrant/js-client-rest";
import type {
  IndexedMenuDoc,
  SearchHit,
  SemanticSearchParams,
  VectorSearchEngine,
} from "../types";

const COLLECTION_NAME = "bhookbox_menus";

/**
 * Deterministic UUIDv5-style conversion from any Mongo ObjectId/string to a valid Qdrant UUID.
 */
function toPointUuid(menuId: string): string {
  const hex = crypto.createHash("sha256").update(`bhookbox:menu:${menuId}`).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export class QdrantEngine implements VectorSearchEngine {
  constructor(private readonly client: QdrantClient) {}

  async ensureCollection(dimensions: number): Promise<void> {
    const collections = await this.client.getCollections();
    const exists = collections.collections.some((c) => c.name === COLLECTION_NAME);
    if (!exists) {
      await this.client.createCollection(COLLECTION_NAME, {
        vectors: { size: dimensions, distance: "Cosine" },
      });
    }
  }

  async upsertMenuVector(doc: IndexedMenuDoc, vector: number[]): Promise<void> {
    const id = toPointUuid(doc.menuId);
    if (!doc.approve || !doc.available) {
      await this.deleteMenuVector(doc.menuId);
      return;
    }
    await this.client.upsert(COLLECTION_NAME, {
      wait: true,
      points: [{ id, vector, payload: doc as unknown as Record<string, unknown> }],
    });
  }

  async deleteMenuVector(menuId: string): Promise<void> {
    await this.client.delete(COLLECTION_NAME, {
      wait: true,
      points: [toPointUuid(menuId)],
    });
  }

  async semanticSearch(
    queryVector: number[],
    filters: Omit<SemanticSearchParams, "q">
  ): Promise<SearchHit[]> {
    const must: any[] = [];
    if (filters.city) must.push({ key: "city", match: { value: filters.city } });
    if (filters.dietaryTag) must.push({ key: "dietaryTags", match: { value: filters.dietaryTag } });
    if (filters.maxPriceMinor !== undefined) {
      must.push({ key: "priceMinor", range: { lte: filters.maxPriceMinor } });
    }

    const results = await this.client.query(COLLECTION_NAME, {
      query: queryVector,
      limit: filters.limit ?? 6,
      with_payload: true,
      ...(must.length ? { filter: { must } } : {}),
    });

    return (results.points ?? []).map((r) => ({
      doc: r.payload as unknown as IndexedMenuDoc,
      score: Number((r.score ?? 0).toFixed(4)),
    }));
  }

  async findSimilar(menuId: string, limit: number): Promise<SearchHit[]> {
    const pointId = toPointUuid(menuId);
    const results = await this.client.query(COLLECTION_NAME, {
      query: { recommend: { positive: [pointId] } },
      limit,
      with_payload: true,
    });
    return (results.points ?? []).map((r) => ({
      doc: r.payload as unknown as IndexedMenuDoc,
      score: Number((r.score ?? 0).toFixed(4)),
    }));
  }
}
