/**
 * Parity with the original Python implementation (retired from this repo). Skipped when its index is absent,
 * e.g. in CI or on a machine that only runs the TypeScript version.
 */
import fs from "node:fs";
import path from "node:path";
import npyjs from "npyjs";
import { expect, it } from "vitest";
import { chunkDocuments } from "../src/ingest/chunker.js";
import { loadAllDocuments, pickSearchableDocuments } from "../src/ingest/loader.js";
import { ROOT } from "../src/paths.js";
import { DATA_DIR } from "./helpers.js";

// The Python implementation was retired from this repo; keep its index in data-python/ locally
// (or point SKA_PYTHON_INDEX at it) to re-check parity. Skipped otherwise.
const PY_DATA_DIR = process.env.SKA_PYTHON_INDEX ?? path.join(ROOT, "data-python");
const havePython = fs.existsSync(path.join(PY_DATA_DIR, "embeddings.npy"));

function loadIndex(dir: string): Map<string, Float32Array> {
  const ids = JSON.parse(fs.readFileSync(path.join(dir, "chunk_ids.json"), "utf8")) as string[];
  const buf = fs.readFileSync(path.join(dir, "embeddings.npy"));
  const parsed = new npyjs().parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
  const flat = parsed.data as Float32Array;
  const dim = flat.length / ids.length;
  return new Map(ids.map((id, i) => [id, flat.subarray(i * dim, (i + 1) * dim)]));
}

it.skipIf(!havePython)("produces the same chunks and ids as the Python index", () => {
  const docs = pickSearchableDocuments(loadAllDocuments(path.join(ROOT, "sample-docs")));
  const js = chunkDocuments(docs, "h3_context").map((c) => `${c.docId}:${c.sectionId}:${c.chunkId}`).sort();
  const py = (JSON.parse(fs.readFileSync(path.join(PY_DATA_DIR, "chunks.json"), "utf8")) as Array<Record<string, string>>)
    .map((c) => `${c.doc_id}:${c.section_id}:${c.chunk_id}`)
    .sort();
  expect(js).toEqual(py);
});

it.skipIf(!havePython)("produces the same embedding vectors as Python (cosine > 0.999 for every chunk)", () => {
  const js = loadIndex(DATA_DIR);
  const py = loadIndex(PY_DATA_DIR);
  expect(js.size).toBe(py.size);
  let worst = 1;
  for (const [id, a] of js) {
    const b = py.get(id);
    expect(b, `chunk ${id} missing from the Python index`).toBeDefined();
    let dot = 0;
    for (let i = 0; i < a.length; i++) dot += a[i]! * b![i]!;
    worst = Math.min(worst, dot);
  }
  expect(worst).toBeGreaterThan(0.999);
});
