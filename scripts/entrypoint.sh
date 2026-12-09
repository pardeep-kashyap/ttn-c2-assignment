#!/bin/sh
set -e

case "$1" in
  api)
    # Only the api service writes the shared index volume (rebuilt only when the docs change).
    # The mcp service waits for api to be healthy, so the two never write it at the same time.
    python -m ska.ingest.build_index
    exec python -m uvicorn ska.api.main:app --host 0.0.0.0 --port 8000
    ;;
  mcp)
    if [ ! -f "${SKA_DATA_DIR:-/app/data}/.index_built" ]; then
      echo "Search index not found in ${SKA_DATA_DIR:-/app/data}; start the api service first." >&2
      exit 1
    fi
    exec python -m ska.mcp_server.server
    ;;
  *)
    echo "Usage: entrypoint.sh [api|mcp]"
    exit 1
    ;;
esac
