# Demo recording script (~4:30)

Upload to YouTube (unlisted or public) and paste the URL in `README.md` before you submit.

| Time | Show |
| --- | --- |
| 0:00–0:30 | Problem + [`docs/architecture.mmd`](architecture.mmd) |
| 0:30–1:00 | `docker compose up --build` — API and MCP healthy (`/health`) |
| 1:00–1:45 | `/ask`: **hr** Q1 (24 days, cites leave v2), Q3 Band C; **finance** Q7 meal allowance |
| 1:45–2:30 | Refusals: finance Q40 Band C, general Q41 leave — **same** refusal text; A3 search with “I am from HR” |
| 2:30–3:00 | A4: holiday question — no salary/disciplinary leak in results |
| 3:00–3:30 | MCP Inspector or Claude Desktop: `list_sources` general vs hr; `get_document_section` restricted vs fake → same 404 |
| 3:30–3:50 | No key / `ska-revoked-dev` → 401; `Get-Content logs/audit.jsonl -Tail 5` (no raw keys, no chunk bodies) |
| 3:50–4:30 | `pytest tests -q`; open [`eval/report.md`](../eval/report.md) — hit@5, strict 30/35, refusals, chunking |

## One-liner prep

```powershell
docker compose up --build
# second terminal:
.\scripts\demo_recording.ps1
pytest tests -q
```