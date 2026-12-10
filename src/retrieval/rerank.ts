import {
  AutoModelForSequenceClassification,
  AutoTokenizer,
  env,
} from "@huggingface/transformers";
import path from "node:path";
import { ROOT } from "../paths.js";
import { getSettings } from "../settings.js";

env.cacheDir = path.join(ROOT, ".cache", "transformers");

export interface RankedHit {
  chunkId: string;
  score: number;
  text: string;
  metadata: Record<string, unknown>;
}

function sigmoid(x: number): number {
  return x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x));
}

type RerankPair = {
  tokenizer: Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>;
  model: Awaited<ReturnType<typeof AutoModelForSequenceClassification.from_pretrained>>;
};

let pairPromise: Promise<RerankPair> | null = null;

function loadPair(): Promise<RerankPair> {
  if (!pairPromise) {
    const modelId = getSettings().rerankerModel;
    pairPromise = (async () => {
      const tokenizer = await AutoTokenizer.from_pretrained(modelId);
      const model = await AutoModelForSequenceClassification.from_pretrained(modelId, {
        dtype: "fp32",
      });
      return { tokenizer, model };
    })();
  }
  return pairPromise;
}

export class Reranker {
  readonly threshold: number;

  constructor() {
    this.threshold = getSettings().rerankScoreThreshold;
  }

  async rerank(query: string, candidates: RankedHit[], topK: number): Promise<RankedHit[]> {
    if (!candidates.length) return [];
    const { tokenizer, model } = await loadPair();
    const maxLength = getSettings().rerankerMaxLength;
    const batchSize = 8;
    const rawScores: number[] = [];

    for (let i = 0; i < candidates.length; i += batchSize) {
      const slice = candidates.slice(i, i + batchSize);
      const encoded = await tokenizer(
        slice.map(() => query),
        {
          text_pair: slice.map((c) => c.text),
          padding: true,
          truncation: true,
          max_length: maxLength,
        },
      );
      const output = await model(encoded);
      const logits = output.logits;
      const data = logits.data as Float32Array;
      const labels = logits.dims.length > 1 ? Number(logits.dims[1]) : 1;
      for (let b = 0; b < slice.length; b++) {
        // One logit: the relevance score. Two or more: the last class is the positive label.
        const logit = labels <= 1 ? Number(data[b]!) : Number(data[b * labels + (labels - 1)]!);
        rawScores.push(logit);
      }
    }

    const scored = candidates.map((c, idx) => ({
      chunkId: c.chunkId,
      score: sigmoid(rawScores[idx]!),
      text: c.text,
      metadata: c.metadata,
    }));
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }
}

let rerankerSingleton: Reranker | null = null;

export function getRerankerInstance(): Reranker {
  rerankerSingleton ??= new Reranker();
  return rerankerSingleton;
}