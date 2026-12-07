from __future__ import annotations

import json
import logging
from pathlib import Path

import numpy as np
from sentence_transformers import SentenceTransformer

from ska.ingest.chunker import Chunk, chunk_documents
from ska.ingest.loader import (
    build_document_registry,
    load_all_documents,
    pick_searchable_documents,
)
from ska.settings import Settings, get_settings

logger = logging.getLogger(__name__)


def _tokenize(text: str) -> list[str]:
    return text.lower().split()


def build_index(settings: Settings | None = None, force: bool = False) -> None:
    settings = settings or get_settings()
    settings.ska_data_dir.mkdir(parents=True, exist_ok=True)

    marker = settings.ska_data_dir / ".index_built"
    if marker.exists() and not force:
        logger.info("Index already exists at %s (use force=True to rebuild)", settings.ska_data_dir)
        return

    docs = load_all_documents(settings.ska_docs_dir)
    registry = build_document_registry(docs)
    searchable_docs = pick_searchable_documents(docs)
    chunks = chunk_documents(searchable_docs, mode=settings.chunking_mode)  # type: ignore[arg-type]
    if not chunks:
        raise RuntimeError("No chunks produced from documents")

    logger.info("Embedding %d chunks from %d searchable documents", len(chunks), len(searchable_docs))
    model = SentenceTransformer(settings.embedding_model)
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
        "text": chunk.text,
    }


def _chunk_record(chunk: Chunk) -> dict:
    return {
        "chunk_id": chunk.chunk_id,
        **{k: v for k, v in _chunk_metadata(chunk).items()},
    }


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    build_index(force=True)


if __name__ == "__main__":
    main()