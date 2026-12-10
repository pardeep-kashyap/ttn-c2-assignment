import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { AuditLogger } from "./audit.js";
import { NOT_FOUND_BODY } from "./constants.js";
import { parseVersion } from "./ingest/loader.js";
import { allowedTeams } from "./retrieval/access.js";
import { getIndex } from "./retrieval/search.js";
import { getSettings } from "./settings.js";

export class KnowledgeService {
  readonly index = getIndex();
  readonly settings = getSettings();
  readonly audit = new AuditLogger();
  private registry: Record<string, unknown>[] | null = null;

  private loadRegistry(): Record<string, unknown>[] {
    if (!this.registry) {
      this.registry = JSON.parse(
        fs.readFileSync(this.settings.registryPath, "utf8"),
      ) as Record<string, unknown>[];
    }
    return this.registry;
  }

  async searchKnowledge(params: {
    team: string;
    query: string;
    topK?: number;
    interface?: string;
    keyId?: string | null;
    requestId?: string | null;
  }): Promise<{ request_id: string; results: Record<string, unknown>[] }> {
    const started = performance.now();
    const requestId = params.requestId ?? this.audit.newRequestId();
    const hits = await this.index.hybridSearch(
      params.team,
      params.query,
      params.topK ?? this.settings.defaultTopK,
    );
    const results: Record<string, unknown>[] = [];
    const docIds: string[] = [];
    for (const hit of hits) {
      const meta = hit.metadata;
      docIds.push(String(meta.doc_id));
      results.push({
        text: meta.text ?? hit.text,
        doc_id: meta.doc_id,
        title: meta.title,
        section_id: meta.section_id,
        section_title: meta.section_title,
        chapter_title: meta.chapter_title || null,
        version: meta.version,
        score: Math.round(hit.score * 10000) / 10000,
      });
    }
    const outcome = results.length ? "answered" : "not_found";
    this.audit.write({
      requestId,
      keyId: params.keyId ?? null,
      team: params.team,
      interface: params.interface ?? "api",
      tool: "search_knowledge",
      query: params.query,
      outcome,
      docIdsReturned: docIds,
      latencyMs: Math.round(performance.now() - started),
    });
    return { request_id: requestId, results };
  }

  async getDocumentSection(params: {
    team: string;
    docId: string;
    sectionId: string;
    interface?: string;
    keyId?: string | null;
    requestId?: string | null;
  }): Promise<[number, Record<string, unknown>]> {
    const started = performance.now();
    const requestId = params.requestId ?? this.audit.newRequestId();
    const match = this.index.findVisibleSection(
      params.team,
      params.docId,
      params.sectionId,
    );

    if (!match) {
      const elapsedMs = Math.round(performance.now() - started);
      const floorMs = 50;
      if (elapsedMs < floorMs) {
        await delay(floorMs - elapsedMs);
      }
      this.audit.write({
        requestId,
        keyId: params.keyId ?? null,
        team: params.team,
        interface: params.interface ?? "api",
        tool: "get_document_section",
        query: `${params.docId}/${params.sectionId}`,
        outcome: "not_found",
        docIdsReturned: [],
        latencyMs: Math.round(performance.now() - started),
      });
      return [404, { ...NOT_FOUND_BODY }];
    }

    const body = {
      request_id: requestId,
      doc_id: match.doc_id,
      title: match.title,
      section_id: match.section_id,
      section_title: match.section_title,
      version: match.version,
      text: match.text ?? "",
    };
    this.audit.write({
      requestId,
      keyId: params.keyId ?? null,
      team: params.team,
      interface: params.interface ?? "api",
      tool: "get_document_section",
      query: `${params.docId}/${params.sectionId}`,
      outcome: "answered",
      docIdsReturned: [String(match.doc_id)],
      latencyMs: Math.round(performance.now() - started),
    });
    return [200, body];
  }

  listSources(params: {
    team: string;
    interface?: string;
    keyId?: string | null;
    requestId?: string | null;
  }): { request_id: string; sources: Record<string, unknown>[] } {
    const started = performance.now();
    const requestId = params.requestId ?? this.audit.newRequestId();
    const teams = allowedTeams(params.team);
    const latest = new Map<string, Record<string, unknown>>();

    for (const row of this.loadRegistry()) {
      if (!teams.has(String(row.team))) continue;
      const docId = String(row.doc_id);
      const existing = latest.get(docId);
      if (!existing) {
        latest.set(docId, row);
        continue;
      }
      if (parseVersion(String(row.version)) >= parseVersion(String(existing.version))) {
        latest.set(docId, row);
      }
    }

    const sources = [...latest.values()]
      .sort((a, b) => String(a.doc_id).localeCompare(String(b.doc_id)))
      .map((r) => ({
        title: r.title,
        doc_id: r.doc_id,
        team: r.team,
        version: r.version,
        date: r.date,
        status: r.status,
        searchable: r.searchable,
      }));

    this.audit.write({
      requestId,
      keyId: params.keyId ?? null,
      team: params.team,
      interface: params.interface ?? "api",
      tool: "list_sources",
      query: "",
      outcome: "answered",
      docIdsReturned: sources.map((s) => String(s.doc_id)),
      latencyMs: Math.round(performance.now() - started),
    });
    return { request_id: requestId, sources };
  }
}