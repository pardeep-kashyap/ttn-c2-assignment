from __future__ import annotations

import json
import logging
from functools import lru_cache

import numpy as np
from rank_bm25 import BM25Okapi
from sentence_transformers import SentenceTransformer

from ska.retrieval.access import allowed_teams
from ska.retrieval.rerank import RankedHit, Reranker
from ska.settings import Settings, get_settings

logger = logging.getLogger(__name__)


# Models are shared by every KnowledgeIndex in the process (API, MCP, eval variants),
# so each is loaded into memory once.
@lru_cache(maxsize=2)
def _load_embedder(model_name: str) -> SentenceTransformer:
    return SentenceTransformer(model_name)


@lru_cache(maxsize=1)
def _load_reranker() -> Reranker:
    return Reranker()


class KnowledgeIndex:
    """NumPy vector store + BM25 hybrid search with team filter before ranking."""

    def __init__(self, settings: Settings | None = None) -> None:
        self.settings = settings or get_settings()
        self._embedder: SentenceTransformer | None = None
        self._reranker: Reranker | None = None
        self._bm25: BM25Okapi | None = None
        self._bm25_ids: list[str] = []
        self._chunk_ids: list[str] = []
        self._chunk_by_id: dict[str, dict] = {}
        self._embeddings: np.ndarray | None = None

    def _ensure_loaded(self) -> None:
        if self._embeddings is not None:
            return
        data_dir = self.settings.ska_data_dir
        emb_path = data_dir / "embeddings.npy"
        if not emb_path.exists():
            raise FileNotFoundError(
                f"Search index missing at {data_dir}. Run build_index first."
            )
        self._embeddings = np.load(emb_path)
        self._chunk_ids = json.loads((data_dir / "chunk_ids.json").read_text(encoding="utf-8"))

        for row in json.loads((data_dir / "chunks.json").read_text(encoding="utf-8")):
            self._chunk_by_id[row["chunk_id"]] = row

        payload = json.loads(self.settings.bm25_path.read_text(encoding="utf-8"))
        self._bm25_ids = payload["chunk_ids"]
        self._bm25 = BM25Okapi(payload["corpus_tokens"])

    @property
    def embedder(self) -> SentenceTransformer:
        if self._embedder is None:
            self._embedder = _load_embedder(self.settings.embedding_model)
        return self._embedder

    @property
    def reranker(self) -> Reranker:
        if self._reranker is None:
            self._reranker = _load_reranker()
        return self._reranker

    def _allowed_chunk_ids(self, team: str) -> set[str]:
        self._ensure_loaded()
        teams = allowed_teams(team)
        return {
            chunk_id
            for chunk_id, meta in self._chunk_by_id.items()
            if meta.get("team") in teams
        }

    def hybrid_search(
        self,
        team: str,
        query: str,
        top_k: int | None = None,
        *,
        use_bm25: bool = True,
        use_rerank: bool = True,
    ) -> list[RankedHit]:
        self._ensure_loaded()
        top_k = top_k or self.settings.default_top_k
        fetch_k = self.settings.hybrid_top_k
        allowed_ids = self._allowed_chunk_ids(team)
        if not allowed_ids:
            return []

        query_vec = self.embedder.encode([query], normalize_embeddings=True)[0]
        sims = self._embeddings @ query_vec

        vector_ranked: list[str] = []
        for row_idx in np.argsort(-sims):
            chunk_id = self._chunk_ids[int(row_idx)]
            if chunk_id not in allowed_ids:
                continue
            vector_ranked.append(chunk_id)
            if len(vector_ranked) >= fetch_k:
                break

        if not use_bm25:
            fused_ids = vector_ranked[:fetch_k]
        else:
            bm25_scores = self._bm25.get_scores(query.lower().split())
            bm25_ranked = sorted(
                zip(self._bm25_ids, bm25_scores),
                key=lambda x: x[1],
                reverse=True,
            )[:fetch_k]

            fused: dict[str, float] = {}
            for rank, chunk_id in enumerate(vector_ranked):
                fused[chunk_id] = fused.get(chunk_id, 0.0) + 1.0 / (60 + rank)

            for rank, (chunk_id, _score) in enumerate(bm25_ranked):
                if chunk_id not in allowed_ids:
                    continue
                fused[chunk_id] = fused.get(chunk_id, 0.0) + 1.0 / (60 + rank)

            fused_ids = sorted(fused.keys(), key=lambda cid: fused[cid], reverse=True)[:fetch_k]

        candidates: list[RankedHit] = []
        for chunk_id in fused_ids:
            meta = dict(self._chunk_by_id[chunk_id])
            text = meta.get("text", "")
            score = fused.get(chunk_id, 0.0) if use_bm25 else 0.0
            candidates.append(RankedHit(chunk_id=chunk_id, score=score, text=text, metadata=meta))

        if not use_rerank:
            return candidates[:top_k]
        ranked = self.reranker.rerank(query, candidates, top_k=len(candidates))
        # Summary sections (FAQ, glossary, appendices) restate facts from the main sections;
        # rank them slightly lower so the authoritative section is cited first.
        penalty = self.settings.summary_section_penalty
        if penalty < 1.0:
            for hit in ranked:
                if hit.metadata.get("is_summary"):
                    hit.score *= penalty
            ranked.sort(key=lambda h: h.score, reverse=True)
        return ranked[:top_k]


@lru_cache(maxsize=1)
def get_index() -> KnowledgeIndex:
    return KnowledgeIndex()