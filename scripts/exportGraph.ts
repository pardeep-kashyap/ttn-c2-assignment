/**
 * Export the agent graph from the code as a Mermaid diagram inside docs/graph.md
 * (GitHub renders Mermaid only inside Markdown files, not .mmd files).
 *
 *   npm run export-graph
 */
import fs from "node:fs";
import path from "node:path";
import { buildGraph } from "../src/agent/graph.js";
import { ROOT } from "../src/paths.js";

const mermaid = buildGraph()
  .getGraph()
  .drawMermaid()
  // LangGraph wraps the start/end labels in <p> tags; plain labels render everywhere.
  .replace(/<p>__start__<\/p>/g, "start")
  .replace(/<p>__end__<\/p>/g, "end")
  .trim();

const markdown = `# Agent graph

Generated from the code (\`src/agent/graph.ts\`) with \`npm run export-graph\`. Solid arrows always run; dotted arrows are decisions.
An image version is in [\`agent-graph.png\`](agent-graph.png).

\`\`\`mermaid
${mermaid}
\`\`\`

| Node | What it does |
| --- | --- |
| \`routeQuestion\` | Sends greetings and off-topic questions straight to the refusal; everything else to retrieval. |
| \`retrieve\` | Searches only the documents the caller's team may see (team filter before ranking). |
| \`grade\` | Checks the passages can answer the question: reranker score, then the LLM when unsure. |
| \`rewrite\` | Rephrases the search query **once** if the passages are weak, then retrieves again. |
| \`generate\` | Answers only from the passages, citing each claim, or outputs REFUSE. |
| \`verify\` | Refuses unless every citation points at a retrieved section and every number appears in the sources. |
| \`refuseNode\` | Returns the one standard reply: "I don't know. I couldn't find this in the documents available to you." |
`;

const out = path.join(ROOT, "docs", "graph.md");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, markdown, "utf8");
console.info(`Wrote ${out}`);
