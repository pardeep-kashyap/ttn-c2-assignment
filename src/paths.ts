import path from "node:path";
import { fileURLToPath } from "node:url";

const srcDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Project root: holds sample-docs/, config/, frontend/, eval/, data/ and logs/.
 * Resolves correctly both from src/ (tsx, tests) and from dist/ (compiled build).
 */
export const ROOT = path.resolve(srcDir, "..");
