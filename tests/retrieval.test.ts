import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, expect, it } from "vitest";
import { getIndex, resetIndexCache, withHeading } from "../src/retrieval/search.js";
import { resetSettingsCache } from "../src/settings.js";
import { configureTestEnv } from "./helpers.js";

beforeAll(() => {
  configureTestEnv(fs.mkdtempSync(path.join(os.tmpdir(), "ska-ret-")));
  resetSettingsCache();
  resetIndexCache();
});

it("prefixes a passage with its document > chapter > section heading", () => {
  expect(
    withHeading({ title: "Employee Handbook", chapter_title: "Leaving", section_title: "18.8 Redundancy", text: "Body." }),
  ).toBe("Employee Handbook > Leaving > 18.8 Redundancy\n\nBody.");
  expect(withHeading({ title: "Code of Conduct", section_title: "Gifts", text: "Body." })).toBe("Code of Conduct > Gifts\n\nBody.");
});

it("the reranker sees section headings: a word found only in the heading still ranks that section first", async () => {
  // Handbook 18.8 is titled "Redundancy and Restructuring"; its body talks about redundancy.
  const hits = await getIndex().hybridSearch("general", "restructuring", 5);
  expect(hits[0]?.metadata.section_id).toBe("18-8");
  expect(hits[0]!.score).toBeGreaterThan(0.5);
  // Search results still return the plain section text, without the added heading.
  expect(String(hits[0]!.metadata.text).startsWith("Employee Handbook")).toBe(false);
});
