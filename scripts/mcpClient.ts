/**
 * Command-line MCP client. Port of scripts/mcp_client.py.
 *
 *   npx tsx scripts/mcpClient.ts tools
 *   npx tsx scripts/mcpClient.ts --key ska-general-dev call list_sources
 *   npx tsx scripts/mcpClient.ts call search_knowledge query="lost laptop" top_k=3
 */
const ACCEPT = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
};

function parseBody(contentType: string, text: string): Record<string, unknown> {
  if (contentType.includes("text/event-stream")) {
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("data:")) return JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
    }
    return {};
  }
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

class McpClient {
  private id = 0;
  private readonly headers: Record<string, string>;

  constructor(
    private readonly url: string,
    key: string | null,
  ) {
    this.headers = { ...ACCEPT };
    if (key) this.headers["X-API-Key"] = key;
  }

  private async post(body: Record<string, unknown>): Promise<{
    status: number;
    json: Record<string, unknown>;
  }> {
    let resp: Response;
    try {
      resp = await fetch(this.url, {
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(body),
      });
    } catch {
      console.error(`Can't reach ${this.url}. Is the MCP server running?`);
      process.exit(1);
    }
    if (resp.status === 401) {
      console.error("401 Unauthorized: the server rejected this API key.");
      process.exit(1);
    }
    if (!resp.ok) {
      console.error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
      process.exit(1);
    }
    const sid = resp.headers.get("mcp-session-id");
    if (sid) this.headers["mcp-session-id"] = sid;
    const text = await resp.text();
    return { status: resp.status, json: parseBody(resp.headers.get("content-type") ?? "", text) };
  }

  async request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.id += 1;
    const body: Record<string, unknown> = { jsonrpc: "2.0", id: this.id, method };
    if (params) body.params = params;
    const { json } = await this.post(body);
    return json;
  }

  async connect(): Promise<void> {
    await this.post({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "ska-cli", version: "1" },
      },
    });
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
  }
}

function coerce(value: string): string | number {
  const n = Number(value);
  return Number.isInteger(n) && value.trim() !== "" ? n : value;
}

const rawArgs = process.argv.slice(2);
let url = "http://localhost:8001/mcp";
let key: string | null = "ska-hr-dev";
let brief = false;
const positional: string[] = [];
for (let i = 0; i < rawArgs.length; i++) {
  const token = rawArgs[i]!;
  if (token === "--url") url = rawArgs[++i] ?? url;
  else if (token === "--key") key = rawArgs[++i] ?? key;
  else if (token === "--brief") brief = true;
  else positional.push(token);
}
const cmd = positional[0];

if (cmd !== "tools" && cmd !== "call") {
  console.error("Usage: mcpClient.ts [--key K] [--url U] tools|call <tool> k=v ...");
  process.exit(1);
}

const client = new McpClient(url, key);
await client.connect();

if (cmd === "tools") {
  const listed = await client.request("tools/list");
  const tools =
    ((listed.result as { tools?: Array<Record<string, unknown>> } | undefined)?.tools) ?? [];
  for (const t of tools) {
    const schema = (t.inputSchema as { properties?: Record<string, unknown>; required?: string[] }) ?? {};
    const required = new Set(schema.required ?? []);
    const params = Object.keys(schema.properties ?? {})
      .map((name) => (required.has(name) ? name : `${name}?`))
      .join(", ");
    console.log(`- ${t.name}(${params})\n    ${String(t.description ?? "").trim()}`);
  }
} else {
  const tool = positional[1];
  if (!tool) {
    console.error("call requires a tool name");
    process.exit(1);
  }
  const pairs = positional.slice(2);
  const arguments_: Record<string, string | number> = {};
  for (const pair of pairs) {
    const [k, v] = pair.split("=", 2);
    if (k && v !== undefined) arguments_[k] = coerce(v);
  }
  const result = await client.request("tools/call", { name: tool, arguments: arguments_ });
  const payload = (result.result as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text;
  if (brief && payload) console.log(summarise(JSON.parse(payload) as Record<string, any>));
  else console.log(payload ?? JSON.stringify(result, null, 2));
}

/** Human-readable one-line-per-item view of a tool result (--brief). */
function summarise(body: Record<string, any>): string {
  if (Array.isArray(body.sources)) {
    return [
      `${body.sources.length} documents visible:`,
      ...body.sources.map((s: any) => `  ${String(s.team).padEnd(8)} ${String(s.doc_id).padEnd(28)} v${s.version}  ${s.title}`),
    ].join("\n");
  }
  if (Array.isArray(body.results)) {
    if (!body.results.length) return "No matching content found.";
    return body.results
      .map((r: any, i: number) => `  #${i + 1}  ${Number(r.score).toFixed(3)}  ${r.doc_id} § ${r.section_id}  (${r.section_title})`)
      .join("\n");
  }
  if (body.error) return `${body.error}: ${body.message ?? ""}`.trim();
  return `${body.title} § ${body.section_title} (v${body.version}): ${String(body.text ?? "").slice(0, 160)}…`;
}