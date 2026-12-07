from __future__ import annotations

from tests.conftest import FINANCE_KEY, read_audit_lines, auth_headers


def test_audit_log_has_no_raw_keys(client, audit_path):
    client.post(
        "/search",
        json={"query": "expense policy"},
        headers=auth_headers(FINANCE_KEY),
    )
    lines = read_audit_lines(audit_path)
    assert lines
    raw_blob = audit_path.read_text(encoding="utf-8")
    assert "ska-finance-dev" not in raw_blob
    assert FINANCE_KEY not in raw_blob
    for entry in lines:
        assert entry.get("key_id") == "finance-demo"
        assert "text" not in entry