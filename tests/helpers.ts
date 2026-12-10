import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../src/paths.js";

export const HR_KEY = "ska-hr-dev";
export const FINANCE_KEY = "ska-finance-dev";
export const GENERAL_KEY = "ska-general-dev";
export const REVOKED_KEY = "ska-revoked-dev";
export const INVALID_KEY = "ska-not-a-real-key";

/** The search index (built by tests/globalSetup.ts). */
export const DATA_DIR = path.join(ROOT, "data");

export function authHeaders(key: string): Record<string, string> {
  return { "x-api-key": key };
}

export function readAuditLines(auditPath: string): Record<string, unknown>[] {
  if (!fs.existsSync(auditPath)) return [];
  return fs
    .readFileSync(auditPath, "utf8")
    .split(/\r?\n/)
    .filter((ln) => ln.trim())
    .map((ln) => JSON.parse(ln) as Record<string, unknown>);
}

/** Point the app at the JS index and a temporary log folder, with no LLM key (offline agent). */
export function configureTestEnv(tmpLogDir: string): void {
  process.env.SKA_LOG_DIR = tmpLogDir;
  process.env.SKA_DATA_DIR = DATA_DIR;
  process.env.SKA_DOCS_DIR = path.join(ROOT, "sample-docs");
  process.env.SKA_API_KEYS_FILE = path.join(ROOT, "config", "api_keys.yaml");
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
}
