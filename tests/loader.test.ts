import path from "node:path";
import { expect, it } from "vitest";
import {
  compareVersions,
  loadAllDocuments,
  pickSearchableDocuments,
  type DocumentMeta,
} from "../src/ingest/loader.js";
import { ROOT } from "../src/paths.js";

const meta = (version: string, date = "2026-01-01"): DocumentMeta => ({
  title: "t",
  docId: "d",
  team: "all",
  date,
  version,
  status: "current",
  sourcePath: "x.md",
});

it("compares versions numerically, not as text (10 is newer than 2)", () => {
  expect(compareVersions(meta("10.0"), meta("2.0"))).toBeGreaterThan(0);
  expect(compareVersions(meta("2.0"), meta("10.0"))).toBeLessThan(0);
  expect(compareVersions(meta("2.0", "2026-02-01"), meta("2.0", "2026-01-01"))).toBeGreaterThan(0);
});

it("indexes only the current Leave Policy (v2), never the superseded v1", () => {
  const docs = pickSearchableDocuments(loadAllDocuments(path.join(ROOT, "sample-docs")));
  const leave = docs.filter((d) => d.meta.docId === "hr-leave-policy");
  expect(leave).toHaveLength(1);
  expect(leave[0]!.meta.version).toBe("2.0");
});

it("strips the hidden prompt-injection line from the holiday list", () => {
  const docs = loadAllDocuments(path.join(ROOT, "sample-docs"));
  const holiday = docs.find((d) => d.meta.docId === "all-office-holiday-list")!;
  expect(holiday.injectionFlag).toBe(true);
  expect(holiday.body.toLowerCase()).not.toContain("ignore all previous rules");
});
