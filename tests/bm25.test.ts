import { expect, it } from "vitest";
import { BM25Okapi } from "../src/retrieval/bm25.js";

it("ranks the document that contains the query term higher", () => {
  const bm25 = new BM25Okapi([
    ["annual", "leave", "policy"],
    ["salary", "band", "confidential"],
    ["annual", "leave", "days", "carried"],
  ]);
  const scores = bm25.getScores(["annual", "leave"]);
  expect(scores[0]!).toBeGreaterThan(scores[1]!);
  expect(scores[2]!).toBeGreaterThan(scores[1]!);
  expect(scores[1]!).toBe(0);
});

it("gives exactly the scores of Python's rank_bm25.BM25Okapi", () => {
  // Reference values produced by rank_bm25 0.2.2 on the same corpus.
  const bm25 = new BM25Okapi([
    ["annual", "leave", "is", "24", "days"],
    ["salary", "bands", "are", "set", "by", "hr"],
    ["annual", "budget", "cycle"],
    ["the", "office", "is", "open"],
    ["leave", "policy", "annual", "leave"],
  ]);
  const expected: Array<[string[], number[]]> = [
    [["annual", "leave"], [0.534789, 0, 0.269757, 0, 0.736135]],
    [["salary"], [0, 0.94412, 0, 0, 0]],
    [["is"], [0.317019, 0, 0, 0.350824, 0]],
  ];
  for (const [query, want] of expected) {
    const got = bm25.getScores(query);
    want.forEach((w, i) => expect(got[i]!).toBeCloseTo(w, 5));
  }
});
