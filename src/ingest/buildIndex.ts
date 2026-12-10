import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { writeNpyFloat32 } from "../util/npyWrite.js";
import {
  buildDocumentRegistry,
  loadAllDocuments,
  pickSearchableDocuments,
} from "./loader.js";
import { chunkDocuments, chunkRecord } from "./chunker.js";
import { embedTexts } from "../retrieval/models.js";
import { getSettings, type Settings } from "../settings.js";

const INDEX_FORMAT = "4"; // 4: CLS pooling (matches Python embeddings exactly)

function tokenize(text: string): string[] {
  return text.toLowerCase().split(/\s+/);
}

export function indexFingerprint(settings: Settings): string {
  const h = createHash("sha256");
  h.update(`${settings.chunkingMode}|${settings.embeddingModel}|${INDEX_FORMAT}`);
  const docsDir = settings.skaDocsDir;
  const names = fs
    .readdirSync(docsDir)
    .filter((f) => f.endsWith(".md"))
    .sort();
  for (const name of names) {
    const bytes = fs
      .readFileSync(path.join(docsDir, name))
      .toString("utf8")
      .replace(/\r\n/g, "\n");
    h.update(name);
    h.update(bytes);
  }
  return h.digest("hex");
}

function indexIsCurrent(marker: string, fingerprint: string): boolean {
  if (!fs.existsSync(marker)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(marker, "utf8")) as { fingerprint?: string };
    return data.fingerprint === fingerprint;
  } catch {
    return false;
  }
}

function saveNpy(filePath: string, rows: Float32Array[]): void {
  fs.writeFileSync(filePath, Buffer.from(writeNpyFloat32(rows)));
}

export async function buildIndex(
  force = false,
  settings = getSettings(),
): Promise<void> {
  fs.mkdirSync(settings.skaDataDir, { recursive: true });
  const marker = path.join(settings.skaDataDir, ".index_built");
  const fingerprint = indexFingerprint(settings);
  if (!force && indexIsCurrent(marker, fingerprint)) {
    console.info("Index at %s is up to date; skipping rebuild", settings.skaDataDir);
    return;
  }
  if (fs.existsSync(marker)) fs.unlinkSync(marker);

  const docs = loadAllDocuments(settings.skaDocsDir);
  const registry = buildDocumentRegistry(docs);
  const searchable = pickSearchableDocuments(docs);
  const chunks = chunkDocuments(searchable, settings.chunkingMode);
  if (!chunks.length) {
    throw new Error("No chunks produced from documents");
  }

  console.info(
    "Embedding %d chunks from %d searchable documents",
    chunks.length,
    searchable.length,
  );
  const vectors = await embedTexts(chunks.map((c) => c.embedText));
  const ids = chunks.map((c) => c.chunkId);

  saveNpy(path.join(settings.skaDataDir, "embeddings.npy"), vectors);
  fs.writeFileSync(
    path.join(settings.skaDataDir, "chunk_ids.json"),
    JSON.stringify(ids),
    "utf8",
  );

  const corpusTokens = chunks.map((c) => tokenize(c.embedText));
  fs.writeFileSync(
    settings.bm25Path,
    JSON.stringify({ chunk_ids: ids, corpus_tokens: corpusTokens }),
    "utf8",
  );
  fs.writeFileSync(settings.registryPath, JSON.stringify(registry, null, 2), "utf8");
  fs.writeFileSync(
    path.join(settings.skaDataDir, "chunks.json"),
    JSON.stringify(chunks.map(chunkRecord), null, 2),
    "utf8",
  );
  fs.writeFileSync(
    marker,
    JSON.stringify({
      fingerprint,
      chunk_count: chunks.length,
      searchable_doc_ids: [...new Set(chunks.map((c) => c.docId))].sort(),
    }),
    "utf8",
  );
  console.info("Index built: %d chunks", chunks.length);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  const force = process.argv.includes("--force");
  buildIndex(force).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}