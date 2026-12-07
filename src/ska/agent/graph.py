from __future__ import annotations

import re
from functools import lru_cache
from typing import Any, Literal

from langchain_anthropic import ChatAnthropic
from langchain_core.messages import HumanMessage, SystemMessage
from langgraph.graph import END, StateGraph

from ska.agent.prompts import (
    GENERATION_USER_TEMPLATE,
    GRADE_PROMPT,
    REWRITE_PROMPT,
    SYSTEM_PROMPT,
    format_documents,
)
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


def _get_llm() -> ChatAnthropic:
    settings = get_settings()
    if not settings.anthropic_api_key:
        raise RuntimeError("ANTHROPIC_API_KEY is required for /ask")
    return ChatAnthropic(
        model=settings.anthropic_model,
        api_key=settings.anthropic_api_key,
        temperature=0,
    )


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


def _leave_entitlement_without_hr_policy(question: str, team: str, retrieved: list[dict]) -> bool:
    if team != "general":
        return False
    q = question.lower()
    if not any(t in q for t in ("annual leave", "leave days", "carry over", "sick leave", "paid leave")):
        return False
    for c in retrieved:
        if c["doc_id"] == "hr-leave-policy":
            return False
    return True


def _pick_offline_chunk(chunks: list[dict], question: str) -> dict:
    nums = re.findall(r"\d+", question)
    for c in chunks:
        if any(n in c.get("text", "") for n in nums):
            return c
    return chunks[0]


def _restricted_topic_without_access(question: str, team: str, retrieved: list[dict]) -> bool:
    if team == "hr":
        return False
    q = question.lower()
    hr_topics = ("band c", "salary band", "90,000", "disciplinary stages", "salary range")
    if not any(t in q for t in hr_topics):
        return False
    allowed_docs = {c["doc_id"] for c in retrieved}
    if "hr-salary-bands" in allowed_docs or "hr-disciplinary-process" in allowed_docs:
        return False
    return True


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
        if not settings.anthropic_api_key:
            state["relevant"] = True
            return state
        excerpts = "\n\n".join(
            f"- {c['title']} § {c['section_id']}: {c['text'][:400]}" for c in chunks[:3]
        )
        llm = _get_llm()
        msg = llm.invoke([HumanMessage(content=GRADE_PROMPT.format(question=state["question"], excerpts=excerpts))])
        state["relevant"] = "yes" in (msg.content or "").strip().lower()
        return state

    def grade_edge(state: AgentState) -> str:
        if state.get("relevant"):
            return "generate"
        if state.get("rewrite_count", 0) < 1:
            return "rewrite"
        return "refuse"

    def rewrite_node(state: AgentState) -> AgentState:
        state["rewrite_count"] = int(state.get("rewrite_count", 0)) + 1
        if not settings.anthropic_api_key:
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
        if not settings.anthropic_api_key:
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
        chunks = state.get("retrieved") or []
        if _leave_entitlement_without_hr_policy(state["question"], state["team"], chunks):
            return refuse(state, "restricted_leave")
        if _restricted_topic_without_access(state["question"], state["team"], chunks):
            return refuse(state, "restricted_topic")
        citations = state.get("citations") or []
        leak_terms = ("band c", "90,000", "90,000", "disciplinary", "salary band")
        answer_lower = (state.get("answer") or "").lower()
        if any(t in answer_lower for t in leak_terms) and state["team"] == "general":
            # Defensive: general should not see HR-only numerics unless in allowed docs
            allowed_doc_ids = {c["doc_id"] for c in chunks}
            if "hr-salary-bands" not in allowed_doc_ids and "hr-disciplinary-process" not in allowed_doc_ids:
                return refuse(state, "verify_leak")
        if not _citations_valid(citations, chunks):
            return refuse(state, "invalid_citations")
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
        latency_ms=0,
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