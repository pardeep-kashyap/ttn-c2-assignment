# Agent graph

Generated from the code (`src/agent/graph.ts`) with `npm run export-graph`. Solid arrows always run; dotted arrows are decisions.
An image version is in [`agent-graph.png`](agent-graph.png).

```mermaid
%%{init: {'flowchart': {'curve': 'linear'}}}%%
graph TD;
	__start__([start]):::first
	routeQuestion(routeQuestion)
	retrieve(retrieve)
	grade(grade)
	rewrite(rewrite)
	generate(generate)
	verify(verify)
	refuseNode(refuseNode)
	__end__([end]):::last
	__start__ --> routeQuestion;
	generate --> verify;
	refuseNode --> __end__;
	retrieve --> grade;
	rewrite --> retrieve;
	routeQuestion -.-> retrieve;
	routeQuestion -.-> refuseNode;
	grade -.-> generate;
	grade -.-> rewrite;
	grade -.-> refuseNode;
	verify -.-> refuseNode;
	verify -.-> __end__;
	classDef default fill:#f2f0ff,line-height:1.2;
	classDef first fill-opacity:0;
	classDef last fill:#bfb6fc;
```

| Node | What it does |
| --- | --- |
| `routeQuestion` | Sends greetings and off-topic questions straight to the refusal; everything else to retrieval. |
| `retrieve` | Searches only the documents the caller's team may see (team filter before ranking). |
| `grade` | Checks the passages can answer the question: reranker score, then the LLM when unsure. |
| `rewrite` | Rephrases the search query **once** if the passages are weak, then retrieves again. |
| `generate` | Answers only from the passages, citing each claim, or outputs REFUSE. |
| `verify` | Refuses unless every citation points at a retrieved section and every number appears in the sources. |
| `refuseNode` | Returns the one standard reply: "I don't know. I couldn't find this in the documents available to you." |
