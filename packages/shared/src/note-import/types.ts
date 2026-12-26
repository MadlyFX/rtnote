import type { TiptapDoc } from "../content";
import type { MemoDetail } from "../types";

export type ImportFormat = "evernote" | "obsidian" | "joplin" | "docx" | "markdown" | "notion";
export type ImportOptions = { markdownRootName?: string };
export const MARKDOWN_DESTINATION_REQUIRED = "markdown:destinationRequired";
export const IMPORT_DESTINATION_RESULT_KEY = "__destination";
export type ImportFile = { path: string; file: File; expandArchive?: boolean };
export type ImportIssue = { key: string; severity: "error" | "warning"; code: string; path: string; detail?: string };
export type SourceEntry = { key: string; path: string; size: number; fileIndex: number; archivePath?: string; offset?: number };
export type ImportNotebook = { key: string; name: string; parentKey: string | null };
export type ImportReference = { start: number; end: number; href: string; label: string; image: boolean; wiki: boolean; resourceKey?: string; noteKey?: string; suffix?: string; targetOnly?: boolean };
export type ImportResource = { key: string; filename: string; mimeType: string; byteSize: number; entryKey?: string; enex?: boolean; hash?: string; chunks?: number; docxPart?: string };
export type ImportNote = {
  key: string; path: string; notebookKey: string; title: string; tags: string[];
  createdAt?: string; updatedAt?: string; entryKey: string; ordinal?: number;
  resources: ImportResource[]; references?: ImportReference[]; raw?: boolean;
  /** Identifies the same source note across separate imports, see origins.ts. */
  originKey?: string;
  /** Complete body of a note that only carries one exported file. */
  attachmentMarkdown?: string;
};
/** `contentJson` is set by rich-text sources (DOCX); image sources there use `docx-resource:<part>`. */
export type ImportDocument = { note: ImportNote; contentMarkdown: string; enml?: string; contentJson?: TiptapDoc };
export type ImportSummary = { id: string; format: ImportFormat; notebooks: number; notes: number; resources: number; errors: number; warnings: number };
export type ImportKind = "entry" | "alias" | "note" | "notebook" | "issue" | "raw" | "rawTag" | "rawBinary" | "chunk" | "archiveChunk" | "result" | "folderResult";
export interface ImportIndex {
  put<T>(kind: ImportKind, key: string, value: T): Promise<void>;
  get<T>(kind: ImportKind, key: string): Promise<T | undefined>;
  page<T>(kind: ImportKind, offset?: number, limit?: number): Promise<T[]>;
  count(kind: ImportKind): Promise<number>;
  remove(kind: ImportKind, key: string): Promise<void>;
  clearKind(kind: ImportKind): Promise<void>;
  clear(): Promise<void>;
}
export interface ImportReader {
  id: string; format: ImportFormat; index: ImportIndex;
  readNote(key: string, signal?: AbortSignal): Promise<ImportDocument>;
  readResourcePart(resource: ImportResource, start: number, end: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
  releaseNote(note: ImportNote): Promise<void>;
  finishReading?(): Promise<void>;
}
export type ImportMemosInput = {
  importId: string; format: ImportFormat; notebookId: string; dryRun?: boolean;
  items: Array<{ externalId: string; title?: string; contentMarkdown?: string; tags?: string[]; createdAt?: string; updatedAt?: string }>;
};
export type ImportMemosResponse = {
  created: number; skipped: number; failed: number; wouldCreate: number;
  results: Array<{ externalId: string; status: "created" | "skipped" | "failed" | "would_create"; memo?: MemoDetail | null; error?: string }>;
};
export type ImportNoteResult = {
  key: string; path: string; memo: Pick<MemoDetail, "id" | "notebookId" | "revision" | "contentHash" | "createdAt" | "updatedAt">; urls: Record<string, string>;
  complete: boolean; linksPending?: boolean; error?: string; uncertain?: boolean; intendedMarkdown?: string; skipped?: boolean;
};
export type ImportOriginMatch = { key: string; memo: ImportNoteResult["memo"] };
export type ImportRunResult = { /** Includes `skipped`. */ completed: number; /** Imported by an earlier task and left alone. */ skipped: number; failed: number; resources: number; cancelled: boolean; syncPending: boolean; failure?: { key: string; path: string; message: string; uncertain: boolean } };
export const IMPORT_CHUNK_BYTES = 64 * 1024;
/** Bounds for untrusted selections. They sit far above real exports. */
export const IMPORT_LIMITS = {
  entries: 100_000,
  pathDepth: 64,
  noteBytes: 16 * 1024 * 1024,
  /** Declared unpacked size is checked against the ratio only above this floor. */
  unpackedFloorBytes: 1024 * 1024 * 1024,
  unpackedRatio: 100,
};
