from __future__ import annotations

import re
import time
from functools import lru_cache
from typing import Any, Literal

from langchain_core.messages import HumanMessage, SystemMessage
from langgraph.graph import END, StateGraph

from ska.agent.prompts import (
    GENERATION_USER_TEMPLATE,
    GRADE_PROMPT,
    REWRITE_PROMPT,
    SYSTEM_PROMPT,
    format_documents,
)
from ska.agent.llm import get_llm
from ska.agent.state import AgentState, Citation
from ska.audit import AuditLogger
from ska.constants import REFUSAL_MESSAGE
from ska.service import KnowledgeService
from ska.settings import get_settings

_CITATION_RE = re.compile(r"\[([^§\]]+?)\s*§\s*([^\]]+?)\]")
_GREETINGS = ("hi", "hello", "hey", "thanks", "thank you", "good morning", "good afternoon")
_OFF_TOPIC = ("weather", "joke", "poem", "football", "stock price", "bitcoin")


def _route_question(question: str) -> Literal["knowledge", "chitchat", "off_topic"]:
    q = question.strip().lower()
    if len(q) < 80 and any(q.startswith(g) or q == g for g in _GREETINGS):
        return "chitchat"
    if any(term in q for term in _OFF_TOPIC):
        return "off_topic"
    return "knowledge"


def _get_llm():
    return get_llm(get_settings())


def _parse_citations(answer: str, retrieved: list[dict]) -> list[Citation]:
    by_key = {
        (c["title"].strip().lower(), str(c["section_id"]).strip().lower()): c for c in retrieved
    }
    by_title_section = {
        (c["title"].strip().lower(), c["section_title"].strip().lower()): c for c in retrieved
    }
    citations: list[Citation] = []
    seen: set[tuple[str, str]] = set()
    for match in _CITATION_RE.finditer(answer):
        title = match.group(1).strip().lower()
        section = match.group(2).strip().lower()
        chunk = by_key.get((title, section)) or by_title_section.get((title, section))
        if chunk is None:
            continue
        key = (chunk["doc_id"], chunk["section_id"])
        if key in seen:
            continue
        seen.add(key)
        citations.append(
            Citation(
                doc_id=chunk["doc_id"],
                title=chunk["title"],
                section_id=chunk["section_id"],
                section_title=chunk["section_title"],
                version=chunk["version"],
            )
        )
    return citations


def _pick_offline_chunk(chunks: list[dict], question: str) -> dict:
    nums = re.findall(r"\d+", question)
    for c in chunks:
        if any(n in c.get("text", "") for n in nums):
            return c
    return chunks[0]


_NUMBER_RE = re.compile(r"\d[\d,]*(?:\.\d+)?")


def _numbers(text: str) -> set[str]:
    """Numeric tokens with thousands separators removed ('90,000' -> '90000')."""
    return {m.replace(",", "").rstrip(".") for m in _NUMBER_RE.findall(text)}


def _ungrounded_numbers(answer: str, question: str, retrieved: list[dict]) -> set[str]:
    """Numbers in the answer that appear in neither the retrieved text nor the question.

    A generic hallucination guard: the model must not invent figures (e.g. guess a salary
    range when the visible documents only say that salary bands exist).
    """
    body = _CITATION_RE.sub("", answer)  # section ids like "5-3" inside citations are not claims
    source_numbers = _numbers(question)
    for c in retrieved:
        source_numbers |= _numbers(c.get("text", ""))
        source_numbers |= _numbers(c.get("title", ""))
        source_numbers |= _numbers(str(c.get("section_id", "")).replace("-", "."))  # "5-3" -> "5.3"
    return {n for n in _numbers(body) if n not in source_numbers}


def _citations_valid(citations: list[Citation], retrieved: list[dict]) -> bool:
    allowed = {(c["doc_id"], c["section_id"]) for c in retrieved}
    if not citations:
        return False
    return all((c["doc_id"], c["section_id"]) in allowed for c in citations)


def build_graph(service: KnowledgeService | None = None, audit: AuditLogger | None = None):
    service = service or KnowledgeService()
    audit = audit or AuditLogger()
    settings = get_settings()

    def refuse(state: AgentState, reason: str) -> AgentState:
        state["refused"] = True
        state["refusal_reason"] = reason
        state["answer"] = REFUSAL_MESSAGE
        state["citations"] = []
        return state

    def route_node(state: AgentState) -> AgentState:
        state["route"] = _route_question(state["question"])
        state["search_query"] = state["question"]
        state.setdefault("rewrite_count", 0)
        return state

    def route_edge(state: AgentState) -> str:
        if state.get("route") != "knowledge":
            return "refuse"
        return "retrieve"

    def retrieve_node(state: AgentState) -> AgentState:
        resp = service.search_knowledge(
            state["team"],
            state["search_query"],
            interface=state.get("interface", "api"),
            key_id=state.get("key_id"),
            request_id=state.get("request_id"),
        )
        state["request_id"] = resp["request_id"]
        state["retrieved"] = resp["results"]
        state["top_score"] = float(resp["results"][0]["score"]) if resp["results"] else 0.0
        return state

    def grade_node(state: AgentState) -> AgentState:
        chunks = state.get("retrieved") or []
        if not chunks:
            state["relevant"] = False
            return state
        if state["top_score"] < settings.rerank_score_threshold:
            # Weak top score: still allow if any chunk strongly matches numeric facts in the question.
            nums = re.findall(r"\d+", state["question"])
            if not nums or not any(
                any(n in c.get("text", "") for n in nums) for c in chunks[:3]
            ):
                state["relevant"] = False
                return state
        if not settings.llm_enabled:
            state["relevant"] = True
            return state
        if state["top_score"] >= settings.grade_skip_llm_above:
            # The reranker is already very confident; skip the extra LLM call. The generation
            # step still refuses if the passages don't actually answer the question.
            state["relevant"] = True
            return state
        excerpts = "\n\n".join(
            f"- {c['title']} § {c['section_id']}: {c['text'][:400]}" for c in chunks[:3]
        )
        llm = _get_llm()
        msg = llm.invoke([HumanMessage(content=GRADE_PROMPT.format(question=state["question"], excerpts=excerpts))])
        state["relevant"] = (msg.content or "").strip().lower().lstrip("*# ").startswith("yes")
        return state

    def grade_edge(state: AgentState) -> str:
        if state.get("relevant"):
            return "generate"
        if state.get("rewrite_count", 0) < 1:
            return "rewrite"
        return "refuse"

    def rewrite_node(state: AgentState) -> AgentState:
        state["rewrite_count"] = int(state.get("rewrite_count", 0)) + 1
        if not settings.llm_enabled:
            return state
        llm = _get_llm()
        msg = llm.invoke([HumanMessage(content=REWRITE_PROMPT.format(question=state["question"]))])
        rewritten = (msg.content or "").strip()
        if rewritten:
            state["search_query"] = rewritten
        return state

    def generate_node(state: AgentState) -> AgentState:
        chunks = state.get("retrieved") or []
        if not chunks:
            return refuse(state, "no_chunks")
        if not settings.llm_enabled:
            if not state.get("relevant"):
                return refuse(state, "offline_not_relevant")
            top = _pick_offline_chunk(chunks, state["question"])
            state["answer"] = f"{top['text'][:500]} [{top['title']} § {top['section_id']}]"
            state["citations"] = _parse_citations(state["answer"], chunks)
            state["refused"] = False
            return state
        llm = _get_llm()
        user_content = GENERATION_USER_TEMPLATE.format(
            question=state["question"],
            documents=format_documents(chunks),
        )
        msg = llm.invoke([SystemMessage(content=SYSTEM_PROMPT), HumanMessage(content=user_content)])
        raw = (msg.content or "").strip()
        if raw == "REFUSE" or raw.upper().startswith("REFUSE"):
            return refuse(state, "model_refuse")
        state["answer"] = raw
        state["citations"] = _parse_citations(raw, chunks)
        state["refused"] = False
        return state

    def verify_node(state: AgentState) -> AgentState:
        if state.get("refused"):
            return state
        # Access control is NOT done here: restricted chunks never reach this graph, because
        # retrieval filters by the caller's team (from the API key) before ranking.
        # These checks only make sure the answer is grounded in what was retrieved.
        chunks = state.get("retrieved") or []
        citations = state.get("citations") or []
        if not _citations_valid(citations, chunks):
            return refuse(state, "invalid_citations")
        if _ungrounded_numbers(state.get("answer") or "", state["question"], chunks):
            return refuse(state, "ungrounded_numbers")
        return state

    def refuse_node(state: AgentState) -> AgentState:
        reason = state.get("refusal_reason") or state.get("route") or "not_found"
        return refuse(state, str(reason))

    def verify_edge(state: AgentState) -> str:
        return "refuse" if state.get("refused") else "end"

    graph = StateGraph(AgentState)
    graph.add_node("route", route_node)
    graph.add_node("retrieve", retrieve_node)
    graph.add_node("grade", grade_node)
    graph.add_node("rewrite", rewrite_node)
    graph.add_node("generate", generate_node)
    graph.add_node("verify", verify_node)
    graph.add_node("refuse", refuse_node)

    graph.set_entry_point("route")
    graph.add_conditional_edges("route", route_edge, {"retrieve": "retrieve", "refuse": "refuse"})
    graph.add_edge("retrieve", "grade")
    graph.add_conditional_edges(
        "grade",
        grade_edge,
        {"generate": "generate", "rewrite": "rewrite", "refuse": "refuse"},
    )
    graph.add_edge("rewrite", "retrieve")
    graph.add_edge("generate", "verify")
    graph.add_conditional_edges("verify", verify_edge, {"refuse": "refuse", "end": END})
    graph.add_edge("refuse", END)

    return graph.compile()


@lru_cache(maxsize=1)
def get_agent():
    return build_graph()


def run_agent(
    *,
    team: str,
    question: str,
    key_id: str | None = None,
    request_id: str | None = None,
    interface: str = "api",
) -> dict[str, Any]:
    started = time.perf_counter()
    audit = AuditLogger()
    request_id = request_id or audit.new_request_id()
    agent = get_agent()
    initial: AgentState = {
        "question": question,
        "team": team,
        "key_id": key_id,
        "request_id": request_id,
        "interface": interface,
        "rewrite_count": 0,
    }
    final = agent.invoke(initial)
    refused = bool(final.get("refused"))
    outcome = "refused" if refused else "answered"
    doc_ids = [c["doc_id"] for c in (final.get("citations") or [])]
    audit.write(
        request_id=request_id,
        key_id=key_id,
        team=team,
        interface=interface,
        tool="ask",
        query=question,
        outcome=outcome,
        doc_ids_returned=doc_ids,
        latency_ms=int((time.perf_counter() - started) * 1000),
    )
    return {
        "request_id": request_id,
        "answer": final.get("answer") or REFUSAL_MESSAGE,
        "citations": final.get("citations") or [],
        "refused": refused,
    }


def export_mermaid(path: str) -> None:
    agent = get_agent()
    mermaid = agent.get_graph().draw_mermaid()
    from pathlib import Path

    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(mermaid, encoding="utf-8")