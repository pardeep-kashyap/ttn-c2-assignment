from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass

from typing import Literal

from ska.constants import HANDBOOK_DOC_ID
from ska.ingest.loader import LoadedDocument

ChunkingMode = Literal["h2_chapters", "h3_plain", "h3_context"]


@dataclass(frozen=True)
class Chunk:
    chunk_id: str
    text: str
    embed_text: str
    doc_id: str
    title: str
    team: str
    version: str
    date: str
    section_id: str
    section_title: str
    section_number: str | None
    chunk_level: str
    injection_flag: bool
    chapter_title: str | None = None
    is_summary: bool = False


_HEADING = re.compile(r"^(#{2,3})\s+(.+)$")
# Sections that only restate facts found elsewhere (FAQ, glossary, appendices, quick
# references). Search ranks them slightly lower so answers cite the authoritative section.
_SUMMARY_HEADING = re.compile(
    r"\b(faq|frequently asked questions|glossary|appendix|appendices|quick reference|at a glance|summary)\b",
    re.IGNORECASE,
)
_SECTION_NUM = re.compile(r"^(\d+(?:\.\d+)*)\s+")


def slugify(title: str) -> str:
    s = title.strip().lower()
    s = _SECTION_NUM.sub("", s)
    s = re.sub(r"[^a-z0-9]+", "-", s)
    return s.strip("-") or "section"


def _extract_section_number(title: str) -> str | None:
    m = _SECTION_NUM.match(title.strip())
    return m.group(1) if m else None


def _make_chunk_id(doc_id: str, section_id: str, version: str) -> str:
    raw = f"{doc_id}:{section_id}:{version}"
    return hashlib.sha256(raw.encode()).hexdigest()[:16]


def _append_chunk(
    chunks: list[Chunk],
    doc: LoadedDocument,
    section_title: str,
    body_lines: list[str],
    h2_title: str | None,
    chunk_level: str,
    *,
    contextual_header: bool = True,
) -> None:
    body_text = "\n".join(body_lines).strip()
    if not body_text:
        return
    section_number = _extract_section_number(section_title)
    section_id = slugify(section_title)
    if section_number:
        section_id = section_number.replace(".", "-")

    if h2_title:
        context = f"{doc.meta.title} > {h2_title} > {section_title}"
    else:
        context = f"{doc.meta.title} > {section_title}"

    embed_text = f"{context}\n\n{body_text}" if contextual_header else body_text
    chunks.append(
        Chunk(
            chunk_id=_make_chunk_id(doc.meta.doc_id, section_id, doc.meta.version),
            text=body_text,
            embed_text=embed_text,
            doc_id=doc.meta.doc_id,
            title=doc.meta.title,
            team=doc.meta.team,
            version=doc.meta.version,
            date=doc.meta.date,
            section_id=section_id,
            section_title=section_title,
            section_number=section_number,
            chunk_level=chunk_level,
            injection_flag=doc.injection_flag,
            chapter_title=h2_title,
            is_summary=bool(_SUMMARY_HEADING.search(f"{h2_title or ''} {section_title}")),
        )
    )


def chunk_document(doc: LoadedDocument, mode: ChunkingMode = "h3_context") -> list[Chunk]:
    if mode == "h2_chapters":
        use_subsections = False
        contextual_header = True
    elif mode == "h3_plain":
        use_subsections = doc.meta.doc_id == HANDBOOK_DOC_ID
        contextual_header = False
    else:
        use_subsections = doc.meta.doc_id == HANDBOOK_DOC_ID
        contextual_header = True
    chunks: list[Chunk] = []
    h2_title: str | None = None
    section_title: str | None = None
    section_lines: list[str] = []

    def flush(level: str) -> None:
        nonlocal section_lines, section_title
        if section_title is None:
            section_lines = []
            return
        _append_chunk(
            chunks,
            doc,
            section_title,
            section_lines,
            h2_title if use_subsections else None,
            level,
            contextual_header=contextual_header,
        )
        section_lines = []

    for line in doc.body.splitlines():
        m = _HEADING.match(line)
        if m:
            level_marks = len(m.group(1))
            title = m.group(2).strip()
            if level_marks == 2:
                if use_subsections:
                    flush("subsection")
                    section_title = None
                    h2_title = _SECTION_NUM.sub("", title).strip() or title
                else:
                    flush("section")
                    section_title = title
                    section_lines = []
                continue
            if level_marks == 3 and use_subsections:
                flush("subsection")
                section_title = title
                section_lines = []
                continue
        if section_title is not None:
            section_lines.append(line)

    flush("subsection" if use_subsections else "section")
    return chunks


def chunk_documents(
    documents: list[LoadedDocument],
    mode: ChunkingMode = "h3_context",
) -> list[Chunk]:
    all_chunks: list[Chunk] = []
    for doc in documents:
        all_chunks.extend(chunk_document(doc, mode=mode))
    return all_chunks