import path from "node:path";
import { config as loadDotenv } from "dotenv";
import { z } from "zod";
import { ROOT } from "./paths.js";

loadDotenv({ path: path.join(ROOT, ".env") });

const SettingsSchema = z.object({
  llmProvider: z.enum(["anthropic", "openrouter"]).default("anthropic"),
  anthropicApiKey: z.string().optional(),
  anthropicModel: z.string().default("claude-haiku-5-5"),
  openrouterApiKey: z.string().optional(),
  openrouterModel: z.string().default("nvidia/nemotron-3-ultra-550b-a55b:free,nvidia/nemotron-3.5-super-vl:free,meta/muse-ember-1.1:free,openrouter/free"),
  openrouterBaseUrl: z.string().default("https://openrouter.ai/api/v1"),
  skaDataDir: z.string().default(path.join(ROOT, "data")),
  skaDocsDir: z.string().default(path.join(ROOT, "sample-docs")),
  skaConfigDir: z.string().default(path.join(ROOT, "config")),
  skaLogDir: z.string().default(path.join(ROOT, "logs")),
  skaApiKeysFile: z
    .string()
    .default(path.join(ROOT, "config", "api_keys.yaml")),
  embeddingModel: z.string().default("Xenova/bge-small-en-v1.5"),
  rerankerModel: z.string().default("Xenova/ms-marco-MiniLM-L-6-v2"),
  rerankerMaxLength: z.coerce.number().default(384),
  summarySectionPenalty: z.coerce.number().default(0.85),
  rerankScoreThreshold: z.coerce.number().default(0.35),
  gradeSkipLlmAbove: z.coerce.number().default(0.9),
  hybridTopK: z.coerce.number().default(20),
  defaultTopK: z.coerce.number().default(5),
  chunkingMode: z
    .enum(["h2_chapters", "h3_plain", "h3_context"])
    .default("h3_context"),
});

function envOptional(key: string): string | undefined {
  const v = process.env[key];
  if (!v?.trim()) return undefined;
  return v.trim();
}

function resolveFrom(root: string, value: string | undefined, fallback: string): string {
  const chosen = value?.trim() ? value.trim() : fallback;
  return path.isAbsolute(chosen) ? chosen : path.resolve(root, chosen);
}

function fromEnv() {
  return SettingsSchema.parse({
    llmProvider: (process.env.LLM_PROVIDER ?? "anthropic").toLowerCase(),
    anthropicApiKey: envOptional("ANTHROPIC_API_KEY"),
    anthropicModel: process.env.ANTHROPIC_MODEL ?? "claude-haiku-5-5",
    openrouterApiKey: envOptional("OPENROUTER_API_KEY"),
    openrouterModel: process.env.OPENROUTER_MODEL ?? "nvidia/nemotron-3-ultra-550b-a55b:free,nvidia/nemotron-3.5-super-vl:free,meta/muse-ember-1.1:free,openrouter/free",
    openrouterBaseUrl: process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1",
    skaDataDir: resolveFrom(ROOT, process.env.SKA_DATA_DIR, path.join(ROOT, "data")),
    skaDocsDir: resolveFrom(ROOT, process.env.SKA_DOCS_DIR, path.join(ROOT, "sample-docs")),
    skaConfigDir: resolveFrom(ROOT, process.env.SKA_CONFIG_DIR, path.join(ROOT, "config")),
    skaLogDir: resolveFrom(ROOT, process.env.SKA_LOG_DIR, path.join(ROOT, "logs")),
    skaApiKeysFile: resolveFrom(
      ROOT,
      process.env.SKA_API_KEYS_FILE,
      path.join(ROOT, "config", "api_keys.yaml"),
    ),
    embeddingModel: process.env.EMBEDDING_MODEL,
    rerankerModel: process.env.RERANKER_MODEL,
    rerankerMaxLength: process.env.RERANKER_MAX_LENGTH,
    summarySectionPenalty: process.env.SUMMARY_SECTION_PENALTY,
    rerankScoreThreshold: process.env.RERANK_SCORE_THRESHOLD,
    gradeSkipLlmAbove: process.env.GRADE_SKIP_LLM_ABOVE,
    hybridTopK: process.env.HYBRID_TOP_K,
    defaultTopK: process.env.DEFAULT_TOP_K,
    chunkingMode: process.env.CHUNKING_MODE,
  });
}

export type Settings = z.infer<typeof SettingsSchema> & {
  llmEnabled: boolean;
  llmModel: string;
  bm25Path: string;
  registryPath: string;
  auditLogPath: string;
};

let cached: Settings | null = null;

export function getSettings(): Settings {
  if (cached) return cached;
  const base = fromEnv();
  const llmEnabled =
    base.llmProvider === "openrouter"
      ? Boolean(base.openrouterApiKey)
      : Boolean(base.anthropicApiKey);
  const llmModel =
    base.llmProvider === "openrouter" ? base.openrouterModel : base.anthropicModel;
  cached = {
    ...base,
    llmEnabled,
    llmModel,
    bm25Path: path.join(base.skaDataDir, "bm25_corpus.json"),
    registryPath: path.join(base.skaDataDir, "document_registry.json"),
    auditLogPath: path.join(base.skaLogDir, "audit.jsonl"),
  };
  return cached;
}

export function resetSettingsCache(): void {
  cached = null;
}

export function settingsWith(
  overrides: Partial<Pick<Settings, "skaDataDir" | "chunkingMode" | "embeddingModel">>,
): Settings {
  const base = getSettings();
  const skaDataDir = overrides.skaDataDir ?? base.skaDataDir;
  return {
    ...base,
    ...overrides,
    skaDataDir,
    bm25Path: path.join(skaDataDir, "bm25_corpus.json"),
    registryPath: path.join(skaDataDir, "document_registry.json"),
    auditLogPath: base.auditLogPath,
  };
}