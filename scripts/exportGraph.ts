import fs from "node:fs";
import path from "node:path";
import { buildGraph } from "../src/agent/graph.js";
import { ROOT } from "../src/paths.js";

const agent = buildGraph();
const mermaid = agent.getGraph().drawMermaid();
const out = path.join(ROOT, "docs", "graph.mmd");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, mermaid, "utf8");
console.info(`Wrote ${out}`);