import fs from "node:fs";
import npyjs from "npyjs";
import { allowedTeams } from "./access.js";
import { BM25Okapi } from "./bm25.js";
import { embedTexts } from "./models.js";
import { getRerankerInstance, type RankedHit } from "./rerank.js";
import { getSettings } from "../settings.js";

/** "Title > Chapter > Section" followed by the section text. */
export function withHeading(meta: Record<string, unknown>): string {
  const heading = [meta.title, meta.chapter_title, meta.section_title]
    .map((p) => String(p ?? "").trim())
    .filter(Boolean)
    .join(" > ");
  const body = String(meta.text ?? "");
  return heading ? `${heading}\n\n${body}` : body;
}

export class KnowledgeIndex {
  private settings: ReturnType<typeof getSettings>;

  constructor(settings?: ReturnType<typeof getSettings>) {
    this.settings = settings ?? getSettings();
  }
  private loaded = false;
  private bm25: BM25Okapi | null = null;
  private bm25Ids: string[] = [];
  private chunkIds: string[] = [];
  private chunkById = new Map<string, Record<string, unknown>>();
  private embeddings: Float32Array | null = null;
  private dim = 0;

  ensureLoaded(): void {
    if (this.loaded) return;
    const dataDir = this.settings.skaDataDir;
    const embPath = `${dataDir}/embeddings.npy`;
    if (!fs.existsSync(embPath)) {
      throw new Error(`Search index missing at ${dataDir}. Run build-index first.`);
    }
    const buf = fs.readFileSync(embPath);
    const npy = new npyjs();
    const parsed = npy.parse(
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
    );
    const flat =
      parsed.data instanceof Float32Array
        ? parsed.data
        : new Float32Array(parsed.data.buffer, parsed.data.byteOffset, parsed.data.length);
    this.chunkIds = JSON.parse(
      fs.readFileSync(`${dataDir}/chunk_ids.json`, "utf8"),
    ) as string[];
    const rows = this.chunkIds.length;
    this.dim = flat.length / rows;
    this.embeddings = flat;

    const chunks = JSON.parse(
      fs.readFileSync(`${dataDir}/chunks.json`, "utf8"),
    ) as Record<string, unknown>[];
    for (const row of chunks) {
      this.chunkById.set(String(row.chunk_id), row);
    }

    const payload = JSON.parse(
      fs.readFileSync(this.settings.bm25Path, "utf8"),
    ) as { chunk_ids: string[]; corpus_tokens: string[][] };
    this.bm25Ids = payload.chunk_ids;
    this.bm25 = new BM25Okapi(payload.corpus_tokens);
    this.loaded = true;
  }

  private allowedChunkIds(team: string): Set<string> {
    this.ensureLoaded();
    const teams = allowedTeams(team);
    const ids = new Set<string>();
    for (const [chunkId, meta] of this.chunkById) {
      if (teams.has(String(meta.team))) ids.add(chunkId);
    }
    return ids;
  }

  private dotRow(rowIndex: number, queryVec: Float32Array): number {
    const emb = this.embeddings!;
    const start = rowIndex * this.dim;
    let sum = 0;
    for (let i = 0; i < this.dim; i++) {
      sum += emb[start + i]! * queryVec[i]!;
    }
    return sum;
  }

  async hybridSearch(
    team: string,
    query: string,
    topK?: number,
    options: { useBm25?: boolean; useRerank?: boolean } = {},
  ): Promise<RankedHit[]> {
    this.ensureLoaded();
    const useBm25 = options.useBm25 ?? true;
    const useRerank = options.useRerank ?? true;
    const k = topK ?? this.settings.defaultTopK;
    const fetchK = this.settings.hybridTopK;
    const allowedIds = this.allowedChunkIds(team);
    if (!allowedIds.size) return [];

    const queryVec = (await embedTexts([query]))[0]!;
    const sims: Array<{ idx: number; sim: number }> = [];
    for (let i = 0; i < this.chunkIds.length; i++) {
      const chunkId = this.chunkIds[i]!;
      if (!allowedIds.has(chunkId)) continue;
      sims.push({ idx: i, sim: this.dotRow(i, queryVec) });
    }
    sims.sort((a, b) => b.sim - a.sim);

    const vectorRanked: string[] = [];
    for (const { idx } of sims) {
      vectorRanked.push(this.chunkIds[idx]!);
      if (vectorRanked.length >= fetchK) break;
    }

    const fused = new Map<string, number>();
    let fusedIds: string[];

    if (!useBm25) {
      fusedIds = vectorRanked.slice(0, fetchK);
    } else {
      const bm25Scores = this.bm25!.getScores(query.toLowerCase().split(/\s+/));
      // Filter by team before truncating, so restricted chunks cannot occupy the top-k window.
      const bm25Ranked = this.bm25Ids
        .map((id, i) => ({ id, score: bm25Scores[i]! }))
        .filter(({ id }) => allowedIds.has(id))
        .sort((a, b) => b.score - a.score)
        .slice(0, fetchK);

      vectorRanked.forEach((chunkId, rank) => {
        fused.set(chunkId, (fused.get(chunkId) ?? 0) + 1 / (60 + rank));
      });
      bm25Ranked.forEach(({ id }, rank) => {
        fused.set(id, (fused.get(id) ?? 0) + 1 / (60 + rank));
      });
      fusedIds = [...fused.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, fetchK)
        .map(([id]) => id);
    }

    const candidates: RankedHit[] = [];
    for (const chunkId of fusedIds) {
      const meta = { ...this.chunkById.get(chunkId)! };
      candidates.push({
        chunkId,
        score: fused.get(chunkId) ?? 0,
        // The reranker scores the passage together with its heading (document > chapter >
        // section), the same context the embeddings get. Without it, a section titled
        // "Redundancy and Restructuring" looks unrelated to a question about restructuring.
        // Results still return the plain section text (metadata.text).
        text: withHeading(meta),
        metadata: meta,
      });
    }

    if (!useRerank) return candidates.slice(0, k);

    let ranked = await getRerankerInstance().rerank(query, candidates, candidates.length);
    const penalty = this.settings.summarySectionPenalty;
    if (penalty < 1) {
      for (const hit of ranked) {
        if (hit.metadata.is_summary) hit.score *= penalty;
      }
      ranked.sort((a, b) => b.score - a.score);
    }
    return ranked.slice(0, k);
  }

  findVisibleSection(
    team: string,
    docId: string,
    sectionId: string,
  ): Record<string, unknown> | null {
    this.ensureLoaded();
    const teams = allowedTeams(team);
    for (const meta of this.chunkById.values()) {
      if (meta.doc_id !== docId) continue;
      if (meta.section_id !== sectionId) continue;
      if (!teams.has(String(meta.team))) continue;
      return meta;
    }
    return null;
  }
}

let indexSingleton: KnowledgeIndex | null = null;

export function getIndex(): KnowledgeIndex {
  indexSingleton ??= new KnowledgeIndex();
  return indexSingleton;
}

export function resetIndexCache(): void {
  indexSingleton = null;
}