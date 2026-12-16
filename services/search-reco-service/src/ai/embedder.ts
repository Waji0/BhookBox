import crypto from "crypto";
import type { TextEmbedder } from "../types";

/**
 * Production Local Open-Source Embedder powered by `@xenova/transformers`
 * Model: `Xenova/all-MiniLM-L6-v2` (384-dim dense embeddings, 100% local, zero API keys).
 */
export class LocalTransformerEmbedder implements TextEmbedder {
  public readonly dimensions = 384;
  private pipelinePromise: Promise<any> | null = null;

  private getPipeline() {
    if (!this.pipelinePromise) {
      // Dynamic import handles ESM-only @xenova/transformers cleanly from CommonJS TS
      const dynamicImport = new Function("specifier", "return import(specifier)");
      this.pipelinePromise = dynamicImport("@xenova/transformers").then((mod: any) =>
        mod.pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2")
      );
    }
    return this.pipelinePromise;
  }

  async embed(text: string): Promise<number[]> {
    const extractor = await this.getPipeline();
    const output = await extractor(text, { pooling: "mean", normalize: true });
    return Array.from(output.data as Float32Array);
  }
}

/**
 * Fast, deterministic 384-dim hashed token + culinary synonym embedder.
 * Used in automated unit/integration tests (and as zero-latency fallback) without
 * downloading ONNX model weights.
 */
const CULINARY_SYNONYMS: Record<string, string[]> = {
  spicy: ["hot", "fiery", "chili", "jalapeno", "cayenne", "masala", "peri", "karahi"],
  comfort: ["warm", "warming", "soup", "curry", "biryani", "rice", "pasta", "creamy", "broth"],
  healthy: ["salad", "quinoa", "avocado", "vegan", "tofu", "grilled", "fresh", "bowl"],
  rice: ["biryani", "basmati", "pulao", "saffron"],
  burger: ["smash", "patty", "brioche", "fries", "cheddar"],
  pizza: ["mozzarella", "neapolitan", "sourdough", "margherita", "crust"],
  chicken: ["tikka", "malai", "boti", "biryani", "crispy", "grilled"],
  vegan: ["tofu", "quinoa", "avocado", "plant", "chickpeas", "veg"],
};

export class LightweightSemanticEmbedder implements TextEmbedder {
  public readonly dimensions = 384;

  async embed(text: string): Promise<number[]> {
    const vec = new Float64Array(this.dimensions);
    const rawTokens = text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 2);

    const expanded = new Set<string>(rawTokens);
    for (const token of rawTokens) {
      for (const [concept, words] of Object.entries(CULINARY_SYNONYMS)) {
        if (token === concept || words.includes(token)) {
          expanded.add(concept);
          for (const w of words) expanded.add(w);
        }
      }
    }

    for (const token of expanded) {
      const hash = crypto.createHash("sha256").update(token).digest();
      const idx1 = hash.readUInt16BE(0) % this.dimensions;
      const idx2 = hash.readUInt16BE(2) % this.dimensions;
      const weight = rawTokens.includes(token) ? 2.0 : 0.7;
      vec[idx1] += weight;
      vec[idx2] += weight * 0.5;
    }

    // L2 normalize for cosine similarity
    let norm = 0;
    for (let i = 0; i < this.dimensions; i++) norm += vec[i] * vec[i];
    norm = Math.sqrt(norm) || 1;

    return Array.from(vec, (v) => v / norm);
  }
}
