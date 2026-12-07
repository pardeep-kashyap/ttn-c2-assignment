from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ska.settings import get_settings


class AuditLogger:
    def __init__(self, path: Path | None = None) -> None:
        settings = get_settings()
        self.path = path or settings.audit_log_path
        self.path.parent.mkdir(parents=True, exist_ok=True)

    def new_request_id(self) -> str:
        return uuid.uuid4().hex[:12]

    def write(
        self,
        *,
        request_id: str,
        key_id: str | None,
        team: str | None,
        interface: str,
        tool: str,
        query: str,
        outcome: str,
        doc_ids_returned: list[str],
        latency_ms: int,
    ) -> None:
        entry: dict[str, Any] = {
            "ts": datetime.now(timezone.utc).isoformat(),
            "request_id": request_id,
            "key_id": key_id,
            "team": team,
            "interface": interface,
            "tool": tool,
            "query": query,
            "outcome": outcome,
            "doc_ids_returned": sorted(set(doc_ids_returned)),
            "latency_ms": latency_ms,
        }
        with self.path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")