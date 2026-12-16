import type {
  FullTextSearchEngine,
  IndexedMenuDoc,
  SearchHit,
  SearchQueryParams,
  SemanticSearchParams,
  VectorSearchEngine,
} from "../types";

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Number((2 * R * Math.asin(Math.sqrt(a))).toFixed(2));
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return dp[m][n];
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export class MemoryElasticsearchEngine implements FullTextSearchEngine {
  private docs = new Map<string, IndexedMenuDoc>();

  async ensureIndex(): Promise<void> {}

  async upsertMenu(doc: IndexedMenuDoc): Promise<void> {
    if (!doc.approve || !doc.available) {
      this.docs.delete(doc.menuId);
      return;
    }
    this.docs.set(doc.menuId, doc);
  }

  async deleteMenu(menuId: string): Promise<void> {
    this.docs.delete(menuId);
  }

  async searchMenus(params: SearchQueryParams): Promise<{ hits: SearchHit[]; total: number }> {
    const queryTokens = (params.q ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 2);

    const results: SearchHit[] = [];

    for (const doc of this.docs.values()) {
      if (params.city && doc.city.toLowerCase() !== params.city.toLowerCase()) continue;
      if (
        params.cuisine &&
        !doc.cuisines.some((c) => c.toLowerCase().includes(params.cuisine!.toLowerCase()))
      ) {
        continue;
      }
      if (
        params.dietaryTag &&
        !doc.dietaryTags.some((t) => t.toLowerCase() === params.dietaryTag!.toLowerCase())
      ) {
        continue;
      }
      if (params.maxPriceMinor !== undefined && doc.priceMinor > params.maxPriceMinor) continue;

      let score = 1;
      if (queryTokens.length > 0) {
        const haystackWords = `${doc.name} ${doc.description} ${doc.restaurantName} ${doc.cuisines.join(" ")} ${doc.category}`
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, " ")
          .split(/\s+/)
          .filter(Boolean);

        let matchedTokens = 0;
        let tokenScore = 0;

        for (const qt of queryTokens) {
          let best = 0;
          for (const hw of haystackWords) {
            if (hw === qt) {
              best = Math.max(best, 3);
            } else if (hw.startsWith(qt)) {
              best = Math.max(best, 2);
            } else {
              const maxDist = qt.length >= 5 ? 2 : 1;
              const dist = levenshtein(qt, hw);
              if (dist <= maxDist) {
                best = Math.max(best, 1.5 - dist * 0.4);
              }
            }
          }
          if (best > 0) {
            matchedTokens += 1;
            tokenScore += best;
          }
        }

        if (matchedTokens === 0) continue;
        score = tokenScore;
      }

      const distanceKm =
        params.lat !== undefined && params.lon !== undefined
          ? haversineKm(params.lat, params.lon, doc.location.lat, doc.location.lon)
          : undefined;

      results.push({ doc, score, distanceKm });
    }

    // Sort by geo distance if lat/lon provided without query, else by relevance score
    results.sort((a, b) => {
      if (!params.q && a.distanceKm !== undefined && b.distanceKm !== undefined) {
        return a.distanceKm - b.distanceKm;
      }
      return b.score - a.score;
    });

    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(Math.max(1, params.limit ?? 20), 100);
    const start = (page - 1) * limit;
    return {
      total: results.length,
      hits: results.slice(start, start + limit),
    };
  }

  async autocomplete(prefix: string, limit = 5): Promise<string[]> {
    const lower = prefix.trim().toLowerCase();
    if (!lower) return [];
    const suggestions = new Set<string>();
    for (const doc of this.docs.values()) {
      if (doc.name.toLowerCase().includes(lower)) suggestions.add(doc.name);
      if (doc.restaurantName.toLowerCase().includes(lower)) suggestions.add(doc.restaurantName);
      if (suggestions.size >= limit) break;
    }
    return Array.from(suggestions).slice(0, limit);
  }
}

export class MemoryQdrantEngine implements VectorSearchEngine {
  private points = new Map<string, { doc: IndexedMenuDoc; vector: number[] }>();

  async ensureCollection(): Promise<void> {}

  async upsertMenuVector(doc: IndexedMenuDoc, vector: number[]): Promise<void> {
    if (!doc.approve || !doc.available) {
      this.points.delete(doc.menuId);
      return;
    }
    this.points.set(doc.menuId, { doc, vector });
  }

  async deleteMenuVector(menuId: string): Promise<void> {
    this.points.delete(menuId);
  }

  async semanticSearch(
    queryVector: number[],
    filters: Omit<SemanticSearchParams, "q">
  ): Promise<SearchHit[]> {
    const scored: SearchHit[] = [];
    for (const { doc, vector } of this.points.values()) {
      if (filters.city && doc.city.toLowerCase() !== filters.city.toLowerCase()) continue;
      if (
        filters.dietaryTag &&
        !doc.dietaryTags.some((t) => t.toLowerCase() === filters.dietaryTag!.toLowerCase())
      ) {
        continue;
      }
      if (filters.maxPriceMinor !== undefined && doc.priceMinor > filters.maxPriceMinor) continue;

      const score = cosineSimilarity(queryVector, vector);
      scored.push({ doc, score: Number(score.toFixed(4)) });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, filters.limit ?? 6);
  }

  async findSimilar(menuId: string, limit: number): Promise<SearchHit[]> {
    const target = this.points.get(menuId);
    if (!target) return [];

    const scored: SearchHit[] = [];
    for (const [id, { doc, vector }] of this.points.entries()) {
      if (id === menuId) continue;
      scored.push({
        doc,
        score: Number(cosineSimilarity(target.vector, vector).toFixed(4)),
      });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }
}
