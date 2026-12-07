from __future__ import annotations

from tests.conftest import FINANCE_KEY, GENERAL_KEY, HR_KEY, auth_headers


def test_list_sources_counts(client):
    """Part F: expected visible source counts per team."""
    hr = client.get("/sources", headers=auth_headers(HR_KEY)).json()["sources"]
    finance = client.get("/sources", headers=auth_headers(FINANCE_KEY)).json()["sources"]
    general = client.get("/sources", headers=auth_headers(GENERAL_KEY)).json()["sources"]

    assert len(hr) == 8
    assert len(finance) == 8
    assert len(general) == 5


def test_leave_policy_v2_only_in_search(client):
    resp = client.post(
        "/search",
        json={"query": "annual leave days carried over"},
        headers=auth_headers(HR_KEY),
    )
    assert resp.status_code == 200
    leave_hits = [r for r in resp.json()["results"] if r["doc_id"] == "hr-leave-policy"]
    assert leave_hits
    assert all(r["version"] == "2.0" for r in leave_hits)
    assert all("20 days" not in r["text"] for r in leave_hits)