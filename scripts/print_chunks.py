"""Print chunk counts and sample handbook subsections for manual review."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from ska.constants import HANDBOOK_DOC_ID
from ska.ingest.chunker import chunk_documents
from ska.ingest.loader import load_all_documents, pick_searchable_documents


def main() -> None:
    docs_dir = ROOT / "sample-docs"
    docs = load_all_documents(docs_dir)
    searchable = pick_searchable_documents(docs)
    chunks = chunk_documents(searchable)
    handbook = [c for c in chunks if c.doc_id == HANDBOOK_DOC_ID]
    print(f"Searchable documents: {len(searchable)} / {len(docs)} files")
    print(f"Total chunks: {len(chunks)} (handbook: {len(handbook)})")
    print("\nSample handbook subsections:")
    for c in handbook[:8]:
        print(f"  - {c.section_number or '?'} {c.section_title} [{c.section_id}]")


if __name__ == "__main__":
    main()