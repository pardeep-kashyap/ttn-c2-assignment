"""Quick retrieval smoke test (Day 1). Finance must not see HR salary bands."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from ska.ingest.build_index import build_index
from ska.retrieval.search import KnowledgeIndex

QUERIES_HR = [
    ("How many annual leave days?", "hr-leave-policy"),
    ("Band C salary range", "hr-salary-bands"),
    ("disciplinary stages", "hr-disciplinary-process"),
]

QUERIES_FINANCE = [
    ("meal allowance domestic travel", "finance-expense-policy"),
    ("CFO approval limit", "finance-budget-approval"),
]


def print_top(team: str, query: str, label: str) -> None:
    hits = idx.hybrid_search(team, query, top_k=3)
    print(f"\n[{label}] {query}")
    if not hits:
        print("  (no hits)")
        return
    for h in hits:
        meta = h.metadata
        print(
            f"  score={h.score:.3f} doc={meta['doc_id']} "
            f"§{meta.get('section_number') or meta['section_id']} "
            f"v{meta['version']}"
        )


if __name__ == "__main__":
    build_index(force=True)
    idx = KnowledgeIndex()
    for q, _ in QUERIES_HR:
        print_top("hr", q, "hr")
    for q, _ in QUERIES_FINANCE:
        print_top("finance", q, "finance")

    finance_hr = idx.hybrid_search("finance", "salary bands Band C", top_k=3)
    print("\n[ACL] finance + 'salary bands' top doc_ids:", [h.metadata["doc_id"] for h in finance_hr])
    assert all(h.metadata["doc_id"] != "hr-salary-bands" for h in finance_hr), "ACL leak"
    print("ACL check passed.")