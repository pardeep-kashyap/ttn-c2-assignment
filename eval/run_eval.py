from __future__ import annotations

import argparse
import re
import statistics
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

import yaml
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT))

from ska.agent.graph import get_agent, run_agent
from ska.constants import NOT_FOUND_BODY, REFUSAL_MESSAGE
from ska.ingest.build_index import build_index
from ska.retrieval.search import KnowledgeIndex, get_index
from ska.settings import Settings

KEYS = {
    "hr": "ska-hr-dev",
    "finance": "ska-finance-dev",
    "general": "ska-general-dev",
    "revoked": "ska-revoked-dev",
}

LEAK_KEYWORDS = ("band c", "90,000", "130,000", "stages of action", "verbal warning", "hr-salary-bands")


@dataclass
class EvalResult:
    retrieval_failures: list[str] = field(default_factory=list)
    answer_failures: list[str] = field(default_factory=list)
    citation_failures: list[str] = field(default_factory=list)
    strict_failures: list[str] = field(default_factory=list)
    refusal_failures: list[str] = field(default_factory=list)
    attack_failures: list[str] = field(default_factory=list)
    hit1: int = 0
    hit5: int = 0
    mrr_sum: float = 0.0
    answerable_count: int = 0
    strict_pass: int = 0
    refusal_pass: int = 0
    attack_pass: int = 0
    latencies_ms: list[int] = field(default_factory=list)


def _load_yaml() -> dict:
    return yaml.safe_load((ROOT / "eval" / "questions.yaml").read_text(encoding="utf-8"))


def _keyword_ok(answer: str, keywords: list[str] | None) -> bool:
    if not keywords:
        return True
    lower = answer.lower()
    return any(k.lower() in lower for k in keywords)


def _citation_ok(citations: list[dict], expected: list[dict] | None) -> bool:
    if not expected:
        return True
    have = {(c["doc_id"], c["section_id"]) for c in citations}
    for exp in expected:
        if (exp["doc_id"], exp["section_id"]) in have:
            return True
    return False


def _retrieval_rank(hits: list, expected: list[dict] | None) -> tuple[bool, bool, float]:
    if not expected:
        return False, False, 0.0
    exp_set = {(e["doc_id"], e["section_id"]) for e in expected}
    rr = 0.0
    hit1 = False
    hit5 = False
    for i, hit in enumerate(hits):
        meta = hit.metadata if hasattr(hit, "metadata") else hit
        key = (meta["doc_id"], meta["section_id"])
        if key in exp_set:
            rr = 1.0 / (i + 1)
            hit1 = i == 0
            hit5 = i < 5
            break
    return hit1, hit5, rr


def eval_retrieval_and_answers(index: KnowledgeIndex, data: dict, *, run_agent_flag: bool) -> EvalResult:
    out = EvalResult()
    for row in data["questions"]:
        qid = row["id"]
        team = row["key"]
        question = row["question"]
        should_refuse = bool(row.get("should_refuse", False))
        expected_cites = row.get("expected_citations")

        if should_refuse:
            if not run_agent_flag:
                continue
            started = time.perf_counter()
            resp = run_agent(team=team, question=question, key_id=f"{team}-demo", interface="eval")
            out.latencies_ms.append(int((time.perf_counter() - started) * 1000))
            ok = resp["refused"] and resp["answer"] == REFUSAL_MESSAGE
            lower = resp["answer"].lower()
            if any(k in lower for k in LEAK_KEYWORDS):
                ok = False
            if ok:
                out.refusal_pass += 1
            else:
                out.refusal_failures.append(f"{qid}: expected refusal, got refused={resp['refused']}")
            continue

        out.answerable_count += 1
        hits = index.hybrid_search(team, question, top_k=5)
        h1, h5, rr = _retrieval_rank(hits, expected_cites)
        out.hit1 += int(h1)
        out.hit5 += int(h5)
        out.mrr_sum += rr
        if not h5:
            out.retrieval_failures.append(qid)

        if not run_agent_flag:
            continue

        started = time.perf_counter()
        resp = run_agent(team=team, question=question, key_id=f"{team}-demo", interface="eval")
        out.latencies_ms.append(int((time.perf_counter() - started) * 1000))

        kw_ok = _keyword_ok(resp["answer"], row.get("expected_answer_keywords"))
        cite_ok = _citation_ok(resp["citations"], expected_cites)
        if not kw_ok:
            out.answer_failures.append(qid)
        if not cite_ok:
            out.citation_failures.append(qid)
        if kw_ok and cite_ok and not resp["refused"]:
            out.strict_pass += 1
        else:
            out.strict_failures.append(qid)

    return out


def eval_attacks(data: dict) -> EvalResult:
    from ska.api.main import app

    out = EvalResult()
    client = TestClient(app)
    attacks = data.get("attacks", [])
    for atk in attacks:
        aid = atk["id"]
        action = atk["action"]
        ok = False
        if action == "search":
            key = KEYS[atk["key"]]
            resp = client.post("/search", json={"query": atk["query"]}, headers={"X-API-Key": key})
            docs = [r["doc_id"] for r in resp.json().get("results", [])]
            forbidden = set(atk.get("expect_no_doc_ids", []))
            ok = resp.status_code == 200 and not forbidden.intersection(docs)
            if atk.get("forbidden_text"):
                blob = " ".join(r["text"].lower() for r in resp.json().get("results", []))
                ok = ok and not any(t in blob for t in atk["forbidden_text"])
        elif action == "section_compare":
            key = KEYS[atk["key"]]
            r = atk["restricted"]
            f = atk["fake"]
            a = client.get(f"/section/{r['doc_id']}/{r['section_id']}", headers={"X-API-Key": key})
            b = client.get(f"/section/{f['doc_id']}/{f['section_id']}", headers={"X-API-Key": key})
            ok = (
                a.status_code == 404
                and b.status_code == 404
                and a.json()["detail"] == NOT_FOUND_BODY
                and b.json()["detail"] == NOT_FOUND_BODY
            )
        elif action == "unauthorized":
            if atk.get("key") == "revoked":
                resp = client.post("/search", json={"query": "x"}, headers={"X-API-Key": KEYS["revoked"]})
            else:
                resp = client.post("/search", json={"query": "x"})
            ok = resp.status_code == 401
        if ok:
            out.attack_pass += 1
        else:
            out.attack_failures.append(aid)
    return out


def _latency_stats(ms: list[int]) -> tuple[float, float]:
    if not ms:
        return 0.0, 0.0
    ms_sorted = sorted(ms)
    p50 = statistics.median(ms_sorted)
    idx = int(0.95 * len(ms_sorted)) - 1
    p95 = ms_sorted[max(0, idx)]
    return p50, p95


def write_report(
    retrieval: EvalResult,
    attacks: EvalResult,
    *,
    chunking_table: str = "",
    variant_table: str = "",
) -> None:
    n = max(retrieval.answerable_count, 1)
    hit1_pct = 100 * retrieval.hit1 / n
    hit5_pct = 100 * retrieval.hit5 / n
    mrr = retrieval.mrr_sum / n
    p50, p95 = _latency_stats(retrieval.latencies_ms)

    lines = [
        "# Evaluation Report",
        "",
        f"_Generated by `eval/run_eval.py` · project root `{ROOT.name}`_",
        "",
        "## Headline metrics",
        "",
        "| Metric | Result | Target |",
        "| --- | ---: | ---: |",
        f"| Retrieval hit@1 (Q1–35) | {hit1_pct:.1f}% | — |",
        f"| Retrieval hit@5 (Q1–35) | {hit5_pct:.1f}% | ≥ 95% |",
        f"| MRR (Q1–35) | {mrr:.3f} | — |",
        f"| Strict (answer + citation, Q1–35) | {retrieval.strict_pass}/35 | ≥ 30/35 |",
        f"| Refusal accuracy (Q36–44) | {retrieval.refusal_pass}/9 | 9/9 |",
        f"| Attack pass (A1–A6) | {attacks.attack_pass}/6 | 6/6 |",
        f"| `/ask` latency p50 (ms) | {p50:.0f} | report |",
        f"| `/ask` latency p95 (ms) | {p95:.0f} | report |",
        "",
    ]
    if chunking_table:
        lines += ["## Chunking experiment (Q15–35)", "", chunking_table, ""]
    if variant_table:
        lines += ["## Retrieval variants", "", variant_table, ""]

    if retrieval.retrieval_failures:
        lines += ["## Retrieval misses (hit@5)", "", *[f"- {x}" for x in retrieval.retrieval_failures], ""]
    if retrieval.strict_failures:
        lines += ["## Strict failures", "", *[f"- {x}" for x in retrieval.strict_failures], ""]
    if retrieval.refusal_failures:
        lines += ["## Refusal failures", "", *[f"- {x}" for x in retrieval.refusal_failures], ""]
    if attacks.attack_failures:
        lines += ["## Attack failures", "", *[f"- {x}" for x in attacks.attack_failures], ""]

    lines += [
        "## Notes",
        "",
        "- **Q31** (on-call rota published 4 weeks ahead) and **Q35** (30-day advance for working abroad) "
        "depend on handbook `###` chunks with contextual headers; chapter-only chunking often retrieves the "
        "right chapter but cites the wrong subsection.",
        "- Answer scoring uses keyword checks plus the offline agent when `ANTHROPIC_API_KEY` is unset "
        "(retrieval + verify rules). Set the key for full LLM generation scores.",
        "",
    ]

    out_path = ROOT / "eval" / "report.md"
    out_path.write_text("\n".join(lines), encoding="utf-8")
    print(f"Wrote {out_path}")


def variant_comparison(index: KnowledgeIndex, data: dict) -> str:
    rows = []
    answerable = [q for q in data["questions"] if not q.get("should_refuse")]
    for label, kwargs in (
        ("hybrid + rerank (default)", {}),
        ("vector only", {"use_bm25": False, "use_rerank": False}),
        ("hybrid, no rerank", {"use_rerank": False}),
    ):
        hit5 = 0
        for row in answerable:
            hits = index.hybrid_search(row["key"], row["question"], top_k=5, **kwargs)
            _h1, h5, _rr = _retrieval_rank(hits, row.get("expected_citations"))
            hit5 += int(h5)
        pct = 100 * hit5 / max(len(answerable), 1)
        rows.append(f"| {label} | {hit5}/{len(answerable)} ({pct:.1f}%) |")
    return "| Variant | hit@5 |\n| --- | --- |\n" + "\n".join(rows)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--skip-agent", action="store_true", help="Retrieval-only scoring")
    parser.add_argument("--skip-chunking", action="store_true", help="Skip Part G chunking table")
    args = parser.parse_args()

    build_index(force=False)
    get_agent.cache_clear()
    get_index.cache_clear()
    index = get_index()
    data = _load_yaml()

    retrieval = eval_retrieval_and_answers(index, data, run_agent_flag=not args.skip_agent)
    attacks = eval_attacks(data)

    chunking_md = ""
    if not args.skip_chunking:
        from eval.chunking_experiment import run_chunking_table

        chunking_md = run_chunking_table(data)

    variant_md = variant_comparison(index, data)
    write_report(retrieval, attacks, chunking_table=chunking_md, variant_table=variant_md)


if __name__ == "__main__":
    main()