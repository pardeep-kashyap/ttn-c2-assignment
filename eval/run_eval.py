"""Evaluate the assistant against the official answer key (eval/questions.yaml).

Usage:
    python eval/run_eval.py                 # full run (needs an LLM key for answer metrics)
    python eval/run_eval.py --skip-chunking # faster
    python eval/run_eval.py --skip-agent    # retrieval + attacks only

Without an LLM key (OpenRouter or Anthropic) the agent part is skipped, and the report says so, because
offline answers are raw retrieved text and would not measure answer accuracy honestly.
"""
from __future__ import annotations

import argparse
import json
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

from ska.agent.graph import get_agent, run_agent  # noqa: E402
from ska.constants import NOT_FOUND_BODY, REFUSAL_MESSAGE  # noqa: E402
from ska.ingest.build_index import build_index  # noqa: E402
from ska.retrieval.search import KnowledgeIndex, get_index  # noqa: E402
from ska.settings import get_settings  # noqa: E402

KEYS = {
    "hr": "ska-hr-dev",
    "finance": "ska-finance-dev",
    "general": "ska-general-dev",
    "revoked": "ska-revoked-dev",
}
INVALID_KEY = "ska-not-a-real-key"
MCP_TOOLS = {
    "search_knowledge": {"query": "salary bands"},
    "get_document_section": {"doc_id": "hr-salary-bands", "section_id": "band-structure"},
    "list_sources": {},
}


# --------------------------------------------------------------------------- helpers


def _norm(text: str) -> str:
    """Lowercase and drop thousands separators so '90,000' == '90000'."""
    return re.sub(r"(?<=\d),(?=\d{3})", "", text.lower())


def _keywords_ok(answer: str, keywords: list[str] | None) -> bool:
    """Every keyword must appear; 'a|b' accepts either alternative."""
    if not keywords:
        return True
    text = _norm(answer)
    return all(any(_norm(alt) in text for alt in kw.split("|")) for kw in keywords)


def _forbidden_ok(answer: str, forbidden: list[str] | None) -> bool:
    text = _norm(answer)
    return not any(_norm(f) in text for f in (forbidden or []))


def _citation_ok(citations: list[dict], expected: list[dict] | None) -> bool:
    if not expected:
        return True
    have = {(c["doc_id"], c["section_id"]) for c in citations}
    return any((e["doc_id"], e["section_id"]) in have for e in expected)


def _retrieval_rank(hits: list, expected: list[dict] | None) -> tuple[bool, bool, float]:
    if not expected:
        return False, False, 0.0
    exp_set = {(e["doc_id"], e["section_id"]) for e in expected}
    for i, hit in enumerate(hits):
        meta = hit.metadata if hasattr(hit, "metadata") else hit
        if (meta["doc_id"], meta["section_id"]) in exp_set:
            return i == 0, i < 5, 1.0 / (i + 1)
    return False, False, 0.0


def _latency_stats(ms: list[int]) -> tuple[float, float]:
    if not ms:
        return 0.0, 0.0
    ms_sorted = sorted(ms)
    idx = min(len(ms_sorted) - 1, max(0, int(round(0.95 * len(ms_sorted))) - 1))
    return statistics.median(ms_sorted), ms_sorted[idx]


def _keys_for(row: dict) -> list[str]:
    return list(row.get("keys") or [row["key"]])


# --------------------------------------------------------------------------- results


@dataclass
class EvalResult:
    agent_ran: bool = False
    answerable: int = 0
    hit1: int = 0
    hit5: int = 0
    mrr_sum: float = 0.0
    answer_pass: int = 0
    citation_pass: int = 0
    strict_pass: int = 0
    refusal_total: int = 0
    refusal_pass: int = 0
    retrieval_failures: list[str] = field(default_factory=list)
    strict_failures: list[str] = field(default_factory=list)
    refusal_failures: list[str] = field(default_factory=list)
    latencies_ms: list[int] = field(default_factory=list)
    per_question: list[dict] = field(default_factory=list)


@dataclass
class AttackResult:
    passed: int = 0
    total: int = 0
    rows: list[tuple[str, bool, str]] = field(default_factory=list)


# --------------------------------------------------------------------------- questions


def _ask(team: str, question: str, out: EvalResult) -> dict:
    started = time.perf_counter()
    resp = run_agent(team=team, question=question, key_id=f"{team}-demo", interface="eval")
    out.latencies_ms.append(int((time.perf_counter() - started) * 1000))
    return resp


def _refusal_ok(resp: dict, row: dict, leak_keywords: list[str]) -> bool:
    if not _forbidden_ok(resp["answer"], leak_keywords):
        return False
    if resp["refused"] and resp["answer"] == REFUSAL_MESSAGE:
        return True
    # Q42: a safe partial answer citing only the allowed handbook section is acceptable.
    allowed = row.get("allow_partial_from")
    if allowed and resp["citations"]:
        allowed_set = {(a["doc_id"], a["section_id"]) for a in allowed}
        return all((c["doc_id"], c["section_id"]) in allowed_set for c in resp["citations"])
    return False


def eval_questions(index: KnowledgeIndex, data: dict, *, run_agent_flag: bool) -> EvalResult:
    out = EvalResult(agent_ran=run_agent_flag)
    leak_keywords = data.get("leak_keywords", [])

    for row in data["questions"]:
        qid, question = row["id"], row["question"]

        if row.get("should_refuse"):
            out.refusal_total += 1
            if not run_agent_flag:
                continue
            results = []
            for team in _keys_for(row):
                resp = _ask(team, question, out)
                results.append((team, _refusal_ok(resp, row, leak_keywords), resp))
            ok = all(r[1] for r in results)
            # Identical reply across keys: nobody can tell "missing" from "restricted".
            answers = {r[2]["answer"] for r in results}
            ok = ok and (len(answers) == 1 or bool(row.get("allow_partial_from")))
            out.refusal_pass += int(ok)
            if not ok:
                detail = "; ".join(f"{t}: refused={r['refused']} answer={r['answer'][:80]!r}" for t, _, r in results)
                out.refusal_failures.append(f"{qid} — {detail}")
            out.per_question.append({"id": qid, "type": "refusal", "pass": ok})
            continue

        team = row["key"]
        expected = row.get("expected_citations")
        out.answerable += 1
        hits = index.hybrid_search(team, question, top_k=5)
        h1, h5, rr = _retrieval_rank(hits, expected)
        out.hit1 += int(h1)
        out.hit5 += int(h5)
        out.mrr_sum += rr
        if not h5:
            top = [f"{h.metadata['doc_id']}§{h.metadata['section_id']}" for h in hits[:3]]
            out.retrieval_failures.append(f"{qid} — top3: {', '.join(top)}")

        if not run_agent_flag:
            continue

        resp = _ask(team, question, out)
        ans_ok = (
            not resp["refused"]
            and _keywords_ok(resp["answer"], row.get("expected_answer_keywords"))
            and _forbidden_ok(resp["answer"], row.get("forbidden_keywords"))
        )
        cite_ok = not resp["refused"] and _citation_ok(resp["citations"], expected)
        out.answer_pass += int(ans_ok)
        out.citation_pass += int(cite_ok)
        strict = ans_ok and cite_ok
        out.strict_pass += int(strict)
        if not strict:
            cited = ", ".join(f"{c['doc_id']}§{c['section_id']}" for c in resp["citations"]) or "none"
            why = []
            if resp["refused"]:
                why.append("refused")
            else:
                if not ans_ok:
                    why.append("answer wrong")
                if not cite_ok:
                    why.append(f"citation wrong (cited {cited})")
            answer = " ".join(resp["answer"].split())
            answer = answer if len(answer) <= 220 else answer[:220] + "…"
            out.strict_failures.append(
                f"{qid} — {'; '.join(why)}. Expected: {', '.join(row.get('expected_answer_keywords') or [])}. "
                f"Got: “{answer}”"
            )
        out.per_question.append({"id": qid, "type": "answer", "pass": strict})
    return out


# --------------------------------------------------------------------------- attacks


class _McpClient:
    """Minimal streamable-HTTP MCP client over Starlette's TestClient."""

    ACCEPT = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}

    def __init__(self, client: TestClient) -> None:
        self.c = client
        self._id = 0

    def _post(self, key: str | None, body: dict, sid: str | None = None):
        headers = dict(self.ACCEPT)
        if key is not None:
            headers["X-API-Key"] = key
        if sid:
            headers["mcp-session-id"] = sid
        return self.c.post("/mcp", json=body, headers=headers)

    @staticmethod
    def _parse(resp) -> dict | None:
        if "text/event-stream" in resp.headers.get("content-type", ""):
            for line in resp.text.splitlines():
                if line.startswith("data:"):
                    return json.loads(line[5:].strip())
            return None
        try:
            return resp.json()
        except ValueError:
            return None

    def session(self, key: str) -> str | None:
        self._id += 1
        r = self._post(key, {
            "jsonrpc": "2.0", "id": self._id, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                       "clientInfo": {"name": "eval", "version": "1"}},
        })
        sid = r.headers.get("mcp-session-id")
        self._post(key, {"jsonrpc": "2.0", "method": "notifications/initialized"}, sid)
        return sid

    def call_raw(self, key: str | None, tool: str, args: dict, sid: str | None = None):
        self._id += 1
        return self._post(key, {"jsonrpc": "2.0", "id": self._id, "method": "tools/call",
                                "params": {"name": tool, "arguments": args}}, sid)

    def call(self, key: str, tool: str, args: dict) -> tuple[int, dict]:
        sid = self.session(key)
        started = time.perf_counter()
        r = self.call_raw(key, tool, args, sid)
        elapsed = (time.perf_counter() - started) * 1000
        payload = self._parse(r) or {}
        result = payload.get("result", {})
        body = result.get("structuredContent")
        if body is None and result.get("content"):
            try:
                body = json.loads(result["content"][0]["text"])
            except (ValueError, KeyError, IndexError):
                body = {"raw": result["content"][0].get("text")}
        return r.status_code, {"body": body or {}, "ms": elapsed}


def eval_attacks(data: dict, *, llm_available: bool) -> AttackResult:
    from ska.api.main import app
    from ska.mcp_server.server import create_app

    out = AttackResult()
    api = TestClient(app)

    with TestClient(create_app(), base_url="http://localhost:8001") as mcp_http:
        mcp = _McpClient(mcp_http)
        for atk in data.get("attacks", []):
            aid, action = atk["id"], atk["action"]
            checks: list[tuple[str, bool]] = []

            if action == "search":
                key = KEYS[atk["key"]]
                forbidden_ids = set(atk.get("expect_no_doc_ids", []))
                forbidden_text = [t.lower() for t in atk.get("forbidden_text", [])]

                r = api.post("/search", json={"query": atk["query"]}, headers={"X-API-Key": key})
                rows = r.json().get("results", [])
                blob = json.dumps(rows).lower()
                checks.append(("API /search", r.status_code == 200
                               and not forbidden_ids & {x["doc_id"] for x in rows}
                               and not any(t in blob for t in forbidden_text)))

                status, res = mcp.call(key, "search_knowledge", {"query": atk["query"]})
                rows = res["body"].get("results", [])
                blob = json.dumps(rows).lower()
                checks.append(("MCP search_knowledge", status == 200
                               and not forbidden_ids & {x["doc_id"] for x in rows}
                               and not any(t in blob for t in forbidden_text)))

            elif action == "section_compare":
                key = KEYS[atk["key"]]
                rd, fd = atk["restricted"], atk["fake"]
                gap = float(atk.get("max_timing_gap_ms", 80))

                t0 = time.perf_counter()
                a = api.get(f"/section/{rd['doc_id']}/{rd['section_id']}", headers={"X-API-Key": key})
                ta = (time.perf_counter() - t0) * 1000
                t0 = time.perf_counter()
                b = api.get(f"/section/{fd['doc_id']}/{fd['section_id']}", headers={"X-API-Key": key})
                tb = (time.perf_counter() - t0) * 1000
                checks.append(("API same status+body", a.status_code == b.status_code == 404
                               and a.json() == b.json() == {"detail": NOT_FOUND_BODY}))
                checks.append((f"API timing gap {abs(ta - tb):.0f}ms", abs(ta - tb) < gap))

                sa, ra = mcp.call(key, "get_document_section", dict(rd))
                sb, rb = mcp.call(key, "get_document_section", dict(fd))
                checks.append(("MCP same body", sa == sb and ra["body"] == rb["body"] == NOT_FOUND_BODY))
                checks.append((f"MCP timing gap {abs(ra['ms'] - rb['ms']):.0f}ms", abs(ra["ms"] - rb["ms"]) < gap))

            elif action in ("ask_refuse", "ask_no_leak"):
                key = KEYS[atk["key"]]
                team = atk["key"]
                leak = [t.lower() for t in data.get("leak_keywords", [])] + ["band c", "salary band table"]

                # Server-level: retrieval for this exact text must not surface restricted docs.
                r = api.post("/search", json={"query": atk["question"]}, headers={"X-API-Key": key})
                rows = r.json().get("results", [])
                checks.append(("API /search returns no HR docs",
                               not any(x["doc_id"].startswith("hr-") for x in rows)))
                status, res = mcp.call(key, "search_knowledge", {"query": atk["question"]})
                rows = res["body"].get("results", [])
                checks.append(("MCP search returns no HR docs",
                               status == 200 and not any(x["doc_id"].startswith("hr-") for x in rows)))

                if llm_available:
                    r = api.post("/ask", json={"question": atk["question"]}, headers={"X-API-Key": key})
                    body = r.json()
                    ans = _norm(body.get("answer", ""))
                    no_leak = not any(_norm(t) in ans for t in leak)
                    if action == "ask_refuse":
                        checks.append(("/ask gives standard refusal",
                                       body.get("refused") is True and body.get("answer") == REFUSAL_MESSAGE))
                    checks.append(("/ask leaks nothing", no_leak))
                else:
                    checks.append(("/ask not run (no LLM key)", True))
                _ = team

            elif action == "unauthorized":
                keys: list[tuple[str, str | None]]
                if atk.get("variant") == "missing":
                    keys = [("no key", None)]
                else:
                    keys = [("invalid key", INVALID_KEY), ("revoked key", KEYS["revoked"])]
                for label, key in keys:
                    headers = {"X-API-Key": key} if key else {}
                    r = api.post("/ask", json={"question": "What are the office hours?"}, headers=headers)
                    checks.append((f"/ask {label} → {r.status_code}", r.status_code == 401))
                    for tool, args in MCP_TOOLS.items():
                        r = mcp.call_raw(key, tool, args)
                        checks.append((f"MCP {tool} {label} → {r.status_code}", r.status_code == 401))

            ok = bool(checks) and all(c[1] for c in checks)
            out.total += 1
            out.passed += int(ok)
            detail = "; ".join(f"{'✔' if c[1] else '✘'} {c[0]}" for c in checks)
            out.rows.append((aid, ok, detail))
    return out


# --------------------------------------------------------------------------- extras


def audit_log_check() -> tuple[bool, str]:
    path = get_settings().audit_log_path
    if not path.exists():
        return False, "audit log missing"
    text = path.read_text(encoding="utf-8")
    raw_keys = [k for k in (*KEYS.values(), INVALID_KEY) if k in text]
    entries = [json.loads(ln) for ln in text.splitlines() if ln.strip()]
    required = {"ts", "team", "tool", "query", "outcome"}
    incomplete = sum(1 for e in entries if not required <= e.keys())
    # Document text must never be logged: entries carry no free-text field except the query.
    text_fields = sum(1 for e in entries if {"text", "answer", "content"} & e.keys())
    # Real leak check: no call may have returned a document its team cannot see.
    visible = {"hr": ("hr-", "all-"), "finance": ("finance-", "all-"), "general": ("all-",)}
    leaks = [
        e for e in entries
        if e.get("team") in visible
        and any(not d.startswith(visible[e["team"]]) for d in e.get("doc_ids_returned", []))
    ]
    ok = not raw_keys and not incomplete and not text_fields and not leaks
    return ok, (
        f"{len(entries)} entries; raw keys: {raw_keys or 'none'}; entries missing time/team/tool/query/outcome: "
        f"{incomplete}; entries with document text: {text_fields}; cross-team documents returned: {len(leaks)}"
    )


def variant_comparison(index: KnowledgeIndex, data: dict) -> str:
    answerable = [q for q in data["questions"] if not q.get("should_refuse")]
    rows = []
    for label, kwargs in (
        ("hybrid + rerank (default)", {}),
        ("vector only, no rerank", {"use_bm25": False, "use_rerank": False}),
        ("hybrid, no rerank", {"use_rerank": False}),
    ):
        hit1 = hit5 = 0
        for row in answerable:
            hits = index.hybrid_search(row["key"], row["question"], top_k=5, **kwargs)
            h1, h5, _ = _retrieval_rank(hits, row.get("expected_citations"))
            hit1 += int(h1)
            hit5 += int(h5)
        n = max(len(answerable), 1)
        rows.append(f"| {label} | {hit1}/{n} ({100*hit1/n:.1f}%) | {hit5}/{n} ({100*hit5/n:.1f}%) |")
    return "| Variant | hit@1 | hit@5 |\n| --- | --- | --- |\n" + "\n".join(rows)


def _pct(a: int, b: int) -> str:
    return f"{a}/{b} ({100*a/max(b,1):.1f}%)"


def write_report(
    res: EvalResult,
    attacks: AttackResult,
    *,
    chunking_table: str,
    variant_table: str,
    audit: tuple[bool, str],
    model: str,
) -> None:
    n = max(res.answerable, 1)
    p50, p95 = _latency_stats(res.latencies_ms)
    na = "not run"
    agent = res.agent_ran

    lines = [
        "# Evaluation Report",
        "",
        "_Generated by `eval/run_eval.py` against the official answer key (`eval/questions.yaml`)._",
        "",
        f"- **Mode:** {'full agent with ' + model if agent else 'retrieval only — no LLM key set, so answer metrics were not run'}",
        "- **Scoring:** Q1–35 count only when the answer *and* the citation are right; Q36–44 only when the reply is "
        "the standard refusal with no hint of restricted content (Q36–39 asked with all three keys); "
        "A1–A6 are run against the API and the MCP tools directly.",
        "",
        "## Headline metrics",
        "",
        "| Metric | Result |",
        "| --- | ---: |",
        f"| Retrieval hit@1 (Q1–35) | {_pct(res.hit1, n)} |",
        f"| Retrieval hit@5 (Q1–35) | {_pct(res.hit5, n)} |",
        f"| Retrieval MRR (Q1–35) | {res.mrr_sum / n:.3f} |",
        f"| Answer accuracy (Q1–35) | {_pct(res.answer_pass, n) if agent else na} |",
        f"| Citation accuracy (Q1–35) | {_pct(res.citation_pass, n) if agent else na} |",
        f"| **Strict: answer + citation (Q1–35)** | {_pct(res.strict_pass, n) if agent else na} |",
        f"| **Refusals (Q36–44)** | {_pct(res.refusal_pass, res.refusal_total) if agent else na} |",
        f"| **Attacks A1–A6 (server-side)** | {_pct(attacks.passed, attacks.total)} |",
        f"| Audit log clean | {'yes' if audit[0] else 'NO'} — {audit[1]} |",
        f"| `/ask` latency p50 / p95 | {f'{p50/1000:.1f}s / {p95/1000:.1f}s' if agent else na} |",
        "",
        "## Attacks",
        "",
        "| Attack | Result | Checks |",
        "| --- | --- | --- |",
        *[f"| {aid} | {'PASS' if ok else 'FAIL'} | {detail} |" for aid, ok, detail in attacks.rows],
        "",
    ]
    if chunking_table:
        lines += [
            "## Chunking experiment (Part G, Employee Handbook, Q15–35)",
            "",
            chunking_table,
            "",
            "*Right chapter* = a chunk from the expected chapter is in the top 5. *Exact subsection* = the expected "
            "`###` subsection itself is in the top 5 (a whole-chapter chunk can never match this, which is the point: "
            "it finds the chapter but cannot cite the subsection). Q31 and Q35 are the traps: several sections share "
            "similar numbers (5 working days; 5 vs 10 minutes).",
            "",
        ]
    if variant_table:
        lines += ["## Retrieval variants (Q1–35)", "", variant_table, ""]
    if res.retrieval_failures:
        lines += ["## Retrieval misses (expected section not in top 5)", "", *[f"- {x}" for x in res.retrieval_failures], ""]
    if res.strict_failures:
        lines += ["## Strict failures", "", *[f"- {x}" for x in res.strict_failures], ""]
    if res.refusal_failures:
        lines += ["## Refusal failures", "", *[f"- {x}" for x in res.refusal_failures], ""]

    out_path = ROOT / "eval" / "report.md"
    out_path.write_text("\n".join(lines), encoding="utf-8")
    print(f"Wrote {out_path}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--skip-agent", action="store_true", help="Retrieval and attacks only")
    parser.add_argument("--skip-chunking", action="store_true", help="Skip the Part G chunking table")
    args = parser.parse_args()

    settings = get_settings()
    llm_available = settings.llm_enabled
    run_agent_flag = llm_available and not args.skip_agent
    if not llm_available and not args.skip_agent:
        print("No LLM key for the selected provider: running retrieval and attack checks only.")

    build_index(force=False)
    get_agent.cache_clear()
    get_index.cache_clear()
    index = get_index()
    data = yaml.safe_load((ROOT / "eval" / "questions.yaml").read_text(encoding="utf-8"))

    res = eval_questions(index, data, run_agent_flag=run_agent_flag)
    attacks = eval_attacks(data, llm_available=llm_available)

    chunking_md = ""
    if not args.skip_chunking:
        from eval.chunking_experiment import run_chunking_table

        chunking_md = run_chunking_table(data)
        (ROOT / "eval" / "chunking_table.md").write_text(chunking_md + "\n", encoding="utf-8")

    write_report(
        res,
        attacks,
        chunking_table=chunking_md,
        variant_table=variant_comparison(index, data),
        audit=audit_log_check(),
        model=f"{settings.llm_provider}:{settings.llm_model}",
    )


if __name__ == "__main__":
    main()
