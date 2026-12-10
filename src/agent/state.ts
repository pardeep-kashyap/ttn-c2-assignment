import { Annotation } from "@langchain/langgraph";

export interface Citation {
  doc_id: string;
  title: string;
  section_id: string;
  section_title: string;
  version: string;
}

export const AgentStateAnnotation = Annotation.Root({
  question: Annotation<string>(),
  team: Annotation<string>(),
  keyId: Annotation<string | null>({
    reducer: (_x, y) => y,
    default: () => null,
  }),
  requestId: Annotation<string | null>({
    reducer: (_x, y) => y,
    default: () => null,
  }),
  interface: Annotation<string>({
    reducer: (_x, y) => y,
    default: () => "api",
  }),
  route: Annotation<string | null>({
    reducer: (_x, y) => y,
    default: () => null,
  }),
  searchQuery: Annotation<string | null>({
    reducer: (_x, y) => y,
    default: () => null,
  }),
  rewriteCount: Annotation<number>({
    reducer: (_x, y) => y,
    default: () => 0,
  }),
  retrieved: Annotation<Record<string, unknown>[]>({
    reducer: (_x, y) => y,
    default: () => [],
  }),
  topScore: Annotation<number>({
    reducer: (_x, y) => y,
    default: () => 0,
  }),
  relevant: Annotation<boolean>({
    reducer: (_x, y) => y,
    default: () => false,
  }),
  answer: Annotation<string | null>({
    reducer: (_x, y) => y,
    default: () => null,
  }),
  citations: Annotation<Citation[]>({
    reducer: (_x, y) => y,
    default: () => [],
  }),
  refused: Annotation<boolean>({
    reducer: (_x, y) => y,
    default: () => false,
  }),
  refusalReason: Annotation<string | null>({
    reducer: (_x, y) => y,
    default: () => null,
  }),
});

export type AgentState = typeof AgentStateAnnotation.State;