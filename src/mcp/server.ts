/**
 * MCP server (streamable HTTP, stateless).
 *
 * Security model:
 * - Every HTTP request is authenticated before the MCP layer sees it; a missing,
 *   invalid or revoked key gets 401 and no tool runs.
 * - The caller's identity travels WITH the request (`req.auth`, which the SDK hands to
 *   each tool as `extra.authInfo`). Nothing is stored in shared module state, so
 *   concurrent requests with different keys can never see each other's team.
 * - A fresh McpServer + transport is created per request: the SDK forbids reusing a
 *   stateless transport across requests.
 */
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { z } from "zod";
import { ApiKeyStore, extractBearerToken } from "../auth.js";
import { AuditLogger } from "../audit.js";
import { KnowledgeService } from "../service.js";

type Caller = { keyId: string; team: string };
type AuthedRequest = http.IncomingMessage & { auth?: AuthInfo };

let shared: { keyStore: ApiKeyStore; service: KnowledgeService; audit: AuditLogger } | null = null;

function deps() {
  shared ??= { keyStore: new ApiKeyStore(), service: new KnowledgeService(), audit: new AuditLogger() };
  return shared;
}

/** Test hook: drop cached dependencies so settings changes take effect. */
export function resetMcpDeps(): void {
  shared = null;
}

function authenticate(req: http.IncomingMessage): Caller | null {
  const { keyStore, audit } = deps();
  const started = performance.now();
  const authHeader = req.headers.authorization;
  const xApiKey = req.headers["x-api-key"];
  const rawKey = extractBearerToken(
    typeof authHeader === "string" ? authHeader : undefined,
    typeof xApiKey === "string" ? xApiKey : undefined,
  );
  const result = keyStore.authenticate(rawKey);
  if (result.status !== "ok" || !result.record) {
    audit.write({
      requestId: audit.newRequestId(),
      keyId: result.record?.keyId ?? null,
      team: null,
      interface: "mcp",
      tool: "auth",
      query: req.url ?? "",
      outcome: "unauthorized",
      docIdsReturned: [],
      latencyMs: Math.round(performance.now() - started),
    });
    return null;
  }
  return { keyId: result.record.keyId, team: result.record.team };
}

/** Read the caller attached to this request by the HTTP layer. */
function callerFrom(extra: { authInfo?: AuthInfo }): Caller | null {
  const team = extra.authInfo?.extra?.team;
  const keyId = extra.authInfo?.clientId;
  return typeof team === "string" && keyId ? { team, keyId } : null;
}

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const unauthorized = () => ({ isError: true, ...json({ error: "unauthorized" }) });

/** Build an MCP server whose tools take the caller's team only from the request's auth info. */
export function buildMcpServer(): McpServer {
  const { service } = deps();
  const server = new McpServer({ name: "secure-knowledge-assistant", version: "1.0.0" });

  server.registerTool(
    "search_knowledge",
    {
      description: "Search team-visible knowledge chunks ranked by relevance.",
      inputSchema: {
        query: z.string().min(1).max(1000),
        top_k: z.number().int().min(1).max(20).optional(),
      },
    },
    async ({ query, top_k }, extra) => {
      const caller = callerFrom(extra);
      if (!caller) return unauthorized();
      return json(
        await service.searchKnowledge({
          team: caller.team,
          query,
          topK: top_k ?? 5,
          interface: "mcp",
          keyId: caller.keyId,
        }),
      );
    },
  );

  server.registerTool(
    "get_document_section",
    {
      description: "Fetch a single section if visible to the caller's team.",
      inputSchema: { doc_id: z.string(), section_id: z.string() },
    },
    async ({ doc_id, section_id }, extra) => {
      const caller = callerFrom(extra);
      if (!caller) return unauthorized();
      // Restricted and non-existent sections return the identical not-found body.
      const [, body] = await service.getDocumentSection({
        team: caller.team,
        docId: doc_id,
        sectionId: section_id,
        interface: "mcp",
        keyId: caller.keyId,
      });
      return json(body);
    },
  );

  server.registerTool(
    "list_sources",
    {
      description: "List documents visible to the caller (latest version per doc_id).",
      inputSchema: {},
    },
    async (_args, extra) => {
      const caller = callerFrom(extra);
      if (!caller) return unauthorized();
      return json(service.listSources({ team: caller.team, interface: "mcp", keyId: caller.keyId }));
    },
  );

  return server;
}

async function handleMcp(req: AuthedRequest, res: http.ServerResponse, caller: Caller): Promise<void> {
  // Attach the identity to this request only. The raw key is never stored: the token
  // field holds the key's id, not the key.
  req.auth = { token: caller.keyId, clientId: caller.keyId, scopes: [], extra: { team: caller.team } };
  const server = buildMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

export async function createMcpHttpServer(): Promise<http.Server> {
  return http.createServer(async (req, res) => {
    const url = req.url?.split("?")[0] ?? "";
    if (url === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (url !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    const caller = authenticate(req);
    if (!caller) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    try {
      await handleMcp(req, res, caller);
    } catch (err) {
      console.error("MCP request failed:", err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    }
  });
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  const port = Number(process.env.MCP_PORT ?? 8001);
  createMcpHttpServer()
    .then((server) => server.listen(port, "0.0.0.0", () => console.info(`MCP server listening on :${port}/mcp`)))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
