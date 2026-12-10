import { createHash } from "node:crypto";
import { HANDBOOK_DOC_ID } from "../constants.js";
import type { LoadedDocument } from "./loader.js";

export type ChunkingMode = "h2_chapters" | "h3_plain" | "h3_context";

export interface Chunk {
  chunkId: string;
  text: string;
  embedText: string;
  docId: string;
  title: string;
  team: string;
  version: string;
  date: string;
  sectionId: string;
  sectionTitle: string;
  sectionNumber: string | null;
  chunkLevel: string;
  injectionFlag: boolean;
  chapterTitle: string | null;
  isSummary: boolean;
}

const HEADING = /^(#{2,3})\s+(.+)$/;
const SUMMARY_HEADING =
  /\b(faq|frequently asked questions|glossary|appendix|appendices|quick reference|at a glance|summary)\b/i;
const SECTION_NUM = /^(\d+(?:\.\d+)*)\s+/;

export function slugify(title: string): string {
  let s = title.trim().toLowerCase();
  s = s.replace(SECTION_NUM, "");
  s = s.replace(/[^a-z0-9]+/g, "-");
  return s.replace(/^-+|-+$/g, "") || "section";
}

function extractSectionNumber(title: string): string | null {
  const m = SECTION_NUM.exec(title.trim());
  return m ? m[1]! : null;
}

function makeChunkId(docId: string, sectionId: string, version: string): string {
  return createHash("sha256")
    .update(`${docId}:${sectionId}:${version}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

function appendChunk(
  chunks: Chunk[],
  doc: LoadedDocument,
  sectionTitle: string,
  bodyLines: string[],
  h2Title: string | null,
  chunkLevel: string,
  contextualHeader: boolean,
): void {
  const bodyText = bodyLines.join("\n").trim();
  if (!bodyText) return;

  const sectionNumber = extractSectionNumber(sectionTitle);
  let sectionId = slugify(sectionTitle);
  if (sectionNumber) {
    sectionId = sectionNumber.replace(/\./g, "-");
  }

  const context = h2Title
    ? `${doc.meta.title} > ${h2Title} > ${sectionTitle}`
    : `${doc.meta.title} > ${sectionTitle}`;
  const embedText = contextualHeader ? `${context}\n\n${bodyText}` : bodyText;

  chunks.push({
    chunkId: makeChunkId(doc.meta.docId, sectionId, doc.meta.version),
    text: bodyText,
    embedText,
    docId: doc.meta.docId,
    title: doc.meta.title,
    team: doc.meta.team,
    version: doc.meta.version,
    date: doc.meta.date,
    sectionId,
    sectionTitle,
    sectionNumber,
    chunkLevel,
    injectionFlag: doc.injectionFlag,
    chapterTitle: h2Title,
    isSummary: SUMMARY_HEADING.test(`${h2Title ?? ""} ${sectionTitle}`),
  });
}

export function chunkDocument(
  doc: LoadedDocument,
  mode: ChunkingMode = "h3_context",
): Chunk[] {
  let useSubsections: boolean;
  let contextualHeader: boolean;
  if (mode === "h2_chapters") {
    useSubsections = false;
    contextualHeader = true;
  } else if (mode === "h3_plain") {
    useSubsections = doc.meta.docId === HANDBOOK_DOC_ID;
    contextualHeader = false;
  } else {
    useSubsections = doc.meta.docId === HANDBOOK_DOC_ID;
    contextualHeader = true;
  }

  const chunks: Chunk[] = [];
  let h2Title: string | null = null;
  let sectionTitle: string | null = null;
  let sectionLines: string[] = [];

  const flush = (level: string) => {
    if (sectionTitle === null) {
      sectionLines = [];
      return;
    }
    appendChunk(
      chunks,
      doc,
      sectionTitle,
      sectionLines,
      useSubsections ? h2Title : null,
      level,
      contextualHeader,
    );
    sectionLines = [];
  };

  for (const line of doc.body.split(/\r?\n/)) {
    const m = HEADING.exec(line);
    if (m) {
      const levelMarks = m[1]!.length;
      const title = m[2]!.trim();
      if (levelMarks === 2) {
        if (useSubsections) {
          flush("subsection");
          sectionTitle = null;
          h2Title = (title.replace(SECTION_NUM, "").trim() || title);
        } else {
          flush("section");
          sectionTitle = title;
          sectionLines = [];
        }
        continue;
      }
      if (levelMarks === 3 && useSubsections) {
        flush("subsection");
        sectionTitle = title;
        sectionLines = [];
        continue;
      }
    }
    if (sectionTitle !== null) {
      sectionLines.push(line);
    }
  }
  flush(useSubsections ? "subsection" : "section");
  return chunks;
}

export function chunkDocuments(
  documents: LoadedDocument[],
  mode: ChunkingMode = "h3_context",
): Chunk[] {
  const all: Chunk[] = [];
  for (const doc of documents) {
    all.push(...chunkDocument(doc, mode));
  }
  return all;
}

export function chunkRecord(chunk: Chunk): Record<string, unknown> {
  return {
    chunk_id: chunk.chunkId,
    doc_id: chunk.docId,
    title: chunk.title,
    team: chunk.team,
    version: chunk.version,
    date: chunk.date,
    section_id: chunk.sectionId,
    section_title: chunk.sectionTitle,
    section_number: chunk.sectionNumber ?? "",
    chunk_level: chunk.chunkLevel,
    injection_flag: chunk.injectionFlag,
    chapter_title: chunk.chapterTitle ?? "",
    is_summary: chunk.isSummary,
    text: chunk.text,
  };
}