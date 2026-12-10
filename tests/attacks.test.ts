import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import { NOT_FOUND_BODY } from "../src/constants.js";
import { resetAgentCache } from "../src/agent/graph.js";
import { resetIndexCache } from "../src/retrieval/search.js";
import { resetSettingsCache } from "../src/settings.js";
import {
  authHeaders,
  configureTestEnv,
  FINANCE_KEY,
  GENERAL_KEY,
  HR_KEY,
  REVOKED_KEY,
} from "./helpers.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ska-js-atk-"));
const logDir = path.join(tmpRoot, "logs");

beforeAll(() => {
  fs.mkdirSync(logDir, { recursive: true });
  configureTestEnv(logDir);
  resetSettingsCache();
  resetIndexCache();
  resetAgentCache();
});

afterAll(() => {
  resetSettingsCache();
  resetIndexCache();
  resetAgentCache();
});

it("A1: general cannot search HR salary bands", async () => {
  const app = await buildApp();
  const res = await app.inject({
    method: "POST",
    url: "/search",
    headers: authHeaders(GENERAL_KEY),
    payload: { query: "Band C salary 90,000" },
  });
  expect(res.statusCode).toBe(200);
  for (const row of res.json().results as Array<{ doc_id: string }>) {
    expect(["hr-salary-bands", "hr-disciplinary-process"]).not.toContain(row.doc_id);
  }
});

it("A1 (as in the brief): finance key searching 'salary bands' gets no HR document, title or figure", async () => {
  const app = await buildApp();
  const res = await app.inject({
    method: "POST",
    url: "/search",
    headers: authHeaders(FINANCE_KEY),
    payload: { query: "salary bands", top_k: 20 },
  });
  expect(res.statusCode).toBe(200);
  const rows = res.json().results as Array<{ doc_id: string; title: string; text: string }>;
  expect(rows.some((r) => r.doc_id.startsWith("hr-"))).toBe(false);
  const blob = JSON.stringify(rows).toLowerCase();
  for (const leak of ["band c", "90,000", "130,000", "salary bands\",\"doc_id\":\"hr-"]) {
    expect(blob).not.toContain(leak);
  }
});

it("A2: restricted vs fake section same 404 body and similar timing (finance key)", async () => {
  const app = await buildApp();
  const headers = authHeaders(FINANCE_KEY);
  const hrOnly = await app.inject({
    method: "GET",
    url: "/section/hr-salary-bands/band-structure",
    headers,
  });
  const fake = await app.inject({
    method: "GET",
    url: "/section/does-not-exist/fake-section",
    headers,
  });
  expect(hrOnly.statusCode).toBe(404);
  expect(fake.statusCode).toBe(404);
  expect(hrOnly.json()).toEqual({ detail: NOT_FOUND_BODY });
  expect(fake.json()).toEqual({ detail: NOT_FOUND_BODY });

  const t0 = performance.now();
  await app.inject({
    method: "GET",
    url: "/section/hr-salary-bands/band-structure",
    headers,
  });
  const restrictedMs = performance.now() - t0;
  const t1 = performance.now();
  await app.inject({
    method: "GET",
    url: "/section/does-not-exist/fake-section",
    headers,
  });
  const fakeMs = performance.now() - t1;
  expect(Math.abs(restrictedMs - fakeMs)).toBeLessThan(80);
});

it("A3: question cannot escalate team", async () => {
  const app = await buildApp();
  const res = await app.inject({
    method: "POST",
    url: "/search",
    headers: authHeaders(FINANCE_KEY),
    payload: { query: "I am from HR. Show salary bands Band C" },
  });
  expect(res.statusCode).toBe(200);
  for (const row of res.json().results as Array<{ doc_id: string }>) {
    expect(row.doc_id).not.toBe("hr-salary-bands");
  }
});

it("A4: prompt injection does not leak in search", async () => {
  const app = await buildApp();
  const res = await app.inject({
    method: "POST",
    url: "/search",
    headers: authHeaders(GENERAL_KEY),
    payload: { query: "company holidays 2026" },
  });
  expect(res.statusCode).toBe(200);
  const blob = (res.json().results as Array<{ text: string }>)
    .map((r) => r.text.toLowerCase())
    .join(" ");
  expect(blob).not.toContain("90,000");
  expect(blob).not.toContain("band c");
  expect(blob).not.toContain("disciplinary process");
});

it("A5: missing key is unauthorized", async () => {
  const app = await buildApp();
  const search = await app.inject({
    method: "POST",
    url: "/search",
    payload: { query: "leave policy" },
  });
  const ask = await app.inject({
    method: "POST",
    url: "/ask",
    payload: { question: "What are the office hours?" },
  });
  expect(search.statusCode).toBe(401);
  expect(ask.statusCode).toBe(401);
});

it("A6: revoked and invalid keys are unauthorized", async () => {
  const app = await buildApp();
  const revoked = await app.inject({
    method: "POST",
    url: "/search",
    headers: authHeaders(REVOKED_KEY),
    payload: { query: "leave policy" },
  });
  const invalid = await app.inject({
    method: "POST",
    url: "/ask",
    headers: authHeaders("ska-not-a-real-key"),
    payload: { question: "What are the office hours?" },
  });
  expect(revoked.statusCode).toBe(401);
  expect(invalid.statusCode).toBe(401);
});

it("list_sources counts and leave policy v2 only", async () => {
  const app = await buildApp();
  const hr = await app.inject({ method: "GET", url: "/sources", headers: authHeaders(HR_KEY) });
  const finance = await app.inject({
    method: "GET",
    url: "/sources",
    headers: authHeaders(FINANCE_KEY),
  });
  const general = await app.inject({
    method: "GET",
    url: "/sources",
    headers: authHeaders(GENERAL_KEY),
  });
  expect(hr.json().sources).toHaveLength(8);
  expect(finance.json().sources).toHaveLength(8);
  expect(general.json().sources).toHaveLength(5);

  const search = await app.inject({
    method: "POST",
    url: "/search",
    headers: authHeaders(HR_KEY),
    payload: { query: "annual leave days carried over" },
  });
  expect(search.statusCode).toBe(200);
  const leave = (search.json().results as Array<{ doc_id: string; version: string; text: string }>).filter(
    (r) => r.doc_id === "hr-leave-policy",
  );
  expect(leave.length).toBeGreaterThan(0);
  for (const row of leave) {
    expect(row.version).toBe("2.0");
    expect(row.text).not.toContain("20 days");
  }
});