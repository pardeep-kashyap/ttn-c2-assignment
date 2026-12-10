import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import { resetAgentCache } from "../src/agent/graph.js";
import { resetIndexCache } from "../src/retrieval/search.js";
import { resetSettingsCache } from "../src/settings.js";
import { authHeaders, configureTestEnv, FINANCE_KEY, INVALID_KEY, readAuditLines } from "./helpers.js";

const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "ska-js-audit-"));
const auditPath = path.join(logDir, "audit.jsonl");

beforeAll(() => {
  configureTestEnv(logDir);
  resetSettingsCache();
  resetIndexCache();
  resetAgentCache();
});

it("logs every call with time, team, tool, query and outcome, but never raw keys or document text", async () => {
  const app = await buildApp();
  await app.inject({ method: "POST", url: "/search", headers: authHeaders(FINANCE_KEY), payload: { query: "expense policy" } });
  await app.inject({ method: "GET", url: "/section/hr-salary-bands/band-structure", headers: authHeaders(FINANCE_KEY) });
  await app.inject({ method: "GET", url: "/sources", headers: authHeaders(INVALID_KEY) });

  const lines = readAuditLines(auditPath);
  expect(lines).toHaveLength(3);
  for (const entry of lines) {
    for (const field of ["ts", "team", "tool", "query", "outcome"]) expect(entry).toHaveProperty(field);
    expect(entry).not.toHaveProperty("text");
    expect(entry).not.toHaveProperty("answer");
  }

  const [search, section, denied] = lines;
  expect(search).toMatchObject({ key_id: "finance-demo", team: "finance", tool: "search_knowledge", outcome: "answered" });
  expect(section).toMatchObject({ team: "finance", tool: "get_document_section", outcome: "not_found", doc_ids_returned: [] });
  expect(denied).toMatchObject({ key_id: null, team: null, tool: "auth", outcome: "unauthorized" });

  const raw = fs.readFileSync(auditPath, "utf8");
  expect(raw).not.toContain(FINANCE_KEY);
  expect(raw).not.toContain(INVALID_KEY);
  expect(raw).not.toContain("90,000"); // restricted HR figure
});
