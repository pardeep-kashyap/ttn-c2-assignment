# Day 4: simulate a clean clone (no .venv / data / logs) and smoke-test locally.
$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
$Target = Join-Path (Split-Path $Root -Parent) "C2-assessment-smoke"

if (Test-Path $Target) { Remove-Item -Recurse -Force $Target }
New-Item -ItemType Directory -Path $Target | Out-Null

$exclude = @(".venv", "data", "logs", "__pycache__", ".git")
Get-ChildItem $Root -Force | Where-Object { $exclude -notcontains $_.Name } | ForEach-Object {
    Copy-Item $_.FullName -Destination $Target -Recurse -Force
}

Push-Location $Target
try {
    Write-Host "Smoke clone at $Target"
    python -m venv .venv
    .\.venv\Scripts\pip install -q -r requirements.txt
    $env:PYTHONPATH = "src"
    .\.venv\Scripts\python -m ska.ingest.build_index
    .\.venv\Scripts\python -m pytest tests -q
    Write-Host "PASS: fresh-clone smoke (venv + index + pytest)"
} finally {
    Pop-Location
}