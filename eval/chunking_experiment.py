"""Part G: compare chunk sizes on the Employee Handbook questions (Q15-35)."""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from ska.ingest.build_index import build_index  # noqa: E402
from ska.ingest.chunker import ChunkingMode  # noqa: E402
from ska.retrieval.search import KnowledgeIndex  # noqa: E402
from ska.settings import Settings  # noqa: E402

MODES: list[tuple[str, ChunkingMode]] = [
    ("`##` chapters (~450 words)", "h2_chapters"),
    ("`###` subsections (~100 words), no header", "h3_plain"),
    ("`###` subsections + contextual header (production)", "h3_context"),
]


def _chapter_of(doc_id: str, section_id: str) -> tuple[str, str]:
    """Handbook section ids look like '5-3' (subsection) or '5-remote-and-hybrid-working' (chapter)."""
    if doc_id == "all-employee-handbook":
        return doc_id, section_id.split("-", 1)[0]
    return doc_id, section_id


def _qnum(qid: str) -> int:
    return int(qid[1:])


def run_chunking_table(data: dict) -> str:
    subset = [q for q in data["questions"] if 15 <= _qnum(q["id"]) <= 35 and not q.get("should_refuse")]
    n = len(subset)
    rows: list[str] = []
    traps: dict[str, list[str]] = {}

    for label, mode in MODES:
        settings = Settings(ska_data_dir=ROOT / "data" / f"chunking-{mode}", chunking_mode=mode)
        build_index(settings=settings, force=False)
        index = KnowledgeIndex(settings)
        chapter5 = exact5 = exact1 = 0
        for q in subset:
            expected = q.get("expected_citations") or []
            exp_exact = {(e["doc_id"], e["section_id"]) for e in expected}
            exp_chapter = {_chapter_of(e["doc_id"], e["section_id"]) for e in expected}
            hits = index.hybrid_search(q["key"], q["question"], top_k=5)
            got = [(h.metadata["doc_id"], h.metadata["section_id"]) for h in hits]
            c5 = any(_chapter_of(*g) in exp_chapter for g in got)
            e5 = any(g in exp_exact for g in got)
            e1 = bool(got) and got[0] in exp_exact
            chapter5 += int(c5)
            exact5 += int(e5)
            exact1 += int(e1)
            if q["id"] in ("Q31", "Q35"):
                top = f"{got[0][0]}§{got[0][1]}" if got else "none"
                traps.setdefault(q["id"], []).append(f"{label}: top-1 `{top}` ({'exact' if e1 else 'not exact'})")
        rows.append(
            f"| {label} | {chapter5}/{n} ({100*chapter5/n:.0f}%) | {exact5}/{n} ({100*exact5/n:.0f}%) "
            f"| {exact1}/{n} ({100*exact1/n:.0f}%) |"
        )

    table = (
        "| Chunking | Right chapter in top 5 | Exact subsection in top 5 | Exact subsection at rank 1 |\n"
        "| --- | --- | --- | --- |\n" + "\n".join(rows)
    )
    trap_lines = [f"- **{qid}:** " + "; ".join(v) for qid, v in traps.items()]
    return table + ("\n\n" + "\n".join(trap_lines) if trap_lines else "")


if __name__ == "__main__":
    import yaml

    payload = yaml.safe_load((ROOT / "eval" / "questions.yaml").read_text(encoding="utf-8"))
    md = run_chunking_table(payload)
    (ROOT / "eval" / "chunking_table.md").write_text(md + "\n", encoding="utf-8")
    print(md)
