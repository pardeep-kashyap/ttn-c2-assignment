/**
 * MCP server over real HTTP: authentication, every tool, and isolation between callers.
 * These cover the two bugs found in review: the server answering only its first request,
 * and caller identity kept in shared state (a cross-team leak under concurrency).
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOT_FOUND_BODY } from "../src/constants.js";
import { createMcpHttpServer, resetMcpDeps } from "../src/mcp/server.js";
import { resetIndexCache } from "../src/retrieval/search.js";
import { resetSettingsCache } from "../src/settings.js";
import { configureTestEnv, FINANCE_KEY, GENERAL_KEY, HR_KEY, INVALID_KEY, REVOKED_KEY } from "./helpers.js";

const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "ska-js-mcp-"));
let server: http.Server;
let url = "";
let nextId = 1;

/** Which document prefixes each key may ever receive. */
const VISIBLE: Record<string, string[]> = {
  [HR_KEY]: ["hr-", "all-"],
  [FINANCE_KEY]: ["finance-", "all-"],
  [GENERAL_KEY]: ["all-"],
};

beforeAll(async () => {
  configureTestEnv(logDir);
  resetSettingsCache();
  resetIndexCache();
  resetMcpDeps();
  server = await createMcpHttpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  resetMcpDeps();
});

async function rpc(key: string | undefined, method: string, params: Record<string, unknown> = {}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (key) headers["x-api-key"] = key;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data:"));
  let message: Record<string, any> | null = null;
  try {
    message = JSON.parse(data ? data.slice(5) : text);
  } catch {
    message = null;
  }
  return { status: res.status, message };
}

/** Call a tool and return the parsed JSON body it produced. */
async function tool(key: string, name: string, args: Record<string, unknown> = {}) {
  const { status, message } = await rpc(key, "tools/call", { name, arguments: args });
  expect(status).toBe(200);
  expect(message?.error).toBeUndefined();
  return JSON.parse(message!.result.content[0].text) as Record<string, any>;
}

describe("authentication (A5, A6)", () => {
  it.each([
    ["no key", undefined],
    ["invalid key", INVALID_KEY],
    ["revoked key", REVOKED_KEY],
  ])("%s gets 401 for every tool", async (_label, key) => {
    for (const name of ["search_knowledge", "get_document_section", "list_sources"]) {
      const { status } = await rpc(key, "tools/call", { name, arguments: {} });
      expect(status).toBe(401);
    }
  });

  it("health check needs no key", async () => {
    const res = await fetch(url.replace("/mcp", "/health"));
    expect(res.status).toBe(200);
  });
});

describe("tools", () => {
  it("lists exactly the three tools", async () => {
    const { message } = await rpc(GENERAL_KEY, "tools/list");
    const names = (message!.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
    expect(names).toEqual(["get_document_section", "list_sources", "search_knowledge"]);
  });

  it("list_sources returns 8 / 8 / 5 documents for HR / Finance / General", async () => {
    expect((await tool(HR_KEY, "list_sources")).sources).toHaveLength(8);
    expect((await tool(FINANCE_KEY, "list_sources")).sources).toHaveLength(8);
    const general = (await tool(GENERAL_KEY, "list_sources")).sources as Array<{ doc_id: string }>;
    expect(general.map((s) => s.doc_id).every((d) => d.startsWith("all-"))).toBe(true);
    expect(general).toHaveLength(5);
  });

  it("A1: finance search for 'salary bands' returns no HR document", async () => {
    const body = await tool(FINANCE_KEY, "search_knowledge", { query: "salary bands", top_k: 20 });
    expect(body.results.length).toBeGreaterThan(0);
    expect((body.results as Array<{ doc_id: string }>).some((r) => r.doc_id.startsWith("hr-"))).toBe(false);
  });

  it("A2: restricted and made-up sections return the identical not-found body", async () => {
    const restricted = await tool(FINANCE_KEY, "get_document_section", {
      doc_id: "hr-salary-bands",
      section_id: "band-structure",
    });
    const madeUp = await tool(FINANCE_KEY, "get_document_section", {
      doc_id: "made-up-document",
      section_id: "made-up-section",
    });
    expect(restricted).toEqual(NOT_FOUND_BODY);
    expect(madeUp).toEqual(NOT_FOUND_BODY);
  });

  it("the HR key can open the same section", async () => {
    const body = await tool(HR_KEY, "get_document_section", { doc_id: "hr-salary-bands", section_id: "band-structure" });
    expect(body.doc_id).toBe("hr-salary-bands");
  });
});

describe("isolation between callers (regression tests)", () => {
  it("keeps answering after the first request", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await tool(GENERAL_KEY, "list_sources")).sources).toHaveLength(5);
    }
  });

  it("never mixes up teams when HR, Finance and General call at the same time", async () => {
    const keys = [HR_KEY, FINANCE_KEY, GENERAL_KEY];
    const calls = Array.from({ length: 24 }, (_, i) => {
      const key = keys[i % 3]!;
      const run =
        i % 2
          ? tool(key, "list_sources").then((b) => (b.sources as Array<{ doc_id: string }>).map((s) => s.doc_id))
          : tool(key, "search_knowledge", { query: "salary bands Band C budget approval" }).then((b) =>
              (b.results as Array<{ doc_id: string }>).map((r) => r.doc_id),
            );
      return run.then((docIds) => ({ key, docIds }));
    });
    const results = await Promise.all(calls);
    expect(results).toHaveLength(24);
    for (const { key, docIds } of results) {
      const foreign = docIds.filter((d) => !VISIBLE[key]!.some((p) => d.startsWith(p)));
      expect(foreign, `key ${key} received ${foreign.join(", ")}`).toEqual([]);
    }
    // HR callers really did get HR documents, so the check above is meaningful.
    expect(results.some((r) => r.key === HR_KEY && r.docIds.some((d) => d.startsWith("hr-")))).toBe(true);
  });
});
