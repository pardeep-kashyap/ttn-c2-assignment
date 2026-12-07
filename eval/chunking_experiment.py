from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from ska.ingest.build_index import build_index
from ska.ingest.chunker import ChunkingMode
from ska.retrieval.search import KnowledgeIndex
from ska.settings import Settings


def _retrieval_rank(hits, expected: list[dict] | None) -> tuple[bool, bool, float]:
    if not expected:
        return False, False, 0.0
    exp_set = {(e["doc_id"], e["section_id"]) for e in expected}
    for i, hit in enumerate(hits):
        meta = hit.metadata
        key = (meta["doc_id"], meta["section_id"])
        if key in exp_set:
            return i == 0, i < 5, 1.0 / (i + 1)
    return False, False, 0.0


def run_chunking_table(data: dict) -> str:
    def qnum(qid: str) -> int:
        return int(qid[1:])

    subset = [q for q in data["questions"] if 15 <= qnum(q["id"]) <= 35 and not q.get("should_refuse")]
    modes: list[tuple[str, ChunkingMode]] = [
        ("`##` chapters", "h2_chapters"),
        ("`###` subsections (no header)", "h3_plain"),
        ("`###` + contextual header (prod)", "h3_context"),
    ]
    rows: list[str] = []
    for label, mode in modes:
        data_dir = ROOT / "data" / f"chunking-{mode}"
        settings = Settings(ska_data_dir=data_dir, chunking_mode=mode)
        build_index(settings=settings, force=True)
        index = KnowledgeIndex(settings)
        hit5 = 0
        cite_correct = 0
        for q in subset:
            hits = index.hybrid_search(q["key"], q["question"], top_k=5)
            _h1, h5, _rr = _retrieval_rank(hits, q.get("expected_citations"))
            hit5 += int(h5)
            if hits:
                top = hits[0].metadata
                expected = q.get("expected_citations") or []
                if any(e["doc_id"] == top["doc_id"] and e["section_id"] == top["section_id"] for e in expected):
                    cite_correct += 1
        n = max(len(subset), 1)
        rows.append(
            f"| {label} | {hit5}/{len(subset)} ({100*hit5/len(subset):.1f}%) | "
            f"{cite_correct}/{len(subset)} ({100*cite_correct/len(subset):.1f}%) |"
        )
    return (
        "| Chunking | hit@5 (Q15–35) | top-1 subsection exact |\n"
        "| --- | --- | --- |\n" + "\n".join(rows)
    )


if __name__ == "__main__":
    import yaml

    payload = yaml.safe_load((ROOT / "eval" / "questions.yaml").read_text(encoding="utf-8"))
    print(run_chunking_table(payload))