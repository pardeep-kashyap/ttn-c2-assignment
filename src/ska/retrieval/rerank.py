from __future__ import annotations

import math
from dataclasses import dataclass

import torch
from sentence_transformers import CrossEncoder

from ska.settings import get_settings


@dataclass
class RankedHit:
    chunk_id: str
    score: float
    text: str
    metadata: dict


def _sigmoid(x: float) -> float:
    return 1.0 / (1.0 + math.exp(-x)) if x >= 0 else math.exp(x) / (1.0 + math.exp(x))


class Reranker:
    def __init__(self) -> None:
        settings = get_settings()
        # max_length caps tokens per (question, passage) pair: faster, and our chunks are short.
        self._model = CrossEncoder(settings.reranker_model, max_length=settings.reranker_max_length)
        self.threshold = settings.rerank_score_threshold

    def rerank(self, query: str, candidates: list[RankedHit], top_k: int) -> list[RankedHit]:
        if not candidates:
            return []
        pairs = [(query, c.text) for c in candidates]
        # Raw scores, then our own sigmoid: every reranker model gives 0..1 scores this way,
        # so the thresholds in settings mean the same thing whichever model is configured.
        # Small batches keep peak memory low.
        raw = self._model.predict(pairs, batch_size=8, activation_fn=torch.nn.Identity())
        scored = [
            RankedHit(
                chunk_id=c.chunk_id,
                score=_sigmoid(float(s)),
                text=c.text,
                metadata=c.metadata,
            )
            for c, s in zip(candidates, raw)
        ]
        scored.sort(key=lambda h: h.score, reverse=True)
        return scored[:top_k]
