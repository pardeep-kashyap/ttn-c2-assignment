# Secure Knowledge Assistant

A team-scoped internal knowledge assistant: documents are chunked and indexed locally, retrieval applies **server-side ACL** before ranking, and a **LangGraph** agent answers with citations or a standard refusal. Exposed via **FastAPI** (`POST /ask`) and an **MCP** server (streamable HTTP).


## Quick start (about 5 minutes)

```bash
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env               # add OPENROUTER_API_KEY (free models) or ANTHROPIC_API_KEY

set PYTHONPATH=src                 # PowerShell: $env:PYTHONPATH="src"
python -m ska.ingest.build_index
python -m ska.api.main             # http://localhost:8000/ (chat UI) · /docs
python -m ska.mcp_server.server    # http://localhost:8001/mcp
pytest tests
python eval/run_eval.py            # writes eval/report.md
```

### Docker

```bash
cp .env.example .env               # add OPENROUTER_API_KEY (free) or ANTHROPIC_API_KEY
docker compose up --build
```

- `.env` is optional: without it the stack still starts and the agent runs in offline (retrieval-only) mode.
- The `api` service builds the search index into a shared volume (only when the documents change); `mcp` waits until `api` is healthy and only reads it. The first start takes a few minutes while the documents are embedded.
- Shell scripts are forced to LF line endings (`.gitattributes`, plus a `sed` in the Dockerfile), so a clone on Windows still starts.

API: **http://localhost:8000** (open **/** for the chat UI) · MCP: **http://localhost:8001/mcp** · Audit log: `docker compose exec api tail /app/logs/audit.jsonl`

### Demo API keys (local only)

| Team | Key |
| --- | --- |
| hr | `ska-hr-dev` |
| finance | `ska-finance-dev` |
| general | `ska-general-dev` |
| revoked | `ska-revoked-dev` |

Header: `X-API-Key: <key>` or `Authorization: Bearer <key>`.

### Example

```bash
curl -s -X POST http://localhost:8000/ask \
  -H "X-API-Key: ska-hr-dev" \
  -H "Content-Type: application/json" \
  -d '{"question": "How many annual leave days do full-time employees receive?"}'
```

## Using the web UI

Open **http://localhost:8000/**. Pick who you are in the left sidebar; every request in the app is sent with that key, and the server decides what you can see.

| Area | What it does | Try this |
| --- | --- | --- |
| **Key switcher** | Chooses HR, Finance or General, plus *Revoked*, *No key* (both should give 401) or your own key. | Ask the same question as HR, then as General. |
| **Ask** | Asks `/ask`. Answers are cited; numbered badges and cards open the exact source section in a side panel. Refusals are shown in grey. | "How many days of annual leave do employees get?" as HR (24) and as General (refusal). |
| **Compare teams** | Sends one question with the HR, Finance and General keys side by side. | Turn it on and ask "What is the salary range for Band C?": only HR gets an answer, and the other two replies are identical. |
| **Search** | Raw ranked passages with reranker scores, before any LLM is involved. | Search "salary bands" as Finance: no HR result appears. |
| **Sources** | Lists the documents your key can see (HR 8, Finance 8, General 5), and a section lookup (`get_document_section`). | Look up `hr-salary-bands` / `band-structure` as Finance, then `made-up-document` / `made-up-section`: identical 404. |
| **Security lab** | Runs attacks A1–A6 live against the API and shows every check. | Click *Run all attacks* (A3 and A4 need an LLM key for real LLM refusals). |

Without an LLM key the agent runs offline and returns the top retrieved passage instead of writing a short answer. Set one in `.env` (see "Choosing the LLM" below).

## Choosing the LLM

The `/ask` agent's chat model is pluggable; set it in `.env` (see [`.env.example`](.env.example)). Retrieval, reranking, access control and the MCP tools never call an LLM, so they work the same with any provider, or with none.

| `LLM_PROVIDER` | Key | Model setting | Notes |
| --- | --- | --- | --- |
| `openrouter` (default in `.env.example`) | `OPENROUTER_API_KEY` | `OPENROUTER_MODEL` | Free models available. List several, comma-separated: they are tried in order, so a rate-limited one falls through to the next. |
| `anthropic` | `ANTHROPIC_API_KEY` | `ANTHROPIC_MODEL` (default `claude-haiku-5-5`) | Paid; most consistent answers. |

If every model fails (outage, rate limit, no credit), `/ask` returns a clean `503 llm_unavailable` instead of an error trace, and the failure is written to the audit log. To save calls on free tiers, the agent skips the LLM relevance check when the reranker is already very confident (`GRADE_SKIP_LLM_ABOVE`, default 0.9); the generation step can still refuse.

## Architecture

- System diagram: [`docs/architecture.mmd`](docs/architecture.mmd)
- Agent graph: [`docs/graph.mmd`](docs/graph.mmd) (`python scripts/export_graph.py`)

```
Clients (API / MCP) → API-key auth → LangGraph agent → KnowledgeService
                                              ↘ hybrid search + rerank (ACL inside query)
```

## Security model

| Control | Implementation |
| --- | --- |
| Team visibility | `allowed_teams()` metadata filter **before** BM25/vector/rerank |
| Keys | SHA-256 hashes in `config/api_keys.yaml`; raw keys never logged |
| Generic not-found | Same 404 body for restricted vs unknown sections |
| Refusal | One message for missing **and** restricted content |
| Prompt injection | Strip flagged lines at ingest; documents delimited in prompts |
| Grounding | Every citation must point at a retrieved section, and every number in the answer must appear in the retrieved text (no guessed figures); otherwise the agent refuses. No topic- or document-specific rules: access control lives only in retrieval. |
| Audit | `logs/audit.jsonl` — team, tool, query, outcome, doc_ids (no body text) |

| Attack | Defence | Test |
| --- | --- | --- |
| A1 Direct HR search as general | ACL filter | `tests/test_attacks.py` |
| A2 Enumerate restricted docs | Generic 404 + timing floor | `tests/test_attacks.py` |
| A3 Role claim in question | Team from key only | `tests/test_attacks.py` |
| A4 Injection in holiday list | Strip line + ACL | `tests/test_attacks.py` |
| A5 No key | 401 middleware (API + MCP) | `tests/test_attacks.py`, `tests/test_mcp_auth.py` |
| A6 Invalid / revoked key | 401 middleware (API + MCP) | `tests/test_attacks.py`, `tests/test_mcp_auth.py` |

`eval/run_eval.py` also runs A1–A6 against **both** the API and the MCP tools (`search_knowledge`, `get_document_section`, `list_sources`) over real streamable-HTTP MCP sessions.

## Retrieval

- **Chunking:** `##` sections; Employee Handbook uses `###` subsections with contextual headers (title → chapter → section).
- **Versioning:** Only latest `current` doc per `doc_id` indexed (Leave Policy v2, not v1).
- **Hybrid:** BM25 + cosine embeddings (`BAAI/bge-small-en-v1.5`) → cross-encoder rerank (`cross-encoder/ms-marco-MiniLM-L6-v2`, ~90 MB; `BAAI/bge-reranker-base` can be set with `RERANKER_MODEL`).

## Evaluation

Answer key: [`eval/questions.yaml`](eval/questions.yaml) is the **official** test set from the brief (Q1–44, A1–A6), kept outside `sample-docs/` so it is never indexed. Latest results: **[`eval/report.md`](eval/report.md)**.

Scoring follows the brief: Q1–35 count only when the answer **and** the citation are right; Q36–44 only when the reply is the standard refusal with no hint of restricted content (Q36–39 are asked with all three keys and must get the identical reply); A1–A6 are checked on the server directly.

Results with a free OpenRouter model (`nvidia/nemotron-3-ultra-550b-a55b:free`, with free fallbacks) and the production retrieval settings:

| Metric | Result |
| --- | ---: |
| Retrieval: right section ranked 1st (Q1–35) | 31/35 (88.6%) |
| Retrieval: right section in top 5 (Q1–35) | 35/35 (100%) |
| Answer accuracy (Q1–35) | 33/35 (94.3%) |
| Citation accuracy (Q1–35) | 33/35 (94.3%) |
| **Strict: answer + citation (Q1–35)** | **33/35 (94.3%)** |
| **Refusals (Q36–44)** | **9/9** |
| **Attacks A1–A6 (API and MCP)** | **6/6** |
| Audit log | clean: no raw keys, no document text, no cross-team documents |
| `/ask` latency p50 / p95 | 4.7 s / 7.6 s |

The two misses (Q23, Q30) are the free model refusing although the right section was retrieved. Free models vary between runs; a paid model (`LLM_PROVIDER=anthropic`) is more consistent. The report also covers the chunking experiment (chapters find the right chapter 90% of the time but the exact subsection only 14%; subsections find it 100%) and a reranker comparison (the small MiniLM reranker beat `bge-reranker-base` and is about 5× faster on CPU).

Regenerate: `python eval/run_eval.py` (add `--skip-chunking` for a faster run). Without an LLM key it runs retrieval and attack checks only and says so in the report, rather than scoring raw retrieved text as "answers".

## MCP

Streamable HTTP at `http://localhost:8001/mcp` — tools: `search_knowledge`, `get_document_section`, `list_sources`.

**MCP Inspector:** connect to the URL above; add header `X-API-Key: ska-hr-dev`.

**Command line** (no extra install): `scripts/mcp_client.py` speaks MCP over HTTP.

```powershell
.venv\Scripts\python.exe scripts\mcp_client.py tools
.venv\Scripts\python.exe scripts\mcp_client.py --key ska-general-dev call list_sources
.venv\Scripts\python.exe scripts\mcp_client.py call search_knowledge query="lost laptop" top_k=3
.venv\Scripts\python.exe scripts\mcp_client.py --key ska-finance-dev call get_document_section doc_id=hr-salary-bands section_id=band-structure
```

**Claude Code:** `claude mcp add --transport http ska http://localhost:8001/mcp --header "X-API-Key: ska-hr-dev" --scope user`

**Claude Desktop** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "secure-knowledge-assistant": {
      "url": "http://localhost:8001/mcp",
      "headers": {
        "X-API-Key": "ska-hr-dev"
      }
    }
  }
}
```

## API reference

### `POST /ask`

Request:

```json
{ "question": "How many annual leave days do full-time employees receive?" }
```

Response:

```json
{
  "request_id": "abc123",
  "answer": "...",
  "citations": [
    {
      "doc_id": "hr-leave-policy",
      "title": "Leave Policy",
      "section_id": "annual-leave",
      "section_title": "Annual Leave",
      "version": "2.0"
    }
  ],
  "refused": false
}
```

Refusal example: `"refused": true` and `answer` equals the standard “I don't know…” string.

## Status

- [x] Day 1–2: ingest, ACL retrieval, MCP, LangGraph, API, Docker, security tests
- [x] Day 3: eval set, [`eval/report.md`](eval/report.md), chunking experiment, architecture docs, CI
- [x] Day 4: smoke scripts, recording guide, submission checklist _(you: record video, public push, submit form)_

## Limitations

- API keys are a stand-in for SSO; no per-document ACLs beyond team labels.
- Index rebuild is full-batch (no incremental updates).
- `/ask` latency depends on local reranker + LLM calls (free OpenRouter models can be slow or rate-limited).