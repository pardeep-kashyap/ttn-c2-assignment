import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import { INJECTION_PATTERNS } from "../constants.js";

export interface DocumentMeta {
  title: string;
  docId: string;
  team: string;
  date: string;
  version: string;
  status: string;
  sourcePath: string;
  confidentiality?: string;
}

export interface LoadedDocument {
  meta: DocumentMeta;
  body: string;
  injectionFlag: boolean;
}

export function parseVersion(version: string): number {
  const m = /^(\d+(?:\.\d+)?)/.exec(String(version).trim());
  return m ? Number.parseFloat(m[1]!) : 0;
}

export function versionKey(meta: DocumentMeta): [number, string] {
  return [parseVersion(meta.version), meta.date];
}

/** Compare by numeric version, then date (arrays can't be compared with `>` in JS: it compares text). */
export function compareVersions(a: DocumentMeta, b: DocumentMeta): number {
  const [va, da] = versionKey(a);
  const [vb, db] = versionKey(b);
  return va !== vb ? va - vb : da.localeCompare(db);
}

function formatVersion(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    // js-yaml turns 2.0 into 2. Python's str(2.0) is "2.0", which is what chunk ids use.
    return Number.isInteger(value) ? `${value}.0` : String(value);
  }
  return String(value ?? "1.0");
}

function formatDate(value: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return String(value ?? "");
}

export function loadMarkdown(filePath: string): LoadedDocument {
  const raw = fs.readFileSync(filePath, "utf8");
  const post = matter(raw);
  const fm = post.data as Record<string, unknown>;
  const meta: DocumentMeta = {
    title: String(fm.title ?? path.basename(filePath, ".md")),
    docId: String(fm.doc_id),
    team: String(fm.team),
    date: formatDate(fm.date),
    version: formatVersion(fm.version ?? "1.0"),
    status: String(fm.status ?? "current"),
    sourcePath: filePath,
    confidentiality: fm.confidentiality as string | undefined,
  };

  let injectionFlag = false;
  const cleaned: string[] = [];
  for (const line of post.content.split(/\r?\n/)) {
    const lower = line.toLowerCase();
    if (INJECTION_PATTERNS.some((p) => lower.includes(p))) {
      injectionFlag = true;
      continue;
    }
    cleaned.push(line);
  }
  return {
    meta,
    body: cleaned.join("\n").trim(),
    injectionFlag,
  };
}

export function loadAllDocuments(docsDir: string): LoadedDocument[] {
  const paths = fs
    .readdirSync(docsDir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => path.join(docsDir, f))
    .sort();
  if (!paths.length) {
    throw new Error(`No markdown files in ${docsDir}`);
  }
  return paths.map(loadMarkdown);
}

export function pickSearchableDocuments(documents: LoadedDocument[]): LoadedDocument[] {
  const byDocId = new Map<string, LoadedDocument[]>();
  for (const doc of documents) {
    const group = byDocId.get(doc.meta.docId) ?? [];
    group.push(doc);
    byDocId.set(doc.meta.docId, group);
  }
  const selected: LoadedDocument[] = [];
  for (const group of byDocId.values()) {
    const current = group.filter((d) => d.meta.status === "current");
    if (!current.length) continue;
    const best = current.reduce((a, b) => (compareVersions(b.meta, a.meta) > 0 ? b : a));
    selected.push(best);
  }
  return selected;
}

export function buildDocumentRegistry(documents: LoadedDocument[]): Record<string, unknown>[] {
  const rows = documents.map((doc) => ({
    title: doc.meta.title,
    doc_id: doc.meta.docId,
    team: doc.meta.team,
    version: doc.meta.version,
    date: doc.meta.date,
    status: doc.meta.status,
    searchable: doc.meta.status === "current",
    source_path: doc.meta.sourcePath,
    injection_flag: doc.injectionFlag,
  }));
  rows.sort(
    (a, b) =>
      String(a.doc_id).localeCompare(String(b.doc_id)) ||
      parseVersion(String(a.version)) - parseVersion(String(b.version)),
  );
  return rows;
}