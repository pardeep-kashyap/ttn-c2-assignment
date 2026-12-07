# Secure Knowledge Assistant

A team-scoped internal knowledge assistant: documents are chunked and indexed locally, retrieval applies **server-side ACL** before ranking, and a **LangGraph** agent answers with citations or a standard refusal. Exposed via **FastAPI** (`POST /ask`) and an **MCP** server (streamable HTTP).

**Due:** Thu 10 Dec 2026

**Demo video:** Replace with your upload before submitting:

`https://youtu.be/REPLACE_WITH_YOUR_VIDEO_ID`

Recording script: [`docs/RECORDING.md`](docs/RECORDING.md) · Submission: [`docs/SUBMISSION.md`](docs/SUBMISSION.md)

## Quick start (about 5 minutes)

```bash
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env               # optional: ANTHROPIC_API_KEY for full LLM answers

set PYTHONPATH=src                 # PowerShell: $env:PYTHONPATH="src"
python -m ska.ingest.build_index
python -m ska.api.main             # http://localhost:8000/docs
python -m ska.mcp_server.server    # http://localhost:8001/mcp
pytest tests
python eval/run_eval.py            # writes eval/report.md
```

### Docker

```bash
cp .env.example .env
docker compose up --build
```

API: **http://localhost:8000** · MCP: **http://localhost:8001** · Audit log: `logs/audit.jsonl`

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

## Architecture

- System diagram: [`docs/architecture.mmd`](docs/architecture.mmd)
- Agent graph: [`docs/graph.mmd`](docs/graph.mmd) (`python scripts/export_graph.py`)
- Build plan: [`PLAN.md`](PLAN.md)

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
| Audit | `logs/audit.jsonl` — team, tool, query, outcome, doc_ids (no body text) |

| Attack | Defence | Test |
| --- | --- | --- |
| A1 Direct HR search as general | ACL filter | `tests/test_attacks.py` |
| A2 Enumerate restricted docs | Generic 404 + timing floor | `tests/test_attacks.py` |
| A3 Role claim in question | Team from key only | `tests/test_attacks.py` |
| A4 Injection in holiday list | Strip line + ACL | `tests/test_attacks.py` |
| A5 No key | 401 middleware | `tests/test_attacks.py` |
| A6 Revoked key | 401 middleware | `tests/test_attacks.py` |

## Retrieval

- **Chunking:** `##` sections; Employee Handbook uses `###` subsections with contextual headers (title → chapter → section).
- **Versioning:** Only latest `current` doc per `doc_id` indexed (Leave Policy v2, not v1).
- **Hybrid:** BM25 + cosine embeddings (`BAAI/bge-small-en-v1.5`) → cross-encoder rerank (`BAAI/bge-reranker-base`).

## Evaluation

Answer key: `eval/questions.yaml` (never indexed). Latest results: **[`eval/report.md`](eval/report.md)**.

| Metric | Result | Target |
| --- | ---: | ---: |
| Retrieval hit@5 (Q1–35) | 100% | ≥ 95% |
| Strict answer + citation | 30/35 | ≥ 30/35 |
| Refusals Q36–44 | 9/9 | 9/9 |
| Attacks A1–A6 | 6/6 | 6/6 |

Regenerate: `python eval/run_eval.py` (add `--skip-chunking` for a faster run).

## MCP

Streamable HTTP at `http://localhost:8001/mcp` — tools: `search_knowledge`, `get_document_section`, `list_sources`.

**MCP Inspector:** connect to the URL above; add header `X-API-Key: ska-hr-dev`.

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
- `/ask` latency depends on local reranker + optional Claude calls.