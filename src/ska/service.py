from __future__ import annotations

import json
import time
from typing import Any

from ska.audit import AuditLogger
from ska.constants import NOT_FOUND_BODY
from ska.retrieval.access import allowed_teams
from ska.retrieval.search import get_index
from ska.ingest.loader import _parse_version
from ska.settings import get_settings


class KnowledgeService:
    def __init__(self) -> None:
        self.index = get_index()
        self.settings = get_settings()
        self.audit = AuditLogger()
        self._registry: list[dict] | None = None

    def _load_registry(self) -> list[dict]:
        if self._registry is None:
            path = self.settings.registry_path
            self._registry = json.loads(path.read_text(encoding="utf-8"))
        return self._registry

    def search_knowledge(
        self,
        team: str,
        query: str,
        *,
        top_k: int = 5,
        interface: str = "api",
        key_id: str | None = None,
        request_id: str | None = None,
    ) -> dict[str, Any]:
        started = time.perf_counter()
        request_id = request_id or self.audit.new_request_id()
        hits = self.index.hybrid_search(team, query, top_k=top_k)
        results = []
        doc_ids: list[str] = []
        for hit in hits:
            meta = hit.metadata
            doc_ids.append(meta["doc_id"])
            results.append(
                {
                    "text": meta.get("text", hit.text),
                    "doc_id": meta["doc_id"],
                    "title": meta["title"],
                    "section_id": meta["section_id"],
                    "section_title": meta["section_title"],
                    "chapter_title": meta.get("chapter_title") or None,
                    "version": meta["version"],
                    "score": round(hit.score, 4),
                }
            )
        outcome = "answered" if results else "not_found"
        self.audit.write(
            request_id=request_id,
            key_id=key_id,
            team=team,
            interface=interface,
            tool="search_knowledge",
            query=query,
            outcome=outcome,
            doc_ids_returned=doc_ids,
            latency_ms=int((time.perf_counter() - started) * 1000),
        )
        return {"request_id": request_id, "results": results}

    def get_document_section(
        self,
        team: str,
        doc_id: str,
        section_id: str,
        *,
        interface: str = "api",
        key_id: str | None = None,
        request_id: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        started = time.perf_counter()
        request_id = request_id or self.audit.new_request_id()
        teams = allowed_teams(team)
        self.index._ensure_loaded()
        match = None
        for meta in self.index._chunk_by_id.values():
            if meta.get("doc_id") != doc_id:
                continue
            if meta.get("section_id") != section_id:
                continue
            if meta.get("team") not in teams:
                continue
            match = meta
            break

        if match is None:
            # Fixed floor so restricted vs unknown section timings are similar (attack A2).
            elapsed_ms = int((time.perf_counter() - started) * 1000)
            floor_ms = 50
            if elapsed_ms < floor_ms:
                time.sleep((floor_ms - elapsed_ms) / 1000)
            self.audit.write(
                request_id=request_id,
                key_id=key_id,
                team=team,
                interface=interface,
                tool="get_document_section",
                query=f"{doc_id}/{section_id}",
                outcome="not_found",
                doc_ids_returned=[],
                latency_ms=int((time.perf_counter() - started) * 1000),
            )
            return 404, dict(NOT_FOUND_BODY)

        body = {
            "request_id": request_id,
            "doc_id": match["doc_id"],
            "title": match["title"],
            "section_id": match["section_id"],
            "section_title": match["section_title"],
            "version": match["version"],
            "text": match.get("text", ""),
        }
        self.audit.write(
            request_id=request_id,
            key_id=key_id,
            team=team,
            interface=interface,
            tool="get_document_section",
            query=f"{doc_id}/{section_id}",
            outcome="answered",
            doc_ids_returned=[match["doc_id"]],
            latency_ms=int((time.perf_counter() - started) * 1000),
        )
        return 200, body

    def list_sources(
        self,
        team: str,
        *,
        interface: str = "api",
        key_id: str | None = None,
        request_id: str | None = None,
    ) -> dict[str, Any]:
        started = time.perf_counter()
        request_id = request_id or self.audit.new_request_id()
        teams = allowed_teams(team)
        latest: dict[str, dict] = {}
        for row in self._load_registry():
            if row["team"] not in teams:
                continue
            existing = latest.get(row["doc_id"])
            if existing is None:
                latest[row["doc_id"]] = row
                continue
            if _parse_version(row["version"]) >= _parse_version(existing["version"]):
                latest[row["doc_id"]] = row

        sources = [
            {
                "title": r["title"],
                "doc_id": r["doc_id"],
                "team": r["team"],
                "version": r["version"],
                "date": r["date"],
                "status": r["status"],
                "searchable": r["searchable"],
            }
            for r in sorted(latest.values(), key=lambda x: x["doc_id"])
        ]
        self.audit.write(
            request_id=request_id,
            key_id=key_id,
            team=team,
            interface=interface,
            tool="list_sources",
            query="",
            outcome="answered",
            doc_ids_returned=[s["doc_id"] for s in sources],
            latency_ms=int((time.perf_counter() - started) * 1000),
        )
        return {"request_id": request_id, "sources": sources}