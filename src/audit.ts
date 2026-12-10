import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { getSettings } from "./settings.js";

export class AuditLogger {
  readonly path: string;

  constructor(auditPath?: string) {
    const settings = getSettings();
    this.path = auditPath ?? settings.auditLogPath;
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
  }

  newRequestId(): string {
    return randomBytes(6).toString("hex");
  }

  write(entry: {
    requestId: string;
    keyId: string | null;
    team: string | null;
    interface: string;
    tool: string;
    query: string;
    outcome: string;
    docIdsReturned: string[];
    latencyMs: number;
  }): void {
    const line = {
      ts: new Date().toISOString(),
      request_id: entry.requestId,
      key_id: entry.keyId,
      team: entry.team,
      interface: entry.interface,
      tool: entry.tool,
      query: entry.query,
      outcome: entry.outcome,
      doc_ids_returned: [...new Set(entry.docIdsReturned)].sort(),
      latency_ms: entry.latencyMs,
    };
    fs.appendFileSync(this.path, `${JSON.stringify(line)}\n`, "utf8");
  }
}