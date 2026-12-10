/**
 * Part G: compare chunk sizes on handbook questions Q15–Q35.
 * Builds three indexes under data/chunking-<mode>. Slow on first run.
 */
import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { buildIndex } from "../src/ingest/buildIndex.js";
import { ROOT } from "../src/paths.js";
import { KnowledgeIndex } from "../src/retrieval/search.js";
import { settingsWith } from "../src/settings.js";

const MODES = [
  ["`##` chapters (~450 words)", "h2_chapters"],
  ["`###` subsections (~100 words), no header", "h3_plain"],
  ["`###` subsections + contextual header (production)", "h3_context"],
] as const;

function chapterOf(docId: string, sectionId: string): [string, string] {
  if (docId === "all-employee-handbook") return [docId, sectionId.split("-", 1)[0]!];
  return [docId, sectionId];
}

function qnum(qid: string): number {
  return Number.parseInt(qid.slice(1), 10);
}

export async function runChunkingTable(data: {
  questions: Array<Record<string, unknown>>;
}): Promise<string> {
  const subset = data.questions.filter((q) => {
    const n = qnum(String(q.id));
    return n >= 15 && n <= 35 && !q.should_refuse;
  });
  const n = subset.length;
  const rows: string[] = [];

  for (const [label, mode] of MODES) {
    const dir = path.join(ROOT, "data", `chunking-${mode}`);
    const settings = settingsWith({ skaDataDir: dir, chunkingMode: mode });
    await buildIndex(false, settings);
    const index = new KnowledgeIndex(settings);
    let chapter5 = 0;
    let exact5 = 0;
    let exact1 = 0;
    for (const q of subset) {
      const expected = (q.expected_citations as Array<{ doc_id: string; section_id: string }>) ?? [];
      const expExact = new Set(expected.map((e) => `${e.doc_id}|${e.section_id}`));
      const expChapter = new Set(expected.map((e) => chapterOf(e.doc_id, e.section_id).join("|")));
      const hits = await index.hybridSearch(String(q.key), String(q.question), 5);
      const got = hits.map((h) => [String(h.metadata.doc_id), String(h.metadata.section_id)] as const);
      if (got.some((g) => expChapter.has(chapterOf(g[0], g[1]).join("|")))) chapter5++;
      if (got.some((g) => expExact.has(`${g[0]}|${g[1]}`))) exact5++;
      if (got[0] && expExact.has(`${got[0][0]}|${got[0][1]}`)) exact1++;
    }
    const pct = (a: number) => `${a}/${n} (${Math.round((100 * a) / Math.max(n, 1))}%)`;
    rows.push(`| ${label} | ${pct(chapter5)} | ${pct(exact5)} | ${pct(exact1)} |`);
  }

  return (
    "| Chunking | Right chapter in top 5 | Exact subsection in top 5 | Exact subsection at rank 1 |\n" +
    "| --- | --- | --- | --- |\n" +
    rows.join("\n")
  );
}

const isDirect =
  process.argv[1] !== undefined && process.argv[1].includes("chunkingExperiment");

if (isDirect) {
  const data = yaml.load(fs.readFileSync(path.join(ROOT, "eval", "questions.yaml"), "utf8")) as {
    questions: Array<Record<string, unknown>>;
  };
  const md = await runChunkingTable(data);
  console.log(md);
}