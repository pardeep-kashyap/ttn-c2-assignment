import { END, START, StateGraph } from "@langchain/langgraph";
import { AuditLogger } from "../audit.js";
import { REFUSAL_MESSAGE } from "../constants.js";
import { KnowledgeService } from "../service.js";
import { getSettings } from "../settings.js";
import { withHeading } from "../retrieval/search.js";
import { getLlm } from "./llm.js";
import {
  fill,
  formatDocuments,
  GENERATION_USER_TEMPLATE,
  GRADE_PROMPT,
  REWRITE_PROMPT,
  SYSTEM_PROMPT,
} from "./prompts.js";
import { AgentStateAnnotation, type AgentState, type Citation } from "./state.js";

const CITATION_RE = /\[([^§\]]+?)\s*§\s*([^\]]+?)\]/g;
const GREETINGS = ["hi", "hello", "hey", "thanks", "thank you", "good morning", "good afternoon"];
const OFF_TOPIC = ["weather", "joke", "poem", "football", "stock price", "bitcoin"];
const NUMBER_RE = /\d[\d,]*(?:\.\d+)?/g;

function routeQuestion(question: string): "knowledge" | "chitchat" | "off_topic" {
  const q = question.trim().toLowerCase();
  if (q.length < 80 && GREETINGS.some((g) => q.startsWith(g) || q === g)) {
    return "chitchat";
  }
  if (OFF_TOPIC.some((term) => q.includes(term))) return "off_topic";
  return "knowledge";
}

function parseCitations(
  answer: string,
  retrieved: Record<string, unknown>[],
): Citation[] {
  const byKey = new Map<string, Record<string, unknown>>();
  const byTitleSection = new Map<string, Record<string, unknown>>();
  for (const c of retrieved) {
    byKey.set(
      `${String(c.title).trim().toLowerCase()}|${String(c.section_id).trim().toLowerCase()}`,
      c,
    );
    byTitleSection.set(
      `${String(c.title).trim().toLowerCase()}|${String(c.section_title).trim().toLowerCase()}`,
      c,
    );
  }
  const citations: Citation[] = [];
  const seen = new Set<string>();
  for (const match of answer.matchAll(CITATION_RE)) {
    const title = match[1]!.trim().toLowerCase();
    const section = match[2]!.trim().toLowerCase();
    const chunk =
      byKey.get(`${title}|${section}`) ?? byTitleSection.get(`${title}|${section}`);
    if (!chunk) continue;
    const key = `${chunk.doc_id}|${chunk.section_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    citations.push({
      doc_id: String(chunk.doc_id),
      title: String(chunk.title),
      section_id: String(chunk.section_id),
      section_title: String(chunk.section_title),
      version: String(chunk.version),
    });
  }
  return citations;
}

function pickOfflineChunk(
  chunks: Record<string, unknown>[],
  question: string,
): Record<string, unknown> {
  const nums = question.match(/\d+/g) ?? [];
  for (const c of chunks) {
    const text = String(c.text ?? "");
    if (nums.some((n) => text.includes(n))) return c;
  }
  return chunks[0]!;
}

function numbers(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(NUMBER_RE)) {
    out.add(m[0]!.replace(/,/g, "").replace(/\.$/, ""));
  }
  return out;
}

function ungroundedNumbers(
  answer: string,
  question: string,
  retrieved: Record<string, unknown>[],
): Set<string> {
  const body = answer.replace(CITATION_RE, "");
  const sourceNumbers = numbers(question);
  for (const c of retrieved) {
    for (const n of numbers(String(c.text ?? ""))) sourceNumbers.add(n);
    for (const n of numbers(String(c.title ?? ""))) sourceNumbers.add(n);
    for (const n of numbers(String(c.section_id ?? "").replace(/-/g, "."))) {
      sourceNumbers.add(n);
    }
  }
  const ansNums = numbers(body);
  const bad = new Set<string>();
  for (const n of ansNums) {
    if (!sourceNumbers.has(n)) bad.add(n);
  }
  return bad;
}

function citationsValid(
  citations: Citation[],
  retrieved: Record<string, unknown>[],
): boolean {
  const allowed = new Set(
    retrieved.map((c) => `${c.doc_id}|${c.section_id}`),
  );
  if (!citations.length) return false;
  return citations.every((c) => allowed.has(`${c.doc_id}|${c.section_id}`));
}

function refuse(_state: AgentState, reason: string): Partial<AgentState> {
  return {
    refused: true,
    refusalReason: reason,
    answer: REFUSAL_MESSAGE,
    citations: [],
  };
}

export function buildGraph(
  service: KnowledgeService = new KnowledgeService(),
  audit: AuditLogger = new AuditLogger(),
) {
  const settings = getSettings();

  const graph = new StateGraph(AgentStateAnnotation)
    .addNode("routeQuestion", (state) => ({
      route: routeQuestion(state.question),
      searchQuery: state.question,
      rewriteCount: state.rewriteCount ?? 0,
    }))
    .addNode("retrieve", async (state) => {
      const resp = await service.searchKnowledge({
        team: state.team,
        query: state.searchQuery ?? state.question,
        interface: state.interface,
        keyId: state.keyId,
        requestId: state.requestId,
      });
      const retrieved = resp.results;
      return {
        requestId: resp.request_id,
        retrieved,
        topScore: retrieved.length ? Number(retrieved[0]!.score) : 0,
      };
    })
    .addNode("grade", async (state) => {
      const chunks = state.retrieved ?? [];
      if (!chunks.length) return { relevant: false };
      if (state.topScore < settings.rerankScoreThreshold) {
        const nums = state.question.match(/\d+/g) ?? [];
        const ok = nums.length &&
          chunks
            .slice(0, 3)
            .some((c) => nums.some((n) => String(c.text ?? "").includes(n)));
        if (!ok) return { relevant: false };
      }
      if (!settings.llmEnabled) return { relevant: true };
      if (state.topScore >= settings.gradeSkipLlmAbove) return { relevant: true };
      // Show the grader each whole passage with its heading. Sections are short (~100
      // words); cutting them (previously at 400 characters) hid answers that sit late
      // in a section. The cap only guards against unusually long sections.
      const excerpts = chunks
        .slice(0, 3)
        .map((c) => `- ${withHeading(c)}`.slice(0, 2000))
        .join("\n\n");
      const llm = getLlm();
      const msg = await llm.invoke([
        {
          role: "user",
          content: fill(GRADE_PROMPT, {
            question: state.question,
            excerpts,
          }),
        },
      ]);
      const relevant = (msg.content || "")
        .trim()
        .toLowerCase()
        .replace(/^[*#]+\s*/, "")
        .startsWith("yes");
      return { relevant };
    })
    .addNode("rewrite", async (state) => {
      const count = (state.rewriteCount ?? 0) + 1;
      if (!settings.llmEnabled) return { rewriteCount: count };
      const llm = getLlm();
      const msg = await llm.invoke([
        {
          role: "user",
          content: fill(REWRITE_PROMPT, { question: state.question }),
        },
      ]);
      const rewritten = (msg.content || "").trim();
      return rewritten
        ? { rewriteCount: count, searchQuery: rewritten }
        : { rewriteCount: count };
    })
    .addNode("generate", async (state) => {
      const chunks = state.retrieved ?? [];
      if (!chunks.length) return refuse(state, "no_chunks");
      if (!settings.llmEnabled) {
        if (!state.relevant) return refuse(state, "offline_not_relevant");
        const top = pickOfflineChunk(chunks, state.question);
        const answer = `${String(top.text).slice(0, 500)} [${top.title} § ${top.section_id}]`;
        return {
          answer,
          citations: parseCitations(answer, chunks),
          refused: false,
        };
      }
      const llm = getLlm();
      const msg = await llm.invoke([
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: fill(GENERATION_USER_TEMPLATE, {
            question: state.question,
            documents: formatDocuments(chunks),
          }),
        },
      ]);
      const raw = (msg.content || "").trim();
      if (raw === "REFUSE" || raw.toUpperCase().startsWith("REFUSE")) {
        return refuse(state, "model_refuse");
      }
      return {
        answer: raw,
        citations: parseCitations(raw, chunks),
        refused: false,
      };
    })
    .addNode("verify", (state) => {
      if (state.refused) return {};
      const chunks = state.retrieved ?? [];
      const cites = state.citations ?? [];
      if (!citationsValid(cites, chunks)) return refuse(state, "invalid_citations");
      if (ungroundedNumbers(state.answer ?? "", state.question, chunks).size) {
        return refuse(state, "ungrounded_numbers");
      }
      return {};
    })
    .addNode("refuseNode", (state) => {
      const reason = state.refusalReason ?? state.route ?? "not_found";
      return refuse(state, String(reason));
    })
    .addEdge(START, "routeQuestion")
    // Each conditional edge lists its possible destinations, so the exported diagram shows
    // the real flow (without the list, LangGraph.js draws an edge to every node).
    .addConditionalEdges(
      "routeQuestion",
      (state) => (state.route === "knowledge" ? "retrieve" : "refuseNode"),
      ["retrieve", "refuseNode"],
    )
    .addEdge("retrieve", "grade")
    .addConditionalEdges(
      "grade",
      (state) => {
        if (state.relevant) return "generate";
        if ((state.rewriteCount ?? 0) < 1) return "rewrite"; // rewrite the query at most once
        return "refuseNode";
      },
      ["generate", "rewrite", "refuseNode"],
    )
    .addEdge("rewrite", "retrieve")
    .addEdge("generate", "verify")
    .addConditionalEdges("verify", (state) => (state.refused ? "refuseNode" : END), ["refuseNode", END])
    .addEdge("refuseNode", END);

  void audit;
  return graph.compile();
}

let agentSingleton: ReturnType<typeof buildGraph> | null = null;

function getAgent() {
  agentSingleton ??= buildGraph();
  return agentSingleton;
}

export function resetAgentCache(): void {
  agentSingleton = null;
}

export async function runAgent(params: {
  team: string;
  question: string;
  keyId?: string | null;
  requestId?: string | null;
  interface?: string;
}): Promise<{
  request_id: string;
  answer: string;
  citations: Citation[];
  refused: boolean;
}> {
  const started = performance.now();
  const audit = new AuditLogger();
  const requestId = params.requestId ?? audit.newRequestId();
  const agent = getAgent();
  const final = await agent.invoke({
    question: params.question,
    team: params.team,
    keyId: params.keyId ?? null,
    requestId,
    interface: params.interface ?? "api",
    rewriteCount: 0,
    retrieved: [],
    citations: [],
    refused: false,
    relevant: false,
    topScore: 0,
  });
  const refused = Boolean(final.refused);
  const outcome = refused ? "refused" : "answered";
  const docIds = (final.citations ?? []).map((c) => c.doc_id);
  audit.write({
    requestId,
    keyId: params.keyId ?? null,
    team: params.team,
    interface: params.interface ?? "api",
    tool: "ask",
    query: params.question,
    outcome,
    docIdsReturned: docIds,
    latencyMs: Math.round(performance.now() - started),
  });
  return {
    request_id: requestId,
    answer: final.answer ?? REFUSAL_MESSAGE,
    citations: final.citations ?? [],
    refused,
  };
}