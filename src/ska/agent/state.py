from __future__ import annotations

from typing import Any, TypedDict


class Citation(TypedDict):
    doc_id: str
    title: str
    section_id: str
    section_title: str
    version: str


class AgentState(TypedDict, total=False):
    question: str
    team: str
    key_id: str
    request_id: str
    interface: str
    route: str
    search_query: str
    rewrite_count: int
    retrieved: list[dict[str, Any]]
    top_score: float
    relevant: bool
    answer: str
    citations: list[Citation]
    refused: bool
    refusal_reason: str