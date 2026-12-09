from __future__ import annotations

from tests.conftest import GENERAL_KEY, REVOKED_KEY, auth_headers


def test_mcp_a5_missing_key(mcp_client):
    resp = mcp_client.post("/mcp", json={})
    assert resp.status_code == 401


def test_mcp_a6_revoked_key(mcp_client):
    resp = mcp_client.post("/mcp", json={}, headers=auth_headers(REVOKED_KEY))
    assert resp.status_code == 401


def test_mcp_a6_invalid_key(mcp_client):
    resp = mcp_client.post("/mcp", json={}, headers=auth_headers("ska-not-a-real-key"))
    assert resp.status_code == 401


def test_mcp_health_not_blocked(mcp_client):
    # MCP app may not expose /health; auth middleware skips /health if added later.
    resp = mcp_client.get("/health")
    assert resp.status_code in (200, 404)