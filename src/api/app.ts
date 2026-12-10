import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { runAgent } from "../agent/graph.js";
import { AuditLogger } from "../audit.js";
import { ApiKeyStore, extractBearerToken } from "../auth.js";
import { NOT_FOUND_BODY } from "../constants.js";
import { ROOT } from "../paths.js";
import { KnowledgeService } from "../service.js";

const frontendPath = path.join(ROOT, "frontend", "index.html");

export type AppDeps = {
  keyStore: ApiKeyStore;
  service: KnowledgeService;
  audit: AuditLogger;
};

export async function buildApp(deps?: Partial<AppDeps>): Promise<FastifyInstance> {
  const keyStore = deps?.keyStore ?? new ApiKeyStore();
  const service = deps?.service ?? new KnowledgeService();
  const audit = deps?.audit ?? new AuditLogger();

  const app = Fastify({ logger: false });

  async function requireAuth(req: {
    headers: { authorization?: string; "x-api-key"?: string };
  }): Promise<{ keyId: string; team: string }> {
    const started = performance.now();
    const raw = extractBearerToken(
      req.headers.authorization ?? null,
      req.headers["x-api-key"] ?? null,
    );
    const result = keyStore.authenticate(raw);
    if (result.status !== "ok" || !result.record) {
      audit.write({
        requestId: audit.newRequestId(),
        keyId: result.record?.keyId ?? null,
        team: null,
        interface: "api",
        tool: "auth",
        query: "",
        outcome: "unauthorized",
        docIdsReturned: [],
        latencyMs: Math.round(performance.now() - started),
      });
      const err = new Error("unauthorized") as Error & { statusCode: number };
      err.statusCode = 401;
      throw err;
    }
    return { keyId: result.record.keyId, team: result.record.team };
  }

  app.setErrorHandler((err, _req, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status === 401) {
      return reply.status(401).send({ error: "unauthorized" });
    }
    if (status >= 400 && status < 500) {
      return reply.status(status).send({ error: "invalid_request" });
    }
    return reply.status(500).send({ error: "internal_error" });
  });

  app.get("/health", async () => ({ status: "ok" }));

  app.get("/", async (_req, reply) => {
    if (!fs.existsSync(frontendPath)) {
      return reply.status(404).send({ error: "frontend_missing" });
    }
    return reply.type("text/html").send(fs.readFileSync(frontendPath, "utf8"));
  });

  app.post<{ Body: { question?: string } }>("/ask", async (req, reply) => {
    const auth = await requireAuth(req);
    const question = req.body?.question?.trim();
    if (!question || question.length > 4000) {
      return reply.status(400).send({ error: "invalid_request" });
    }
    const started = performance.now();
    try {
      return await runAgent({
        team: auth.team,
        question,
        keyId: auth.keyId,
        interface: "api",
      });
    } catch {
      audit.write({
        requestId: audit.newRequestId(),
        keyId: auth.keyId,
        team: auth.team,
        interface: "api",
        tool: "ask",
        query: question,
        outcome: "error",
        docIdsReturned: [],
        latencyMs: Math.round(performance.now() - started),
      });
      return reply.status(503).send({
        error: "llm_unavailable",
        message:
          "The answer service is temporarily unavailable. Please try again later.",
      });
    }
  });

  app.post<{ Body: { query?: string; top_k?: number } }>("/search", async (req) => {
    const auth = await requireAuth(req);
    const query = req.body?.query?.trim();
    if (!query || query.length > 1000) {
      throw Object.assign(new Error("bad request"), { statusCode: 400 });
    }
    const topK = Math.min(20, Math.max(1, Number(req.body?.top_k ?? 5)));
    return service.searchKnowledge({
      team: auth.team,
      query,
      topK,
      interface: "api",
      keyId: auth.keyId,
    });
  });

  app.get("/sources", async (req) => {
    const auth = await requireAuth(req);
    return service.listSources({
      team: auth.team,
      interface: "api",
      keyId: auth.keyId,
    });
  });

  app.get<{ Params: { docId: string; sectionId: string } }>(
    "/section/:docId/:sectionId",
    async (req, reply) => {
      const auth = await requireAuth(req);
      const [status, payload] = await service.getDocumentSection({
        team: auth.team,
        docId: req.params.docId,
        sectionId: req.params.sectionId,
        interface: "api",
        keyId: auth.keyId,
      });
      if (status === 404) {
        return reply.status(404).send({ detail: NOT_FOUND_BODY });
      }
      return payload;
    },
  );

  await app.ready();
  return app;
}