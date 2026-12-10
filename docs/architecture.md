# Architecture

How a request flows through the Secure Knowledge Assistant. An image version is in [`architecture.png`](architecture.png).

```mermaid
flowchart TB
  subgraph clients [Clients]
    UI[Web UI and company apps]
    Claude[Claude / MCP clients]
  end

  subgraph ska [Secure Knowledge Assistant - Node.js / TypeScript]
    API[Fastify REST API :8000<br/>/ask /search /sources /section]
    MCP[MCP server :8001/mcp<br/>search_knowledge, get_document_section, list_sources]
    Auth[API key check<br/>SHA-256 hash to team, 401 otherwise]
    Agent[LangGraph.js agent<br/>route, grade, rewrite once, generate, verify]
    LLM[LLM via OpenRouter or Anthropic]
    Svc[KnowledgeService]
    ACL[Team filter - access.ts<br/>applied before ranking]
    Search[Hybrid search<br/>BM25 + bge-small vectors]
    Rerank[Cross-encoder rerank<br/>ms-marco-MiniLM]
    Audit[JSONL audit log<br/>no keys, no document text]
  end

  subgraph data [Data]
    Docs[sample-docs/]
    Index[data/ embeddings + BM25 + chunks]
    Keys[config/api_keys.yaml]
  end

  UI --> API
  Claude --> MCP
  API --> Auth
  MCP --> Auth
  Keys --> Auth
  Auth --> Agent
  Auth --> Svc
  Agent --> Svc
  Agent --> LLM
  Svc --> ACL
  ACL --> Search
  Search --> Rerank
  Svc --> Audit
  Docs --> Index
  Index --> Search
```

- **Every request** (REST API or MCP) passes the same API-key check, which decides the caller's team; missing, invalid or revoked keys get 401.
- **Access control lives in the search code**: the team filter runs before any ranking, so restricted text never reaches the reranker, the LLM or the response.
- **Only answer writing** uses an external LLM; embeddings and reranking run locally.
- **Every call** is written to the audit log, without keys or document text.
