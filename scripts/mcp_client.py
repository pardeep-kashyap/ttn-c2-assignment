"""Tiny command-line MCP client for the ska server (streamable HTTP).

Examples (PowerShell, from the project folder, with the MCP server running):
    .venv\\Scripts\\python.exe scripts\\mcp_client.py tools
    .venv\\Scripts\\python.exe scripts\\mcp_client.py call list_sources
    .venv\\Scripts\\python.exe scripts\\mcp_client.py call search_knowledge query="lost laptop" top_k=3
    .venv\\Scripts\\python.exe scripts\\mcp_client.py call get_document_section doc_id=all-employee-handbook section_id=5-3
    .venv\\Scripts\\python.exe scripts\\mcp_client.py --key ska-finance-dev call list_sources

Options: --key (default ska-hr-dev), --url (default http://localhost:8001/mcp).
"""
from __future__ import annotations

import argparse
import json
import sys

import httpx

ACCEPT = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}


def _parse(resp: httpx.Response) -> dict:
    if "text/event-stream" in resp.headers.get("content-type", ""):
        for line in resp.text.splitlines():
            if line.startswith("data:"):
                return json.loads(line[5:].strip())
        return {}
    return resp.json() if resp.content else {}


class McpClient:
    def __init__(self, url: str, key: str | None) -> None:
        self.url = url
        self.headers = dict(ACCEPT)
        if key:
            self.headers["X-API-Key"] = key
        self.http = httpx.Client(timeout=120)
        self._id = 0

    def _post(self, body: dict) -> httpx.Response:
        resp = self.http.post(self.url, json=body, headers=self.headers)
        if resp.status_code == 401:
            sys.exit("401 Unauthorized: the server rejected this API key.")
        resp.raise_for_status()
        return resp

    def request(self, method: str, params: dict | None = None) -> dict:
        self._id += 1
        body = {"jsonrpc": "2.0", "id": self._id, "method": method}
        if params is not None:
            body["params"] = params
        return _parse(self._post(body))

    def connect(self) -> None:
        resp = self._post({
            "jsonrpc": "2.0", "id": 0, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                       "clientInfo": {"name": "ska-cli", "version": "1"}},
        })
        sid = resp.headers.get("mcp-session-id")
        if sid:
            self.headers["mcp-session-id"] = sid
        self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})


def _coerce(value: str):
    try:
        return int(value)
    except ValueError:
        return value


def main() -> None:
    parser = argparse.ArgumentParser(description="Call the ska MCP server from the command line.")
    parser.add_argument("--url", default="http://localhost:8001/mcp")
    parser.add_argument("--key", default="ska-hr-dev", help="API key (decides the team)")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("tools", help="List the server's tools")
    call = sub.add_parser("call", help="Call a tool")
    call.add_argument("tool")
    call.add_argument("args", nargs="*", help="name=value pairs")
    args = parser.parse_args()

    client = McpClient(args.url, args.key)
    try:
        client.connect()
    except httpx.ConnectError:
        sys.exit(f"Can't reach {args.url}. Is the MCP server running?")

    if args.cmd == "tools":
        tools = client.request("tools/list").get("result", {}).get("tools", [])
        for t in tools:
            params = ", ".join(
                f"{name}{'' if name in t['inputSchema'].get('required', []) else '?'}"
                for name in t["inputSchema"].get("properties", {})
            )
            print(f"- {t['name']}({params})\n    {t.get('description', '').strip()}")
        return

    arguments = dict(a.split("=", 1) for a in args.args)
    arguments = {k: _coerce(v) for k, v in arguments.items()}
    result = client.request("tools/call", {"name": args.tool, "arguments": arguments}).get("result", {})
    payload = result.get("structuredContent")
    if payload is None and result.get("content"):
        payload = result["content"][0].get("text")
    print(json.dumps(payload, indent=2, ensure_ascii=False) if not isinstance(payload, str) else payload)


if __name__ == "__main__":
    main()
