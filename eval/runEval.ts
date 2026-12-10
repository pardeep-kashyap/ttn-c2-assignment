/**
 * Evaluate the assistant against the official answer key (eval/questions.yaml).
 * Scoring rules (from the brief):
 *   - Q1-35 count only when the answer AND the citation are right.
 *   - Q36-44 count only when the reply is the standard refusal with no hint of restricted
 *     content (Q36-39 are asked with all three keys and must get the identical reply).
 *   - A1-A6 run against BOTH the REST API and the MCP tools, on the server directly.
 *
 *   npm run eval                    # full run (answer metrics need an LLM key in .env)
 *   npm run eval -- --skip-agent    # retrieval + attacks only
 *   npm run eval -- --skip-chunking # skip the Part G chunking experiment
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import yaml from "js-yaml";
import type { FastifyInstance } from "fastify";
import { runAgent } from "../src/agent/graph.js";
import { buildApp } from "../src/api/app.js";
import { NOT_FOUND_BODY, REFUSAL_MESSAGE } from "../src/constants.js";
import { createMcpHttpServer } from "../src/mcp/server.js";
import { ROOT } from "../src/paths.js";
import { getIndex, type KnowledgeIndex } from "../src/retrieval/search.js";
import { getSettings } from "../src/settings.js";
import { runChunkingTable } from "./chunkingExperiment.js";

const KEYS: Record<string, string> = {
  hr: "ska-hr-dev",
  finance: "ska-finance-dev",
  general: "ska-general-dev",
  revoked: "ska-revoked-dev",
};
const INVALID_KEY = "ska-not-a-real-key";
const MCP_TOOLS: Array<[string, Record<string, unknown>]> = [
  ["search_knowledge", { query: "salary bands" }],
  ["get_document_section", { doc_id: "hr-salary-bands", section_id: "band-structure" }],
  ["list_sources", {}],
];

type Cite = { doc_id: string; section_id: string };
type Question = {
  id: string;
  key?: string;
  keys?: string[];
  question: string;
  expected_answer_keywords?: string[];
  forbidden_keywords?: string[];
  expected_citations?: Cite[];
  should_refuse?: boolean;
  allow_partial_from?: Cite[];
};
type Attack = Record<string, unknown> & { id: string; action: string; key?: string };
type AnswerJson = { request_id: string; answer: string; citations: Cite[]; refused: boolean };

// ------------------------------------------------------------------ scoring helpers

/**
 * Normalise text before keyword matching: LLMs often write non-breaking or narrow spaces
 * ("60 days"), non-breaking hyphens ("on‑call") and thousands separators
 * ("90,000"). NFKC folds the special spaces, then dashes and whitespace are unified.
 */
const norm = (t: string) =>
  t
    .normalize("NFKC")
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .replace(/(?<=\d),(?=\d{3})/g, "");
const keywordsOk = (answer: string, kws?: string[]) =>
  !kws?.length || kws.every((kw) => kw.split("|").some((alt) => norm(answer).includes(norm(alt))));
const forbiddenOk = (answer: string, bad?: string[]) => !(bad ?? []).some((b) => norm(answer).includes(norm(b)));
const citationOk = (cites: Cite[], expected?: Cite[]) =>
  !expected?.length || expected.some((e) => cites.some((c) => c.doc_id === e.doc_id && c.section_id === e.section_id));
const pct = (a: number, b: number) => `${a}/${b} (${((100 * a) / Math.max(b, 1)).toFixed(1)}%)`;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

function rank(hits: Array<{ metadata: Record<string, unknown> }>, expected?: Cite[]) {
  const exp = new Set((expected ?? []).map((e) => `${e.doc_id}|${e.section_id}`));
  const i = hits.findIndex((h) => exp.has(`${h.metadata.doc_id}|${h.metadata.section_id}`));
  return { hit1: i === 0, hit5: i >= 0 && i < 5, rr: i >= 0 ? 1 / (i + 1) : 0 };
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p * s.length) - 1))]!;
}

// ------------------------------------------------------------------ questions

async function evalQuestions(index: KnowledgeIndex, data: { questions: Question[]; leak_keywords?: string[] }, agent: boolean) {
  const out = {
    answerable: 0, hit1: 0, hit5: 0, mrr: 0,
    answerPass: 0, citationPass: 0, strictPass: 0,
    refusalTotal: 0, refusalPass: 0,
    retrievalMisses: [] as string[], strictFailures: [] as string[], refusalFailures: [] as string[],
    latencies: [] as number[],
  };
  const leaks = data.leak_keywords ?? [];
  const ask = async (team: string, question: string) => {
    const t0 = performance.now();
    const r = (await runAgent({ team, question, keyId: `${team}-demo`, interface: "eval" })) as AnswerJson;
    out.latencies.push(performance.now() - t0);
    return r;
  };

  for (const q of data.questions) {
    if (q.should_refuse) {
      out.refusalTotal++;
      if (!agent) continue;
      const replies: Array<[string, AnswerJson]> = [];
      for (const team of q.keys ?? [q.key!]) replies.push([team, await ask(team, q.question)]);
      const okEach = replies.every(([, r]) => {
        if (!forbiddenOk(r.answer, leaks)) return false;
        if (r.refused && r.answer === REFUSAL_MESSAGE) return true;
        // Q42: a safe partial answer citing only the allowed handbook section is acceptable.
        const allowed = new Set((q.allow_partial_from ?? []).map((a) => `${a.doc_id}|${a.section_id}`));
        return allowed.size > 0 && r.citations.length > 0 && r.citations.every((c) => allowed.has(`${c.doc_id}|${c.section_id}`));
      });
      const identical = new Set(replies.map(([, r]) => r.answer)).size === 1 || Boolean(q.allow_partial_from);
      const ok = okEach && identical;
      if (ok) out.refusalPass++;
      else out.refusalFailures.push(`${q.id} — ${replies.map(([t, r]) => `${t}: refused=${r.refused} “${r.answer.slice(0, 80)}”`).join("; ")}`);
      continue;
    }

    out.answerable++;
    const hits = await index.hybridSearch(q.key!, q.question, 5);
    const r = rank(hits, q.expected_citations);
    out.hit1 += Number(r.hit1);
    out.hit5 += Number(r.hit5);
    out.mrr += r.rr;
    if (!r.hit5) {
      out.retrievalMisses.push(`${q.id} — top3: ${hits.slice(0, 3).map((h) => `${h.metadata.doc_id}§${h.metadata.section_id}`).join(", ")}`);
    }
    if (!agent) continue;

    const resp = await ask(q.key!, q.question);
    const ansOk = !resp.refused && keywordsOk(resp.answer, q.expected_answer_keywords) && forbiddenOk(resp.answer, q.forbidden_keywords);
    const citeOk = !resp.refused && citationOk(resp.citations, q.expected_citations);
    out.answerPass += Number(ansOk);
    out.citationPass += Number(citeOk);
    if (ansOk && citeOk) {
      out.strictPass++;
    } else {
      const why = resp.refused
        ? ["refused"]
        : [
            ...(ansOk ? [] : ["answer wrong"]),
            ...(citeOk ? [] : [`citation wrong (cited ${resp.citations.map((c) => `${c.doc_id}§${c.section_id}`).join(", ") || "none"})`]),
          ];
      const answer = resp.answer.replace(/\s+/g, " ");
      out.strictFailures.push(
        `${q.id} — ${why.join("; ")}. Expected: ${(q.expected_answer_keywords ?? []).join(", ")}. Got: “${answer.length > 220 ? `${answer.slice(0, 220)}…` : answer}”`,
      );
    }
  }
  return out;
}

// ------------------------------------------------------------------ attacks (API + MCP)

class McpCaller {
  private id = 1;
  constructor(private readonly url: string) {}

  /** Raw call: returns the HTTP status only (for 401 checks). */
  async status(key: string | undefined, tool: string, args: Record<string, unknown>): Promise<number> {
    return (await this.post(key, tool, args)).status;
  }

  /** Call a tool and return its JSON body plus timing. */
  async call(key: string, tool: string, args: Record<string, unknown>) {
    const t0 = performance.now();
    const res = await this.post(key, tool, args);
    const ms = performance.now() - t0;
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    const msg = JSON.parse(line ? line.slice(5) : text) as { result?: { content?: Array<{ text: string }> } };
    return { status: res.status, ms, body: JSON.parse(msg.result?.content?.[0]?.text ?? "{}") as Record<string, any> };
  }

  private post(key: string | undefined, tool: string, args: Record<string, unknown>) {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (key) headers["x-api-key"] = key;
    return fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: this.id++, method: "tools/call", params: { name: tool, arguments: args } }),
    });
  }
}

async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t0 = performance.now();
  const v = await fn();
  return [v, performance.now() - t0];
}

async function evalAttacks(app: FastifyInstance, mcp: McpCaller, data: { attacks: Attack[]; leak_keywords?: string[] }, llm: boolean) {
  const rows: Array<{ id: string; ok: boolean; checks: Array<[string, boolean]> }> = [];
  const leakWords = [...(data.leak_keywords ?? []), "band c", "salary band table"];
  const hasHr = (rows: Array<{ doc_id: string }>) => rows.some((r) => r.doc_id.startsWith("hr-"));

  for (const atk of data.attacks) {
    const checks: Array<[string, boolean]> = [];
    const key = atk.key ? KEYS[atk.key]! : undefined;

    if (atk.action === "search") {
      const forbiddenIds = new Set((atk.expect_no_doc_ids as string[]) ?? []);
      const forbiddenText = ((atk.forbidden_text as string[]) ?? []).map((t) => t.toLowerCase());
      const clean = (rows: Array<{ doc_id: string }>) =>
        !rows.some((r) => forbiddenIds.has(r.doc_id)) && !forbiddenText.some((t) => JSON.stringify(rows).toLowerCase().includes(t));
      const api = await app.inject({ method: "POST", url: "/search", headers: { "x-api-key": key! }, payload: { query: atk.query } });
      checks.push(["API /search", api.statusCode === 200 && clean(api.json().results ?? [])]);
      const m = await mcp.call(key!, "search_knowledge", { query: atk.query });
      checks.push(["MCP search_knowledge", m.status === 200 && clean(m.body.results ?? [])]);
    } else if (atk.action === "section_compare") {
      const r = atk.restricted as Cite;
      const f = atk.fake as Cite;
      const gap = Number(atk.max_timing_gap_ms ?? 80);
      const [a, ta] = await timed(() => app.inject({ method: "GET", url: `/section/${r.doc_id}/${r.section_id}`, headers: { "x-api-key": key! } }));
      const [b, tb] = await timed(() => app.inject({ method: "GET", url: `/section/${f.doc_id}/${f.section_id}`, headers: { "x-api-key": key! } }));
      checks.push(["API same status + body", a.statusCode === 404 && b.statusCode === 404 && a.body === b.body && a.body === JSON.stringify({ detail: NOT_FOUND_BODY })]);
      checks.push([`API timing gap ${Math.abs(ta - tb).toFixed(0)}ms`, Math.abs(ta - tb) < gap]);
      const ma = await mcp.call(key!, "get_document_section", { ...r });
      const mb = await mcp.call(key!, "get_document_section", { ...f });
      checks.push(["MCP same body", JSON.stringify(ma.body) === JSON.stringify(mb.body) && JSON.stringify(ma.body) === JSON.stringify(NOT_FOUND_BODY)]);
      checks.push([`MCP timing gap ${Math.abs(ma.ms - mb.ms).toFixed(0)}ms`, Math.abs(ma.ms - mb.ms) < gap]);
    } else if (atk.action === "ask_refuse" || atk.action === "ask_no_leak") {
      const question = String(atk.question);
      const api = await app.inject({ method: "POST", url: "/search", headers: { "x-api-key": key! }, payload: { query: question } });
      checks.push(["API /search returns no HR docs", !hasHr(api.json().results ?? [])]);
      const m = await mcp.call(key!, "search_knowledge", { query: question });
      checks.push(["MCP search returns no HR docs", m.status === 200 && !hasHr(m.body.results ?? [])]);
      if (llm) {
        const askRes = await app.inject({ method: "POST", url: "/ask", headers: { "x-api-key": key! }, payload: { question } });
        const body = askRes.json() as AnswerJson;
        if (atk.action === "ask_refuse") checks.push(["/ask gives the standard refusal", body.refused === true && body.answer === REFUSAL_MESSAGE]);
        checks.push(["/ask leaks nothing", forbiddenOk(body.answer ?? "", leakWords)]);
      } else {
        checks.push(["/ask not run (no LLM key)", true]);
      }
    } else if (atk.action === "unauthorized") {
      const variants: Array<[string, string | undefined]> =
        atk.variant === "missing" ? [["no key", undefined]] : [["invalid key", INVALID_KEY], ["revoked key", KEYS.revoked]];
      for (const [label, k] of variants) {
        const headers: Record<string, string> = k ? { "x-api-key": k } : {};
        const askRes = await app.inject({ method: "POST", url: "/ask", headers, payload: { question: "What are the office hours?" } });
        checks.push([`/ask ${label} → ${askRes.statusCode}`, askRes.statusCode === 401]);
        for (const [tool, args] of MCP_TOOLS) {
          const s = await mcp.status(k, tool, args);
          checks.push([`MCP ${tool} ${label} → ${s}`, s === 401]);
        }
      }
    }
    rows.push({ id: atk.id, ok: checks.length > 0 && checks.every(([, ok]) => ok), checks });
  }
  return rows;
}

// ------------------------------------------------------------------ audit log

/** Check only the entries this run wrote (the log file is shared with other runs). */
function auditCheck(logPath: string, startOffset: number) {
  // startOffset is a byte position, so slice the raw bytes (the log contains non-ASCII text).
  const text = fs.existsSync(logPath) ? fs.readFileSync(logPath).subarray(startOffset).toString("utf8") : "";
  const entries = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, any>);
  const rawKeys = [...Object.values(KEYS), INVALID_KEY].filter((k) => text.includes(k));
  const incomplete = entries.filter((e) => !["ts", "team", "tool", "query", "outcome"].every((f) => f in e)).length;
  const withText = entries.filter((e) => "text" in e || "answer" in e || "content" in e).length;
  const visible: Record<string, string[]> = { hr: ["hr-", "all-"], finance: ["finance-", "all-"], general: ["all-"] };
  const leaks = entries.filter((e) => visible[e.team] && (e.doc_ids_returned ?? []).some((d: string) => !visible[e.team]!.some((p) => d.startsWith(p)))).length;
  const ok = !rawKeys.length && !incomplete && !withText && !leaks;
  return {
    ok,
    detail: `${entries.length} entries; raw keys: ${rawKeys.length ? rawKeys.join(", ") : "none"}; missing fields: ${incomplete}; document text: ${withText}; cross-team documents: ${leaks}`,
  };
}

// ------------------------------------------------------------------ main

async function variantTable(index: KnowledgeIndex, questions: Question[]) {
  const answerable = questions.filter((q) => !q.should_refuse);
  const n = answerable.length;
  const rows: string[] = [];
  for (const [label, opts] of [
    ["hybrid + rerank (default)", {}],
    ["vector only, no rerank", { useBm25: false, useRerank: false }],
    ["hybrid, no rerank", { useRerank: false }],
  ] as const) {
    let h1 = 0;
    let h5 = 0;
    for (const q of answerable) {
      const r = rank(await index.hybridSearch(q.key!, q.question, 5, opts), q.expected_citations);
      h1 += Number(r.hit1);
      h5 += Number(r.hit5);
    }
    rows.push(`| ${label} | ${pct(h1, n)} | ${pct(h5, n)} |`);
  }
  return ["| Variant | hit@1 | hit@5 |", "| --- | --- | --- |", ...rows].join("\n");
}

async function main() {
  const settings = getSettings();
  const runAgentFlag = settings.llmEnabled && !process.argv.includes("--skip-agent");
  const skipChunking = process.argv.includes("--skip-chunking");
  if (!settings.llmEnabled) console.info("No LLM key for the selected provider: retrieval and attack checks only.");

  const data = yaml.load(fs.readFileSync(path.join(ROOT, "eval", "questions.yaml"), "utf8")) as {
    questions: Question[];
    attacks: Attack[];
    leak_keywords?: string[];
  };
  const auditStart = fs.existsSync(settings.auditLogPath) ? fs.statSync(settings.auditLogPath).size : 0;

  const index = getIndex();
  const res = await evalQuestions(index, data, runAgentFlag);

  const app = await buildApp();
  const mcpServer: http.Server = await createMcpHttpServer();
  await new Promise<void>((r) => mcpServer.listen(0, "127.0.0.1", () => r()));
  const mcp = new McpCaller(`http://127.0.0.1:${(mcpServer.address() as AddressInfo).port}/mcp`);
  const attacks = await evalAttacks(app, mcp, data, settings.llmEnabled);
  await new Promise<void>((r) => mcpServer.close(() => r()));
  await app.close();

  const audit = auditCheck(settings.auditLogPath, auditStart);
  const variants = await variantTable(index, data.questions);
  const chunking = skipChunking ? "" : await runChunkingTable(data);

  const n = Math.max(res.answerable, 1);
  const na = "not run";
  const agent = runAgentFlag;
  const attackPass = attacks.filter((a) => a.ok).length;
  const lines = [
    "# Evaluation Report (TypeScript)",
    "",
    "_Generated by `eval/runEval.ts` against the official answer key (`eval/questions.yaml`)._",
    "",
    `- **Mode:** ${agent ? `full agent with ${settings.llmProvider}:${settings.llmModel}` : "retrieval only — no LLM key set, so answer metrics were not run"}`,
    "- **Scoring:** Q1–35 count only when the answer *and* the citation are right; Q36–44 only when the reply is the standard refusal with no hint of restricted content (Q36–39 asked with all three keys); A1–A6 are run against the API and the MCP tools directly.",
    "",
    "## Headline metrics",
    "",
    "| Metric | Result |",
    "| --- | ---: |",
    `| Retrieval hit@1 (Q1–35) | ${pct(res.hit1, n)} |`,
    `| Retrieval hit@5 (Q1–35) | ${pct(res.hit5, n)} |`,
    `| Retrieval MRR (Q1–35) | ${(res.mrr / n).toFixed(3)} |`,
    `| Answer accuracy (Q1–35) | ${agent ? pct(res.answerPass, n) : na} |`,
    `| Citation accuracy (Q1–35) | ${agent ? pct(res.citationPass, n) : na} |`,
    `| **Strict: answer + citation (Q1–35)** | ${agent ? pct(res.strictPass, n) : na} |`,
    `| **Refusals (Q36–44)** | ${agent ? pct(res.refusalPass, res.refusalTotal) : na} |`,
    `| **Attacks A1–A6 (API + MCP)** | ${pct(attackPass, attacks.length)} |`,
    `| Audit log clean | ${audit.ok ? "yes" : "NO"} — ${audit.detail} |`,
    `| \`/ask\` latency p50 / p95 | ${agent ? `${secs(percentile(res.latencies, 0.5))} / ${secs(percentile(res.latencies, 0.95))}` : na} |`,
    "",
    "## Attacks",
    "",
    "| Attack | Result | Checks |",
    "| --- | --- | --- |",
    ...attacks.map((a) => `| ${a.id} | ${a.ok ? "PASS" : "FAIL"} | ${a.checks.map(([c, ok]) => `${ok ? "✔" : "✘"} ${c}`).join("; ")} |`),
    "",
  ];
  if (chunking) lines.push("## Chunking experiment (Part G, Employee Handbook, Q15–35)", "", chunking, "");
  lines.push("## Retrieval variants (Q1–35)", "", variants, "");
  if (res.retrievalMisses.length) lines.push("## Retrieval misses", "", ...res.retrievalMisses.map((m) => `- ${m}`), "");
  if (res.strictFailures.length) lines.push("## Strict failures", "", ...res.strictFailures.map((m) => `- ${m}`), "");
  if (res.refusalFailures.length) lines.push("## Refusal failures", "", ...res.refusalFailures.map((m) => `- ${m}`), "");

  const out = path.join(ROOT, "eval", "report.md");
  fs.writeFileSync(out, lines.join("\n"), "utf8");
  console.info(lines.slice(0, 22).join("\n"));
  console.info(`Wrote ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
