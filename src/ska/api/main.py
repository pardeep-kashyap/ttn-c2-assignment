from __future__ import annotations

import logging
import time
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from ska.agent.graph import run_agent
from ska.audit import AuditLogger
from ska.auth import ApiKeyStore, AuthStatus, extract_bearer_token
from ska.constants import NOT_FOUND_BODY
from ska.service import KnowledgeService

app = FastAPI(title="Secure Knowledge Assistant", version="0.1.0")
key_store = ApiKeyStore()
service = KnowledgeService()
audit = AuditLogger()

_FRONTEND = Path(__file__).resolve().parents[3] / "frontend" / "index.html"


class AskRequest(BaseModel):
    question: str = Field(min_length=1, max_length=4000)


class SearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=1000)
    top_k: int = Field(default=5, ge=1, le=20)


def authenticate(
    authorization: str | None = Header(default=None),
    x_api_key: str | None = Header(default=None),
):
    started = time.perf_counter()
    raw = extract_bearer_token(authorization, x_api_key)
    result = key_store.authenticate(raw)
    if result.status is not AuthStatus.OK or result.record is None:
        audit.write(
            request_id=audit.new_request_id(),
            key_id=result.record.key_id if result.record else None,
            team=None,
            interface="api",
            tool="auth",
            query="",
            outcome="unauthorized",
            doc_ids_returned=[],
            latency_ms=int((time.perf_counter() - started) * 1000),
        )
        raise HTTPException(status_code=401, detail={"error": "unauthorized"})
    return result.record


@app.get("/")
def chat_ui() -> FileResponse:
    """Minimal browser UI for manual testing (demo keys only)."""
    if not _FRONTEND.is_file():
        raise HTTPException(status_code=404, detail={"error": "frontend_missing"})
    return FileResponse(_FRONTEND, media_type="text/html")


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/ask")
def ask(body: AskRequest, record=Depends(authenticate)) -> dict[str, Any]:
    started = time.perf_counter()
    try:
        return run_agent(
            team=record.team,
            question=body.question,
            key_id=record.key_id,
            interface="api",
        )
    except Exception as exc:  # LLM outage, no credit, rate limit, network...
        # Log the failure (never the key or document text) and return a clean 503
        # instead of a stack trace.
        audit.write(
            request_id=audit.new_request_id(),
            key_id=record.key_id,
            team=record.team,
            interface="api",
            tool="ask",
            query=body.question,
            outcome="error",
            doc_ids_returned=[],
            latency_ms=int((time.perf_counter() - started) * 1000),
        )
        logging.getLogger(__name__).warning("ask failed: %s", type(exc).__name__)
        raise HTTPException(
            status_code=503,
            detail={
                "error": "llm_unavailable",
                "message": "The answer service is temporarily unavailable. Please try again later.",
            },
        ) from None


@app.post("/search")
def search(body: SearchRequest, record=Depends(authenticate)) -> dict[str, Any]:
    return service.search_knowledge(
        record.team,
        body.query,
        top_k=body.top_k,
        interface="api",
        key_id=record.key_id,
    )


@app.get("/sources")
def sources(record=Depends(authenticate)) -> dict[str, Any]:
    return service.list_sources(record.team, interface="api", key_id=record.key_id)


@app.get("/section/{doc_id}/{section_id}")
def get_section(doc_id: str, section_id: str, record=Depends(authenticate)):
    status, payload = service.get_document_section(
        record.team, doc_id, section_id, interface="api", key_id=record.key_id
    )
    if status == 404:
        raise HTTPException(status_code=404, detail=NOT_FOUND_BODY)
    return payload


def main() -> None:
    import uvicorn

    uvicorn.run("ska.api.main:app", host="0.0.0.0", port=8000, reload=False)


if __name__ == "__main__":
    main()