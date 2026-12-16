export interface IndexedMenuDoc {
  menuId: string;
  restaurantId: string;
  restaurantName: string;
  city: string;
  name: string;
  description: string;
  category: string;
  cuisines: string[];
  dietaryTags: string[];
  priceMinor: number;
  available: boolean;
  approve: boolean;
  location: {
    lat: number;
    lon: number;
  };
}

export interface SearchQueryParams {
  q?: string;
  city?: string;
  cuisine?: string;
  dietaryTag?: string;
  maxPriceMinor?: number;
  lat?: number;
  lon?: number;
  page?: number;
  limit?: number;
}

export interface SemanticSearchParams {
  q: string;
  city?: string;
  dietaryTag?: string;
  maxPriceMinor?: number;
  limit?: number;
}

export interface SearchHit {
  doc: IndexedMenuDoc;
  score: number;
  distanceKm?: number;
}

export interface TextEmbedder {
  readonly dimensions: number;
  embed(text: string): Promise<number[]>;
}

export interface FullTextSearchEngine {
  ensureIndex(): Promise<void>;
  upsertMenu(doc: IndexedMenuDoc): Promise<void>;
  deleteMenu(menuId: string): Promise<void>;
  searchMenus(params: SearchQueryParams): Promise<{ hits: SearchHit[]; total: number }>;
  autocomplete(prefix: string, limit?: number): Promise<string[]>;
}

export interface VectorSearchEngine {
  ensureCollection(dimensions: number): Promise<void>;
  upsertMenuVector(doc: IndexedMenuDoc, vector: number[]): Promise<void>;
  deleteMenuVector(menuId: string): Promise<void>;
  semanticSearch(
    queryVector: number[],
    filters: Omit<SemanticSearchParams, "q">
  ): Promise<SearchHit[]>;
  findSimilar(menuId: string, limit: number): Promise<SearchHit[]>;
}
