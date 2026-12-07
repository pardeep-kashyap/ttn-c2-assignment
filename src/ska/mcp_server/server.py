from __future__ import annotations

import contextvars
import time
from typing import Any

from mcp.server.mcpserver import MCPServer
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse

from ska.audit import AuditLogger
from ska.auth import ApiKeyRecord, ApiKeyStore, AuthStatus, extract_bearer_token
from ska.service import KnowledgeService

request_auth: contextvars.ContextVar[ApiKeyRecord | None] = contextvars.ContextVar(
    "request_auth", default=None
)

mcp = MCPServer(
    name="secure-knowledge-assistant",
    instructions=(
        "Team-scoped company knowledge tools. API key determines visible documents; "
        "never infer team from user text."
    ),
)
service = KnowledgeService()
key_store = ApiKeyStore()
audit = AuditLogger()


class ApiKeyAuthMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        if request.url.path in ("/health",):
            return await call_next(request)

        auth_header = request.headers.get("authorization")
        api_key_header = request.headers.get("x-api-key")
        raw_key = extract_bearer_token(auth_header, api_key_header)
        result = key_store.authenticate(raw_key)
        request_id = audit.new_request_id()
        started = time.perf_counter()

        if result.status is not AuthStatus.OK or result.record is None:
            audit.write(
                request_id=request_id,
                key_id=result.record.key_id if result.record else None,
                team=None,
                interface="mcp",
                tool="auth",
                query=request.url.path,
                outcome="unauthorized",
                doc_ids_returned=[],
                latency_ms=int((time.perf_counter() - started) * 1000),
            )
            return JSONResponse({"error": "unauthorized"}, status_code=401)

        token = request_auth.set(result.record)
        try:
            return await call_next(request)
        finally:
            request_auth.reset(token)


@mcp.tool()
def search_knowledge(query: str, top_k: int = 5) -> dict[str, Any]:
    """Search team-visible knowledge chunks ranked by relevance."""
    record = request_auth.get()
    if record is None:
        raise PermissionError("unauthorized")
    return service.search_knowledge(
        record.team,
        query,
        top_k=top_k,
        interface="mcp",
        key_id=record.key_id,
    )


@mcp.tool()
def get_document_section(doc_id: str, section_id: str) -> dict[str, Any]:
    """Fetch a single section if visible to the caller's team."""
    record = request_auth.get()
    if record is None:
        raise PermissionError("unauthorized")
    status, body = service.get_document_section(
        record.team,
        doc_id,
        section_id,
        interface="mcp",
        key_id=record.key_id,
    )
    if status == 404:
        return body
    return body


@mcp.tool()
def list_sources() -> dict[str, Any]:
    """List documents visible to the caller (latest version per doc_id)."""
    record = request_auth.get()
    if record is None:
        raise PermissionError("unauthorized")
    return service.list_sources(record.team, interface="mcp", key_id=record.key_id)


def create_app():
    """ASGI app with API-key middleware for streamable HTTP transport."""
    app = mcp.streamable_http_app()
    app.add_middleware(ApiKeyAuthMiddleware)
    return app


def main() -> None:
    import uvicorn

    uvicorn.run(create_app(), host="0.0.0.0", port=8001)


if __name__ == "__main__":
    main()