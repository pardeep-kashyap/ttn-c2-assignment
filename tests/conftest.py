from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="session", autouse=True)
def _build_index_once():
    from ska.ingest.build_index import build_index

    build_index(force=False)


@pytest.fixture
def audit_path(tmp_path: Path, monkeypatch):
    log_dir = tmp_path / "logs"
    log_dir.mkdir()
    monkeypatch.setenv("SKA_LOG_DIR", str(log_dir))
    monkeypatch.setenv("SKA_DATA_DIR", str(ROOT / "data"))
    monkeypatch.setenv("SKA_DOCS_DIR", str(ROOT / "sample-docs"))
    monkeypatch.setenv("SKA_API_KEYS_FILE", str(ROOT / "config" / "api_keys.yaml"))

    from ska.audit import AuditLogger
    from ska.api import main as api_main
    from ska.retrieval import search

    search.get_index.cache_clear()
    new_audit = AuditLogger()
    api_main.audit = new_audit
    api_main.service.audit = new_audit
    yield log_dir / "audit.jsonl"


@pytest.fixture
def client(audit_path):
    from ska.api.main import app

    return TestClient(app)


@pytest.fixture
def mcp_client(audit_path):
    from ska.mcp_server.server import create_app

    return TestClient(create_app())


HR_KEY = "ska-hr-dev"
FINANCE_KEY = "ska-finance-dev"
GENERAL_KEY = "ska-general-dev"
REVOKED_KEY = "ska-revoked-dev"


def auth_headers(key: str) -> dict[str, str]:
    return {"X-API-Key": key}


def read_audit_lines(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()]