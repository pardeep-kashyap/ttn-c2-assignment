# Day 4 submission checklist

- [ ] **Fresh clone smoke:** `.\scripts\fresh_clone_smoke.ps1` (or clone repo elsewhere → `docker compose up --build`)
- [ ] **Docker:** `curl http://localhost:8000/health` and MCP on `:8001`
- [ ] **Recording:** follow [`RECORDING.md`](RECORDING.md); set video URL in `README.md`
- [ ] **Git:** no `.env`, no `data/`, no `logs/` committed; only hashes in `config/api_keys.yaml`
- [ ] **Public repo** on GitHub (or required host); README + link to video
- [ ] **Submit** assessment form with repo URL + video URL

## Verify secrets

```powershell
git status
# must NOT list .env
rg "sk-ant-api" --glob "!*.example" .
```