from __future__ import annotations

import hashlib
import json
import logging
from pathlib import Path

import numpy as np

from ska.ingest.chunker import Chunk, chunk_documents
from ska.ingest.loader import (
    build_document_registry,
    load_all_documents,
    pick_searchable_documents,
)
from ska.settings import Settings, get_settings

logger = logging.getLogger(__name__)

# Bump when the on-disk index layout or chunking logic changes, to force a rebuild.
INDEX_FORMAT = "3"  # 3: chapter_title + is_summary in chunk metadata


def _tokenize(text: str) -> list[str]:
    return text.lower().split()


def index_fingerprint(settings: Settings) -> str:
    """Hash of everything the index depends on, so it is rebuilt only when one of them changes."""
    h = hashlib.sha256()
    h.update(f"{settings.chunking_mode}|{settings.embedding_model}|{INDEX_FORMAT}".encode())
    for path in sorted(Path(settings.ska_docs_dir).glob("*.md")):
        h.update(path.name.encode())
        h.update(path.read_bytes().replace(b"\r\n", b"\n"))
    return h.hexdigest()


def _index_is_current(marker: Path, fingerprint: str) -> bool:
    if not marker.exists():
        return False
    try:
        return json.loads(marker.read_text(encoding="utf-8")).get("fingerprint") == fingerprint
    except (ValueError, OSError):
        return False


def build_index(settings: Settings | None = None, force: bool = False) -> None:
    settings = settings or get_settings()
    settings.ska_data_dir.mkdir(parents=True, exist_ok=True)

    marker = settings.ska_data_dir / ".index_built"
    fingerprint = index_fingerprint(settings)
    if not force and _index_is_current(marker, fingerprint):
        logger.info("Index at %s is up to date; skipping rebuild", settings.ska_data_dir)
        return
    # Remove the marker first: if the build is interrupted, the next start rebuilds.
    marker.unlink(missing_ok=True)

    docs = load_all_documents(settings.ska_docs_dir)
    registry = build_document_registry(docs)
    searchable_docs = pick_searchable_documents(docs)
    chunks = chunk_documents(searchable_docs, mode=settings.chunking_mode)  # type: ignore[arg-type]
    if not chunks:
        raise RuntimeError("No chunks produced from documents")

    logger.info("Embedding %d chunks from %d searchable documents", len(chunks), len(searchable_docs))
    from ska.retrieval.search import _load_embedder  # shared, loaded once per process

    model = _load_embedder(settings.embedding_model)
    embeddings = model.encode(
        [c.embed_text for c in chunks],
        show_progress_bar=True,
        normalize_embeddings=True,
    )

    ids = [c.chunk_id for c in chunks]
    np.save(settings.ska_data_dir / "embeddings.npy", embeddings)
    (settings.ska_data_dir / "chunk_ids.json").write_text(json.dumps(ids), encoding="utf-8")

    corpus_tokens = [_tokenize(c.embed_text) for c in chunks]
    bm25_payload = {
        "chunk_ids": ids,
        "corpus_tokens": corpus_tokens,
    }
    settings.bm25_path.write_text(json.dumps(bm25_payload), encoding="utf-8")

    settings.registry_path.write_text(json.dumps(registry, indent=2), encoding="utf-8")
    chunks_path = settings.ska_data_dir / "chunks.json"
    chunks_path.write_text(
        json.dumps([_chunk_record(c) for c in chunks], indent=2),
        encoding="utf-8",
    )

    marker.write_text(
        json.dumps(
            {
                "fingerprint": fingerprint,
                "chunk_count": len(chunks),
                "searchable_doc_ids": sorted({c.doc_id for c in chunks}),
            }
        ),
        encoding="utf-8",
    )
    logger.info("Index built: %d chunks", len(chunks))


def _chunk_metadata(chunk: Chunk) -> dict:
    return {
        "doc_id": chunk.doc_id,
        "title": chunk.title,
        "team": chunk.team,
        "version": chunk.version,
        "date": chunk.date,
        "section_id": chunk.section_id,
        "section_title": chunk.section_title,
        "section_number": chunk.section_number or "",
        "chunk_level": chunk.chunk_level,
        "injection_flag": chunk.injection_flag,
        "chapter_title": chunk.chapter_title or "",
        "is_summary": chunk.is_summary,
        "text": chunk.text,
    }


def _chunk_record(chunk: Chunk) -> dict:
    return {
        "chunk_id": chunk.chunk_id,
        **{k: v for k, v in _chunk_metadata(chunk).items()},
    }


def main() -> None:
    import argparse

    parser = argparse.ArgumentParser(description="Build the search index (skipped if already up to date).")
    parser.add_argument("--force", action="store_true", help="Rebuild even if the index is current")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    build_index(force=args.force)


if __name__ == "__main__":
    main()