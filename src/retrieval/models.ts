import { env, pipeline, type FeatureExtractionPipeline } from "@huggingface/transformers";
import path from "node:path";
import { ROOT } from "../paths.js";
import { getSettings } from "../settings.js";

env.cacheDir = path.join(ROOT, ".cache", "transformers");

let embedderPromise: Promise<FeatureExtractionPipeline> | null = null;

export function getEmbedder(): Promise<FeatureExtractionPipeline> {
  if (!embedderPromise) {
    const model = getSettings().embeddingModel;
    embedderPromise = pipeline("feature-extraction", model, {
      dtype: "fp32",
    }) as Promise<FeatureExtractionPipeline>;
  }
  return embedderPromise;
}

/**
 * Embed texts one at a time (keeps memory flat on small machines).
 * BGE models are trained with CLS pooling, which is also what Python's
 * sentence-transformers uses for bge-small-en-v1.5; with CLS pooling the vectors
 * match the Python index exactly (cosine 1.000), mean pooling would not (~0.93).
 */
export async function embedTexts(texts: string[]): Promise<Float32Array[]> {
  const pipe = await getEmbedder();
  const vectors: Float32Array[] = [];
  for (const text of texts) {
    const out = await pipe(text, { pooling: "cls", normalize: true });
    vectors.push(new Float32Array(out.data as Float32Array));
  }
  return vectors;
}