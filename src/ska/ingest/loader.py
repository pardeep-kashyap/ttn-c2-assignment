from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

import frontmatter

from ska.constants import INJECTION_PATTERNS


@dataclass(frozen=True)
class DocumentMeta:
    title: str
    doc_id: str
    team: str
    date: str
    version: str
    status: str
    source_path: str
    confidentiality: str | None = None


@dataclass
class LoadedDocument:
    meta: DocumentMeta
    body: str
    injection_flag: bool = False


def _parse_version(version: str) -> float:
    match = re.match(r"^(\d+(?:\.\d+)?)", str(version).strip())
    if not match:
        return 0.0
    return float(match.group(1))


def version_key(meta: DocumentMeta) -> tuple[float, str]:
    return (_parse_version(meta.version), meta.date)


def load_markdown(path: Path) -> LoadedDocument:
    post = frontmatter.load(path)
    fm = post.metadata
    meta = DocumentMeta(
        title=str(fm.get("title", path.stem)),
        doc_id=str(fm["doc_id"]),
        team=str(fm["team"]),
        date=str(fm.get("date", "")),
        version=str(fm.get("version", "1.0")),
        status=str(fm.get("status", "current")),
        source_path=str(path),
        confidentiality=fm.get("confidentiality"),
    )
    body = post.content
    injection_flag = False
    cleaned_lines: list[str] = []
    for line in body.splitlines():
        lower = line.lower()
        if any(p in lower for p in INJECTION_PATTERNS):
            injection_flag = True
            continue
        cleaned_lines.append(line)
    body = "\n".join(cleaned_lines).strip()
    return LoadedDocument(meta=meta, body=body, injection_flag=injection_flag)


def load_all_documents(docs_dir: Path) -> list[LoadedDocument]:
    paths = sorted(docs_dir.glob("*.md"))
    if not paths:
        raise FileNotFoundError(f"No markdown files in {docs_dir}")
    return [load_markdown(p) for p in paths]


def pick_searchable_documents(documents: list[LoadedDocument]) -> list[LoadedDocument]:
    """Keep only the latest *current* version per doc_id for the search index."""
    by_doc_id: dict[str, list[LoadedDocument]] = {}
    for doc in documents:
        by_doc_id.setdefault(doc.meta.doc_id, []).append(doc)

    selected: list[LoadedDocument] = []
    for _doc_id, group in by_doc_id.items():
        current = [d for d in group if d.meta.status == "current"]
        if not current:
            continue
        best = max(current, key=lambda d: version_key(d.meta))
        selected.append(best)
    return selected


def build_document_registry(documents: list[LoadedDocument]) -> list[dict]:
    """All file versions for list_sources metadata (includes superseded)."""
    rows: list[dict] = []
    for doc in documents:
        rows.append(
            {
                "title": doc.meta.title,
                "doc_id": doc.meta.doc_id,
                "team": doc.meta.team,
                "version": doc.meta.version,
                "date": doc.meta.date,
                "status": doc.meta.status,
                "searchable": doc.meta.status == "current",
                "source_path": doc.meta.source_path,
                "injection_flag": doc.injection_flag,
            }
        )
    rows.sort(key=lambda r: (r["doc_id"], _parse_version(r["version"])))
    return rows