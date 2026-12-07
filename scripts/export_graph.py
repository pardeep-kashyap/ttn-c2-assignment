"""Export LangGraph Mermaid diagram to docs/graph.mmd."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from ska.agent.graph import export_mermaid

if __name__ == "__main__":
    export_mermaid(str(ROOT / "docs" / "graph.mmd"))
    print("Wrote docs/graph.mmd")