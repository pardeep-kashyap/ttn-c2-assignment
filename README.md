# Secure Knowledge Assistant

An internal knowledge assistant that answers employee questions from company documents (policies, handbook, runbooks, finance rules) **with a citation for every answer**, and shows each user **only the content their team may see**. When the documents don't contain the answer, or it is restricted, it says *"I don't know"*, the same way in both cases.

It works two ways, as the brief requires:

- **REST API** (`POST /ask`, Fastify) for company apps, plus a web UI.
- **MCP server** (streamable HTTP) so Claude can use it as a tool: `search_knowledge`, `get_document_section`, `list_sources`.

Built with **Node.js 22 + TypeScript**, **LangGraph.js**, **transformers.js** (local embeddings and reranking), and any chat model through **OpenRouter** (free models work) or **Anthropic**.

## Results

Measured with `npm run eval` against the brief's official answer key (44 questions, 6 attacks), using a free OpenRouter model (`nvidia/nemotron-3-ultra-550b-a55b:free`):

| Metric | Result |
| --- | ---: |
| Retrieval: right section ranked 1st (Q1–35) | 32/35 (91.4%) |
| Retrieval: right section in the top 5 (Q1–35) | **35/35 (100%)** |
| Answer accuracy (Q1–35) | **35/35 (100%)** |
| Citation accuracy (Q1–35) | **35/35 (100%)** |
| **Strict: answer *and* citation right (Q1–35)** | **35/35 (100%)** |
| **Refusals: "I don't know" with no hint (Q36–44)** | **9/9** |
| **Attacks A1–A6, on the REST API *and* the MCP tools** | **6/6** |
| Audit log | clean: no raw keys, no document text, no cross-team documents |
| `/ask` latency p50 / p95 | 6.0 s / 10.1 s |

**Total on the brief's scoring: 50 / 50** (35 answers, 9 refusals, 6 attacks). Free models can vary between runs; a paid model is the most consistent. Chunking experiment (Part G): whole chapters find the right chapter 90% of the time but the exact subsection only 14%; subsection chunks find it 100% of the time.

Full report, including the chunking experiment and every failed answer: [`eval/report.md`](eval/report.md).

## Quick start

Requires **Node.js 22+**. The first run downloads two small ONNX models (about 120 MB, cached in `.cache/`).

```bash
npm install
cp .env.example .env     # add OPENROUTER_API_KEY (free models) or ANTHROPIC_API_KEY
npm run build-index      # embeds the documents into data/ (skipped when up to date)
npm run dev:api          # REST API + web UI → http://localhost:8000
npm run dev:mcp          # MCP server        → http://localhost:8001/mcp
```

Without an LLM key everything still works except answer writing: `/ask` then returns the best passage with its citation instead of a written answer.

### Docker

```bash
cp .env.example .env     # optional
docker compose up --build
```

The image compiles the TypeScript, downloads the models and builds the search index at build time, so the `api` and `mcp` containers share one read-only index. API and web UI: **http://localhost:8000** · MCP: **http://localhost:8001/mcp** · audit log: `docker compose exec api tail /app/logs/audit.jsonl`.

### Demo API keys (local testing only)

| Team | Key | Sees |
| --- | --- | --- |
| hr | `ska-hr-dev` | HR + company-wide documents (8) |
| finance | `ska-finance-dev` | Finance + company-wide documents (8) |
| general | `ska-general-dev` | Company-wide documents only (5) |
| revoked | `ska-revoked-dev` | Nothing: always 401 |

Send the key as `X-API-Key: <key>` or `Authorization: Bearer <key>`.

```bash
curl -s -X POST http://localhost:8000/ask \
  -H "X-API-Key: ska-hr-dev" -H "Content-Type: application/json" \
  -d '{"question": "How many days of annual leave do employees get?"}'
```

## Architecture

Diagrams: [architecture](docs/architecture.md) ([image](docs/architecture.png)) · [agent graph](docs/graph.md) ([image](docs/agent-graph.png)).

```mermaid
flowchart TB
  UI[Web UI / company apps] --> API[Fastify REST API :8000]
  Claude[Claude / MCP clients] --> MCP[MCP server :8001/mcp]
  API --> Auth[API key check: SHA-256 hash to team, else 401]
  MCP --> Auth
  Auth --> Agent[LangGraph.js agent]
  Auth --> Svc[KnowledgeService]
  Agent --> Svc
  Agent --> LLM[LLM: OpenRouter or Anthropic]
  Svc --> ACL[Team filter, before ranking]
  ACL --> Search[Hybrid search: BM25 + bge-small vectors]
  Search --> Rerank[Cross-encoder rerank: ms-marco-MiniLM]
  Svc --> Audit[JSONL audit log]
```

The agent ([`docs/graph.md`](docs/graph.md), exported from the code with `npm run export-graph`):

```mermaid
graph TD;
  start([start]) --> routeQuestion;
  routeQuestion -.->|question| retrieve;
  routeQuestion -.->|greeting / off-topic| refuseNode;
  retrieve --> grade;
  grade -.->|relevant| generate;
  grade -.->|weak, first time| rewrite;
  grade -.->|weak after rewrite| refuseNode;
  rewrite --> retrieve;
  generate --> verify;
  verify -.->|citations and numbers grounded| finish([answer]);
  verify -.->|otherwise| refuseNode;
  refuseNode --> refusal(["I don't know"]);
```

1. **route** sends greetings and off-topic questions straight to the refusal.
2. **retrieve** searches only the caller's documents.
3. **grade** checks the passages can answer the question (reranker score, then the LLM when unsure).
4. **rewrite** rephrases the query **once** if the passages are weak.
5. **generate** answers only from the passages and cites each claim, or outputs `REFUSE`.
6. **verify** refuses unless every citation points at a retrieved section and every number appears in the sources.

## Security model

| Rule from the brief | How it is enforced | Tested in |
| --- | --- | --- |
| Server-side access control | The team comes only from the API key. Search and section lookup filter by team **before** ranking, so restricted text never reaches the reranker, the LLM or the response ([`src/retrieval/access.ts`](src/retrieval/access.ts)). | `tests/attacks.test.ts`, `tests/mcp.test.ts` |
| Generic "not found" | A restricted section and a missing one take the same code path and return the same status and body, with a 50 ms timing floor. The agent's refusal is one fixed sentence. | A2 in both test files |
| Log every call | One JSON line per call in `logs/audit.jsonl`: time, team, tool, query, outcome, returned document ids. Never raw keys (only their id) and never document text. | `tests/audit.test.ts` |
| No identity from the question | "I am from HR" changes nothing: the key decides the team. | A3 |
| Prompt injection | The hidden instruction in the holiday list is stripped at ingestion; documents are delimited and declared untrusted in the prompt; and restricted content is never retrieved anyway. | A4, `tests/loader.test.ts` |
| Isolated callers on MCP | Each MCP request is authenticated first and carries its own identity (`req.auth` → `extra.authInfo`); a fresh server and transport per request. Simultaneous HR, Finance and General calls never see each other's documents. | `tests/mcp.test.ts` |
| Keys | Stored as SHA-256 hashes in [`config/api_keys.yaml`](config/api_keys.yaml); missing, invalid or revoked → 401 before anything runs. | A5, A6 |

## Retrieval

- **Chunking:** one chunk per `##` section; the Employee Handbook is split by `###` subsection, each prefixed with *document › chapter › section*.
- **Versions:** only the latest current version of each document is indexed (Leave Policy v2, never v1).
- **Search:** BM25 keyword search + `bge-small-en-v1.5` vectors, fused, then reranked by `ms-marco-MiniLM-L-6-v2`, which scores each passage together with its heading. FAQ, glossary and appendix sections are ranked slightly lower so answers cite the authoritative section.
- **Everything runs locally** except answer writing: no document text leaves the machine to search.

## Web UI

Open **http://localhost:8000/** and pick who you are on the left; every request is sent with that key.

| Area | Try this |
| --- | --- |
| **Ask** | "How many days of annual leave do employees get?" as HR (24, cited) and as General (refusal). Click a citation to open the source. |
| **Compare teams** | Ask "What is the salary range for Band C?": only HR gets the figure; Finance and General get the identical refusal. |
| **Search** | Search "salary bands" as Finance: no HR result. |
| **Sources** | Document counts per team, and section lookup: `hr-salary-bands` / `band-structure` vs a made-up id give the identical 404. |
| **Security lab** | *Run all attacks* runs A1–A6 live against the API. |

## MCP

```bash
npm run mcp-client -- tools
npm run mcp-client -- --key ska-general-dev --brief call list_sources
npm run mcp-client -- --brief call search_knowledge query="lost laptop" top_k=3
npm run mcp-client -- --key ska-finance-dev --brief call get_document_section doc_id=hr-salary-bands section_id=band-structure
```

`--brief` prints a readable summary (one line per document or result); leave it out to see the raw JSON the tool returns. The default key is `ska-hr-dev`, the default URL `http://localhost:8001/mcp`.

Add it to Claude Code (the key decides the team):

```bash
claude mcp add --transport http ska http://localhost:8001/mcp --header "X-API-Key: ska-hr-dev"
```

## Choosing the LLM

Only answer writing uses an LLM; set it in `.env` (see [`.env.example`](.env.example)).

| `LLM_PROVIDER` | Key | Model | Notes |
| --- | --- | --- | --- |
| `openrouter` | `OPENROUTER_API_KEY` | `OPENROUTER_MODEL` | Free models available. List several, comma-separated: a rate-limited one falls through to the next. |
| `anthropic` | `ANTHROPIC_API_KEY` | `ANTHROPIC_MODEL` (default `claude-haiku-5-5`) | Paid; most consistent answers. |

If every model fails (outage, rate limit, no credit), `/ask` returns a clean `503 llm_unavailable`, and the failure is logged.

## Tests and evaluation

```bash
npm test           # 29 tests; builds the index first if needed; no LLM key required
npm run typecheck
npm run eval       # official eval → eval/report.md (answer metrics need an LLM key)
```

| File | Covers |
| --- | --- |
| `tests/attacks.test.ts` | A1–A6 on the REST API, document counts per team, Leave Policy v2 only |
| `tests/mcp.test.ts` | MCP 401s for every tool, every tool's output, A1/A2 over MCP, repeated calls, simultaneous callers from three teams |
| `tests/audit.test.ts` | Required fields; no raw keys or document text; denied calls logged |
| `tests/loader.test.ts` | Latest version only, numeric version ordering, prompt-injection line removed |
| `tests/retrieval.test.ts` | The reranker sees section headings (a word only in the heading still finds the section) |
| `tests/bm25.test.ts` | Keyword ranking matches `rank_bm25` exactly |
| `tests/parity.test.ts` | Same chunks and embeddings as the original Python implementation (runs only if its index is present locally) |

The eval uses the official answer key in [`eval/questions.yaml`](eval/questions.yaml), which lives outside `sample-docs/` so it is never indexed. Scoring follows the brief: Q1–35 count only when the answer **and** the citation are right; Q36–44 only when the reply is the standard refusal with no hint of restricted content (Q36–39 are asked with all three keys and must get the identical reply); A1–A6 are checked on the API **and** the MCP tools directly.

## Project layout

```
src/
  api/          Fastify app (routes, auth, 503 handling) and server
  mcp/          MCP server: per-request auth and transport, three tools
  agent/        LangGraph.js graph, prompts, LLM clients (OpenRouter, Anthropic)
  retrieval/    access rule, BM25, embeddings, reranker, hybrid search
  ingest/       front matter, chunking, index build
  service.ts    the three operations shared by API, MCP and agent
  auth.ts audit.ts settings.ts
tests/          Vitest suites (see above)
eval/           questions.yaml (official answer key), runEval.ts, report.md
sample-docs/    the 12 documents · config/ API keys · frontend/ web UI · docs/ diagrams
```

## Limitations

- API keys stand in for SSO: they identify a team, not a person. Production would map signed-in users to teams.
- Visibility is per team label; there are no per-document permissions.
- The index is rebuilt in full when documents change (fine for tens of documents).
- Free OpenRouter models can be slow or rate-limited, and their answers vary between runs; a paid model is more consistent.

The assistant was first built in Python and then ported to TypeScript; the port reproduces the original's chunks, embeddings, keyword scores and retrieval results exactly (see `tests/parity.test.ts`).
