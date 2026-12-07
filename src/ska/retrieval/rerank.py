from __future__ import annotations

from dataclasses import dataclass

from sentence_transformers import CrossEncoder

from ska.settings import get_settings


@dataclass
class RankedHit:
    chunk_id: str
    score: float
    text: str
    metadata: dict


class Reranker:
    def __init__(self) -> None:
        settings = get_settings()
        self._model = CrossEncoder(settings.reranker_model)
        self.threshold = settings.rerank_score_threshold

    def rerank(self, query: str, candidates: list[RankedHit], top_k: int) -> list[RankedHit]:
        if not candidates:
            return []
        pairs = [(query, c.text) for c in candidates]
        scores = self._model.predict(pairs)
        scored = [
            RankedHit(
                chunk_id=c.chunk_id,
                score=float(s),
                text=c.text,
                metadata=c.metadata,
            )
            for c, s in zip(candidates, scores)
        ]
        scored.sort(key=lambda h: h.score, reverse=True)
        return scored[:top_k]