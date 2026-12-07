#!/bin/sh
set -e

python -m ska.ingest.build_index

case "$1" in
  api)
    exec python -m uvicorn ska.api.main:app --host 0.0.0.0 --port 8000
    ;;
  mcp)
    exec python -m ska.mcp_server.server
    ;;
  *)
  echo "Usage: entrypoint.sh [api|mcp]"
    exit 1
    ;;
esac