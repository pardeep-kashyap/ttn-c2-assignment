/**
 * Vitest global setup: make sure the search index exists before any test runs,
 * so `npm test` works on a fresh clone (and in CI). Rebuilds only if the documents or
 * index format changed.
 */
import { buildIndex } from "../src/ingest/buildIndex.js";

export default async function setup(): Promise<void> {
  await buildIndex(false);
}
