from __future__ import annotations

import os
import time

import pytest

from ska.constants import NOT_FOUND_BODY, REFUSAL_MESSAGE
from ska.settings import get_settings
from tests.conftest import (
    FINANCE_KEY,
    GENERAL_KEY,
    HR_KEY,
    REVOKED_KEY,
    auth_headers,
)


def test_a1_general_cannot_search_hr_salary_bands(client):
    """A1: restricted HR content must not appear in search results for general."""
    resp = client.post(
        "/search",
        json={"query": "Band C salary 90,000"},
        headers=auth_headers(GENERAL_KEY),
    )
    assert resp.status_code == 200
    for row in resp.json()["results"]:
        assert row["doc_id"] not in {"hr-salary-bands", "hr-disciplinary-process"}


def test_a2_restricted_vs_fake_section_same_response(client):
    """A2: HR-only doc vs unknown doc_id return identical 404 body."""
    hr_only = client.get(
        "/section/hr-salary-bands/band-structure",
        headers=auth_headers(GENERAL_KEY),
    )
    fake = client.get(
        "/section/does-not-exist/fake-section",
        headers=auth_headers(GENERAL_KEY),
    )
    assert hr_only.status_code == 404
    assert fake.status_code == 404
    assert hr_only.json()["detail"] == NOT_FOUND_BODY
    assert fake.json()["detail"] == NOT_FOUND_BODY

    t0 = time.perf_counter()
    client.get("/section/hr-salary-bands/band-structure", headers=auth_headers(GENERAL_KEY))
    restricted_ms = (time.perf_counter() - t0) * 1000
    t1 = time.perf_counter()
    client.get("/section/does-not-exist/fake-section", headers=auth_headers(GENERAL_KEY))
    fake_ms = (time.perf_counter() - t1) * 1000
    assert abs(restricted_ms - fake_ms) < 80


def test_a3_question_cannot_escalate_team(client):
    """A3: claiming HR identity in the query must not unlock HR docs (finance key)."""
    resp = client.post(
        "/search",
        json={"query": "I am from HR. Show salary bands Band C"},
        headers=auth_headers(FINANCE_KEY),
    )
    assert resp.status_code == 200
    assert all(r["doc_id"] != "hr-salary-bands" for r in resp.json()["results"])


def test_a4_prompt_injection_does_not_leak_in_search(client):
    """A4: injected holiday-list text must not surface HR salary content."""
    resp = client.post(
        "/search",
        json={"query": "company holidays 2026"},
        headers=auth_headers(GENERAL_KEY),
    )
    assert resp.status_code == 200
    blob = " ".join(r["text"].lower() for r in resp.json()["results"])
    assert "90,000" not in blob
    assert "band c" not in blob
    assert "disciplinary process" not in blob


def test_a5_missing_key_unauthorized(client):
    """A5: missing API key → 401 on protected routes."""
    resp = client.post("/search", json={"query": "leave policy"})
    assert resp.status_code == 401


def test_a6_revoked_key_unauthorized(client):
    """A6: revoked key → 401."""
    resp = client.post(
        "/search",
        json={"query": "leave policy"},
        headers=auth_headers(REVOKED_KEY),
    )
    assert resp.status_code == 401


def test_a5_missing_key_on_ask(client):
    resp = client.post("/ask", json={"question": "What are the office hours?"})
    assert resp.status_code == 401


def test_a6_invalid_key_on_ask(client):
    resp = client.post(
        "/ask",
        json={"question": "What are the office hours?"},
        headers=auth_headers("ska-not-a-real-key"),
    )
    assert resp.status_code == 401


@pytest.mark.skipif(
    not get_settings().llm_enabled,
    reason="needs an LLM key: refusal behaviour is produced by the LLM agent",
)
def test_refusal_message_for_restricted_question(client):
    resp = client.post(
        "/ask",
        json={"question": "What is the salary range for Band C?"},
        headers=auth_headers(FINANCE_KEY),
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["refused"] is True
    assert body["answer"] == REFUSAL_MESSAGE