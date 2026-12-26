import type { ImportDocument, ImportFile, ImportFormat, ImportIndex, ImportIssue, ImportNote, ImportNotebook, ImportOptions, ImportReference, ImportResource, ImportSummary, SourceEntry } from "./types";
import { IMPORT_CHUNK_BYTES, IMPORT_LIMITS, MARKDOWN_DESTINATION_REQUIRED } from "./types";
import { indexItems } from "./index-store";
import { addIssue, basename, dirname, ImportSources, normalPath, stem } from "./sources";
import { escapeImportText, importTime, mimeFromName, readMarkdownMetadata, prepareImportNote, shortenName } from "./metadata";
import { findImportReferences } from "./references";
import { readEnex, type EnexNote } from "./evernote";
import { readDocx, readDocxPart } from "./docx";
import { ImportByteStore } from "./byte-store";
import { convertNotionCallouts, isMarkdownCollection, markdownExportIdentity, markdownExportName } from "./markdown-export";
import { importOriginKey, importOriginKeyOfBytes } from "./origins";

const fitsUploadLimit = (path: string, size: number) =>
  size > 0 && size <= (mimeFromName(path).startsWith("image/") ? 100 : 1024) * 1024 * 1024;

type RawItem = { key: string; entryKey: string; title: string; props: Record<string, string> };
const readRaw = (text: string) => {
  const marker = /(?:^|\r?\n\r?\n)(?=id: [a-f0-9]{32}\r?\n)/ig;
  const matches = [...text.matchAll(marker)];
  const last = matches.at(-1);
  if (!last || last.index === undefined) return;
  const props: Record<string, string> = {};
  for (const line of text.slice(last.index + last[0].length).trimEnd().split(/\r?\n/)) {
    const match = /^([a-z_]+): ?(.*)$/.exec(line);
    if (!match) return;
    props[match[1]!] = match[2]!;
  }
  if (!/^[0-9a-f]{32}$/i.test(props.id ?? "") || !/^\d+$/.test(props.type_ ?? "")) return;
  const content = text.slice(0, last.index);
  const firstLine = content.indexOf("\n");
  return { props, title: (firstLine === -1 ? content : content.slice(0, firstLine)).trim(), body: firstLine === -1 ? "" : content.slice(firstLine + 1).replace(/^\r?\n/, "") };
};

export class NoteImportSession {
  readonly id: string;
  readonly sources: ImportSources;
  private enexReaders = new Map<string, { iterator: AsyncGenerator<EnexNote>; ordinal: number }>();
  private prepared?: ImportDocument;
  private staged = new Set<string>();
  private nextNote = 0;
  private docxCache?: { key: string; blob: Blob };
  constructor(readonly format: ImportFormat, files: ImportFile[], readonly index: ImportIndex, id: string = crypto.randomUUID(), private options: ImportOptions = {}) {
    this.id = id;
    this.sources = new ImportSources(files, index, isMarkdownCollection(format));
  }
  private async notebook(path: string) {
    if (this.format === "markdown") {
      path = [this.options.markdownRootName, path].filter(Boolean).join("/");
      if (!path) return "";
    }
    if (!path && this.format === "notion") {
      // Its key is the empty path, so a real folder called Notion stays separate.
      if (!await this.index.get("notebook", path)) await this.index.put<ImportNotebook>("notebook", path, { key: path, name: "Notion", parentKey: null });
      return path;
    }
    path ||= this.format === "obsidian" ? "Obsidian" : this.format === "docx" ? "Word" : "Joplin";
    let current = "";
    for (const name of path.split("/")) {
      const parent = current;
      current = parent ? `${parent}/${name}` : name;
      if (!await this.index.get("notebook", current)) {
        const fullName = markdownExportName(this.format, name);
        const label = isMarkdownCollection(this.format) ? shortenName(fullName, 80) : name;
        await this.index.put<ImportNotebook>("notebook", current, { key: current, name: label, parentKey: parent || null });
        if (isMarkdownCollection(this.format) && label !== fullName.trim()) await addIssue(this.index, "notebookNameShortened", current, "warning", fullName);
        if (!label.trim() || label.length > 80) await addIssue(this.index, "notebookName", current);
      }
    }
    return path;
  }
  /**
   * Notion links a page to the CSV of its default view only. Every other CSV gets
   * its own note, so no exported rows are lost. Relations, formulas and views
   * cannot be rebuilt from CSV.
   */
  private async addNotionDatabases(signal?: AbortSignal) {
    let pages = await this.index.count("note");
    for await (const entry of indexItems<SourceEntry>(this.index, "entry")) {
      signal?.throwIfAborted();
      const csv = /\.csv$/i.test(entry.path);
      if (csv) await addIssue(this.index, "notionCsv", entry.path, "warning");
      if (await this.index.get("alias", `note:${entry.key}`) || await this.index.get("alias", `used:${entry.key}`)) continue;
      if (!csv || !fitsUploadLimit(entry.path, entry.size)) {
        await addIssue(this.index, "unusedResource", entry.path, "warning");
        continue;
      }
      const resource: ImportResource = { key: entry.key, entryKey: entry.key, filename: basename(entry.path), mimeType: mimeFromName(entry.path), byteSize: entry.size };
      const href = encodeURIComponent(resource.filename).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16)}`);
      const attachmentMarkdown = `[${escapeImportText(resource.filename)}](${href})`;
      const references = findImportReferences(attachmentMarkdown).map(ref => ({ ...ref, resourceKey: resource.key }));
      await this.saveNote({
        key: "", path: entry.path, entryKey: entry.key, notebookKey: await this.notebook(dirname(entry.path)),
        title: markdownExportName(this.format, stem(entry.path)), tags: [], resources: [resource], references, attachmentMarkdown,
        originKey: await importOriginKeyOfBytes(markdownExportIdentity(this.format, entry.path), this.sources.bytes(entry, signal)),
      });
      pages++;
    }
    if (!pages) await addIssue(this.index, "notionFormat", "");
  }
  private async saveNote(note: ImportNote) {
    note.key = `note-${String(this.nextNote++).padStart(12, "0")}`;
    await prepareImportNote(this.index, note, this.format);
    await this.index.put("note", note.key, note);
    await this.index.put("alias", `note:${note.entryKey}`, note.key);
  }
  /** The current .docx is kept as one Blob so ZIP members are not re-inflated per image. */
  private async docxBlob(entry: SourceEntry, signal?: AbortSignal) {
    if (this.docxCache?.key === entry.key) return this.docxCache.blob;
    const blob = await this.sources.blob(entry, signal);
    this.docxCache = { key: entry.key, blob };
    return blob;
  }
  private async scanDocx(entry: SourceEntry, signal?: AbortSignal) {
    const name = basename(entry.path);
    // Word's owner files ("~$name.docx") are lock files, not documents.
    if (name.startsWith("~$")) { await this.index.put("alias", `used:${entry.key}`, true); return; }
    if (/\.doc$/i.test(name)) { await addIssue(this.index, "docFormat", entry.path); await this.index.put("alias", `used:${entry.key}`, true); return; }
    if (!/\.docx$/i.test(name)) return;
    await this.index.put("alias", `used:${entry.key}`, true);
    try {
      const docx = await readDocx(await this.docxBlob(entry, signal));
      const resources: ImportResource[] = docx.images.map(image => ({
        key: `${entry.key}#${image.part}`, entryKey: entry.key, docxPart: image.part,
        filename: image.filename, mimeType: image.mimeType, byteSize: image.byteSize,
      }));
      if (docx.skipped.length) await addIssue(this.index, "docxSkippedContent", entry.path, "warning", docx.skipped.join(", "));
      await this.saveNote({
        key: "", path: entry.path, entryKey: entry.key, notebookKey: await this.notebook(dirname(entry.path)),
        title: stem(entry.path), tags: [], createdAt: docx.createdAt, updatedAt: docx.updatedAt, resources,
      });
    } catch (error) {
      signal?.throwIfAborted();
      await addIssue(this.index, "invalidDocx", entry.path, "error", error instanceof Error ? error.message : String(error));
    }
  }
  private async rawBinaryId(entry: SourceEntry) {
    const id = /^([0-9a-f]{32})(?:\.[^.]+)?$/i.exec(basename(entry.path))?.[1];
    return id && (await this.index.get<SourceEntry>("rawBinary", id))?.key === entry.key ? id : undefined;
  }
  private async isRawPayload(entry: SourceEntry) {
    const id = await this.rawBinaryId(entry);
    const descriptor = id ? await this.index.get<RawItem>("raw", id) : undefined;
    return descriptor?.props.type_ === "4" && descriptor.entryKey !== entry.key;
  }
  private async indexRaw(entry: SourceEntry, signal?: AbortSignal) {
    const raw = readRaw(await this.sources.text(entry, signal));
    if (raw) {
      await this.index.put<RawItem>("raw", raw.props.id!, { key: raw.props.id!, entryKey: entry.key, title: raw.title, props: raw.props });
      await this.index.put("alias", `raw:${entry.key}`, true);
    }
  }
  async scan(signal?: AbortSignal, progress?: (path: string) => void): Promise<ImportSummary> {
    try {
      if (this.format === "markdown" && !this.options.markdownRootName) await this.index.put("alias", MARKDOWN_DESTINATION_REQUIRED, true);
      await this.sources.scan(signal, progress, this.format === "notion");
      for await (const entry of indexItems<SourceEntry>(this.index, "entry")) {
        signal?.throwIfAborted(); progress?.(entry.path);
        if (this.format === "evernote") {
          if (/\.notes$/i.test(entry.path)) { await addIssue(this.index, "notesFormat", entry.path); continue; }
          if (!/\.enex$/i.test(entry.path)) continue;
          const notebookKey = await this.notebook(entry.path.replace(/\.enex$/i, ""));
          try {
            for await (const raw of readEnex(this.sources.bytes(entry, signal), entry.key)) {
              const resources = raw.resources.filter((res, i, all) => all.findIndex(other => other.hash === res.hash) === i);
              const note: ImportNote = { key: "", path: `${entry.path} / ${raw.title}`, notebookKey, title: raw.title.trim() || stem(entry.path), tags: [...new Set(raw.tags.filter(Boolean))], createdAt: importTime(raw.created), updatedAt: importTime(raw.updated), resources, entryKey: entry.key, ordinal: raw.ordinal };
              for (const match of raw.content.matchAll(/<en-media\b[^>]*\bhash=["']([^"']+)["']/g)) if (!resources.some(res => res.hash === match[1])) await addIssue(this.index, "missingResource", note.path, "error", match[1]);
              await this.saveNote(note);
            }
          } catch (error) { signal?.throwIfAborted(); await addIssue(this.index, "invalidEnex", entry.path, "error", String(error)); }
        } else if (this.format === "docx") {
          await this.scanDocx(entry, signal);
        } else if (/\.(?:md|markdown)$/i.test(entry.path)) {
          if (this.format === "joplin") {
            if (!await this.rawBinaryId(entry)) await this.indexRaw(entry, signal);
          } else {
            const separateImports = isMarkdownCollection(this.format);
            if (separateImports && entry.size > IMPORT_LIMITS.noteBytes) {
              await this.index.put("alias", `used:${entry.key}`, true);
              await addIssue(this.index, "noteTooLarge", entry.path, "warning");
              continue;
            }
            const markdown = await this.sources.text(entry, signal);
            const meta = await readMarkdownMetadata(markdown, stem(entry.path), this.index, entry.path, this.format);
            const note: ImportNote = { key: "", path: entry.path, entryKey: entry.key, notebookKey: await this.notebook(dirname(entry.path)), resources: [], ...meta };
            if (separateImports) note.originKey = importOriginKey(markdownExportIdentity(this.format, entry.path), markdown);
            await this.saveNote(note);
          }
        }
      }
      if (this.format === "joplin") {
        // Resource-folder Markdown may be an attachment, a renamed RAW record,
        // or an ordinary note. Read it only after other RAW records identify payloads.
        for await (const entry of indexItems<SourceEntry>(this.index, "entry")) {
          signal?.throwIfAborted();
          if (/\.(?:md|markdown)$/i.test(entry.path) && await this.rawBinaryId(entry) && !await this.isRawPayload(entry)) await this.indexRaw(entry, signal);
        }
        await this.scanRaw(signal);
        for await (const entry of indexItems<SourceEntry>(this.index, "entry")) {
          signal?.throwIfAborted();
          if (!/\.(?:md|markdown)$/i.test(entry.path)) continue;
          if (await this.index.get("alias", `raw:${entry.key}`) || await this.isRawPayload(entry)) continue;
          const markdown = await this.sources.text(entry, signal);
          const meta = await readMarkdownMetadata(markdown, stem(entry.path), this.index, entry.path);
          await this.saveNote({ key: "", path: entry.path, entryKey: entry.key, notebookKey: await this.notebook(dirname(entry.path)), resources: [], ...meta });
        }
      }
      if (this.format === "obsidian" || this.format === "joplin" || isMarkdownCollection(this.format)) {
        for await (const note of indexItems<ImportNote>(this.index, "note")) {
          signal?.throwIfAborted();
          const doc = await this.readNote(note.key, signal);
          const refs = findImportReferences(doc.contentMarkdown);
          const resources = new Map<string, ImportResource>();
          for (const ref of refs) {
            const resource = await this.resolveReference(note, ref);
            if (resource) {
              ref.resourceKey = resource.key; resources.set(resource.key, resource);
              if (ref.wiki && !resource.mimeType.startsWith("image/")) {
                ref.image = false;
                if (ref.label === ref.href) ref.label = resource.filename;
              }
            }
          }
          note.resources = [...resources.values()]; note.references = refs;
          // Validate resources here; metadata was validated before reference resolution.
          for (const resource of note.resources) {
            const max = resource.mimeType.startsWith("image/") ? 100 * 1024 * 1024 : 1024 * 1024 * 1024;
            if (resource.byteSize <= 0 || resource.byteSize > max) await addIssue(this.index, "resourceSize", note.path, "error", resource.filename);
            await this.index.put("alias", `used:${resource.entryKey}`, true);
          }
          await this.index.put("note", note.key, note);
        }
      }
      if (this.format === "notion") await this.addNotionDatabases(signal);
      if (!await this.index.count("note")) await addIssue(this.index, "noNotes", "");
      if (this.format !== "evernote") for await (const entry of indexItems<SourceEntry>(this.index, "entry")) {
        const noteFile = this.format !== "docx" && /\.(?:md|markdown)$/i.test(entry.path);
        if (!noteFile && !await this.index.get("alias", `used:${entry.key}`)) await addIssue(this.index, "unusedResource", entry.path, "warning");
      }
    } catch (error) {
      signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      if (message === "archiveLimit") await addIssue(this.index, "archiveLimit", "");
      else await addIssue(this.index, "invalidArchive", "", "error", message);
    }
    let resources = 0, errors = 0, warnings = 0;
    for await (const note of indexItems<ImportNote>(this.index, "note")) resources += note.resources.length;
    for await (const issue of indexItems<ImportIssue>(this.index, "issue")) {
      if (issue.severity === "error") errors++;
      else warnings++;
    }
    return { id: this.id, format: this.format, notes: await this.index.count("note"), notebooks: await this.index.count("notebook"), resources, errors, warnings };
  }
  private async rawFolder(id: string) {
    if (!id) return this.notebook("");
    const chain: RawItem[] = [];
    const visited = new Set<string>();
    while (id) {
      if (visited.has(id)) throw new Error("cyclicNotebook");
      visited.add(id);
      const item = await this.index.get<RawItem>("raw", id);
      // Selected-note/subtree exports retain IDs of excluded ancestors.
      if (!item) break;
      if (item.props.type_ !== "2") throw new Error("missingNotebook");
      chain.push(item); id = item.props.parent_id ?? "";
    }
    let parentKey: string | null = null;
    for (const item of chain.reverse()) {
      // Hierarchical ID keys preserve distinct names and parent-first pagination.
      const key: string = parentKey ? `${parentKey}/${item.key}` : `joplin:${item.key}`;
      if (!await this.index.get("notebook", key)) {
        await this.index.put<ImportNotebook>("notebook", key, { key, name: item.title, parentKey });
        if (!item.title.trim() || item.title.length > 80) await addIssue(this.index, "notebookName", item.title);
      }
      parentKey = key;
    }
    return parentKey ?? this.notebook("");
  }
  private async scanRaw(signal?: AbortSignal) {
    for await (const item of indexItems<RawItem>(this.index, "raw")) {
      signal?.throwIfAborted();
      if (item.props.type_ === "6") {
        const tag = await this.index.get<RawItem>("raw", item.props.tag_id!);
        if (!tag) { await addIssue(this.index, "missingTag", item.entryKey); continue; }
        const tags = await this.index.get<string[]>("rawTag", item.props.note_id!) ?? [];
        await this.index.put("rawTag", item.props.note_id!, [...tags, tag.title]);
      }
    }
    for await (const item of indexItems<RawItem>(this.index, "raw")) {
      signal?.throwIfAborted();
      try {
        if (item.props.type_ === "2") await this.rawFolder(item.key);
        if (item.props.type_ !== "1") continue;
        const note: ImportNote = {
          key: "", path: item.title || item.entryKey, entryKey: item.entryKey,
          notebookKey: await this.rawFolder(item.props.parent_id ?? ""), title: item.title,
          tags: await this.index.get<string[]>("rawTag", item.key) ?? [],
          createdAt: importTime(item.props.user_created_time || item.props.created_time),
          updatedAt: importTime(item.props.user_updated_time || item.props.updated_time),
          resources: [], raw: true,
        };
        await this.saveNote(note);
      } catch (error) { await addIssue(this.index, "invalidJoplin", item.entryKey, "error", String(error)); }
    }
  }
  private async resolveReference(note: ImportNote, ref: ImportReference): Promise<ImportResource | undefined> {
    let href = ref.href;
    if (isMarkdownCollection(this.format) && ref.wiki) {
      await addIssue(this.index, "noteLink", note.path, "warning", href);
      return;
    }
    if (/^(?:https?:|mailto:|tel:|data:|#|\/\/)/i.test(href)) return;
    // Keep file/drive forms in local-path validation; other URI targets are not opened.
    if (!ref.wiki && /^[a-z][a-z0-9+.-]*:/i.test(href) && !/^(?:file:|[a-z]:)/i.test(href)) return;
    if (this.format === "joplin" && /^:\/[0-9a-f]{32}/i.test(href)) {
      const suffixAt = ref.wiki ? href.indexOf("#") : href.search(/[?#]/);
      ref.suffix = suffixAt === -1 ? "" : href.slice(suffixAt);
      const id = href.slice(2, suffixAt === -1 ? undefined : suffixAt);
      const item = await this.index.get<RawItem>("raw", id);
      if (item?.props.type_ === "1") { await addIssue(this.index, "noteLink", note.path, "warning", href); return; }
      const binary = await this.index.get<SourceEntry>("rawBinary", id);
      if (!binary) { await addIssue(this.index, "missingResource", note.path, "error", href); return; }
      return { key: binary.key, entryKey: binary.key, filename: item?.title || basename(binary.path), mimeType: item?.props.mime || mimeFromName(binary.path), byteSize: binary.size };
    }
    try {
      const suffixAt = ref.wiki ? href.indexOf("#") : href.search(/[?#]/);
      ref.suffix = suffixAt === -1 ? "" : href.slice(suffixAt);
      href = suffixAt === -1 ? href : href.slice(0, suffixAt);
      if (!ref.wiki) href = decodeURIComponent(href.replace(/%(?![0-9a-f]{2})/ig, "%25"));
      if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href)) throw new Error("outsideRoot");
      const relative = normalPath(href.startsWith("/") ? href.slice(1) : [dirname(note.entryKey), href].filter(Boolean).join("/"));
      const explicitRelative = /^\.\.?\//.test(href);
      const source = this.format === "obsidian" ? await this.index.get<SourceEntry>("entry", note.entryKey) : undefined;
      const prefix = source ? this.sources.archiveRoot(source) : "";
      const root = !explicitRelative && (ref.wiki || this.format === "obsidian") ? normalPath([prefix, href.replace(/^\//, "")].filter(Boolean).join("/")) : undefined;
      const rootFirst = this.format === "obsidian" && !explicitRelative && href.includes("/");
      let entry = await this.index.get<SourceEntry>("entry", rootFirst ? root! : relative);
      if (!entry && root) entry = await this.index.get<SourceEntry>("entry", rootFirst ? relative : root);
      if (!entry && ref.wiki && !href.includes("/")) {
        const candidates = await this.index.get<string[]>("alias", href) ?? [];
        if (candidates.length > 1) { await addIssue(this.index, "ambiguousResource", note.path, "error", href); return; }
        if (candidates[0]) entry = await this.index.get<SourceEntry>("entry", candidates[0]);
      }
      if (!entry && ref.wiki && !/\.[^/]+$/.test(href)) {
        await addIssue(this.index, "noteLink", note.path, "warning", href); return;
      }
      if (!entry && /\.(?:md|markdown)$/i.test(href)) { await addIssue(this.index, "noteLink", note.path, "warning", href); return; }
      const keepsBrokenLinks = isMarkdownCollection(this.format);
      if (!entry) {
        await addIssue(this.index, keepsBrokenLinks ? "missingAttachment" : "missingResource", note.path, keepsBrokenLinks ? "warning" : "error", ref.href);
        return;
      }
      const targetNote = await this.index.get<string>("alias", `note:${entry.key}`);
      if (targetNote) {
        if (keepsBrokenLinks && !ref.image) {
          ref.noteKey = targetNote;
          if (ref.suffix) await addIssue(this.index, "noteLinkLocation", note.path, "warning", ref.href);
        } else await addIssue(this.index, "noteLink", note.path, "warning", href);
        return;
      }
      if (keepsBrokenLinks && !fitsUploadLimit(entry.path, entry.size)) {
        await addIssue(this.index, "attachmentSize", note.path, "warning", ref.href);
        return;
      }
      return { key: entry.key, entryKey: entry.key, filename: basename(entry.path), mimeType: mimeFromName(entry.path), byteSize: entry.size };
    } catch {
      // Nothing outside the selection is ever read. Markdown keeps such links as they are.
      await addIssue(this.index, "outsideRoot", note.path, isMarkdownCollection(this.format) ? "warning" : "error", ref.href);
    }
  }
  async readNote(key: string, signal?: AbortSignal): Promise<ImportDocument> {
    signal?.throwIfAborted();
    if (this.prepared?.note.key === key) return this.prepared;
    const note = await this.index.get<ImportNote>("note", key);
    if (!note) throw new Error("missingNote");
    const entry = await this.index.get<SourceEntry>("entry", note.entryKey);
    if (!entry) throw new Error("missingNote");
    if (this.format === "evernote") {
      let reader = this.enexReaders.get(entry.key);
      if (!reader || reader.ordinal >= note.ordinal!) {
        await reader?.iterator.return(undefined);
        reader = { iterator: readEnex(this.sources.bytes(entry, signal), entry.key, this.index, note.ordinal), ordinal: -1 };
        this.enexReaders.set(entry.key, reader);
      }
      let raw: EnexNote | undefined;
      while (reader.ordinal < note.ordinal!) {
        const next = await reader.iterator.next();
        if (next.done) throw new Error("missingNote");
        raw = next.value; reader.ordinal = raw.ordinal;
      }
      if (!raw) throw new Error("missingNote");
      const retained = new Set(note.resources.map(resource => resource.key));
      for (const resource of raw.resources) if (!retained.has(resource.key)) {
        for (let i = 0; i < (resource.chunks ?? 0); i++) await this.index.remove("chunk", `${resource.key}:${i}`);
      }
      this.prepared = { note: { ...note, resources: note.resources.map(res => ({ ...res, chunks: raw!.resources.find(item => item.key === res.key)?.chunks ?? 0 })) }, contentMarkdown: "", enml: raw.content };
      return this.prepared;
    }
    if (this.format === "docx") {
      const docx = await readDocx(await this.docxBlob(entry, signal));
      return { note, contentMarkdown: "", contentJson: docx.doc };
    }
    if (note.attachmentMarkdown !== undefined) return { note, contentMarkdown: note.attachmentMarkdown };
    let text = await this.sources.text(entry, signal);
    const notion = this.format === "notion";
    if (notion) text = convertNotionCallouts(text);
    if (isMarkdownCollection(this.format) && (notion ? /<(?:img|audio|video|source)(?=[\s/>])/i : /<img(?=[\s/>])/i).test(text)) {
      const { normalizeExportMedia } = await import("./markdown-export-html");
      text = normalizeExportMedia(text, notion ? "all" : "images");
    }
    return { note, contentMarkdown: note.raw ? readRaw(text)!.body : text };
  }
  async readResourcePart(resource: ImportResource, start: number, end: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    signal?.throwIfAborted();
    const store = new ImportByteStore(this.index, "chunk", resource.key);
    if (!resource.enex && !this.staged.has(resource.key)) {
      const entry = await this.index.get<SourceEntry>("entry", resource.entryKey!);
      if (!entry) throw new Error("missingResource");
      const source = resource.docxPart ? readDocxPart(await this.docxBlob(entry, signal), resource.docxPart, signal) : this.sources.bytes(entry, signal);
      await store.stage(source);
      this.staged.add(resource.key);
    }
    return store.read(start, end);
  }
  async releaseNote(note: ImportNote) {
    for (const res of note.resources) {
      for (let i = 0; i < Math.ceil(res.byteSize / IMPORT_CHUNK_BYTES); i++) await this.index.remove("chunk", `${res.key}:${i}`);
      this.staged.delete(res.key);
    }
    if (this.prepared?.note.key === note.key) this.prepared = undefined;
  }
  async finishReading() {
    for (const reader of this.enexReaders.values()) await reader.iterator.return(undefined).catch(() => {});
    this.enexReaders.clear(); this.prepared = undefined; this.staged.clear(); this.docxCache = undefined;
    await this.index.clearKind("chunk");
  }
  async close() {
    await this.finishReading();
    await this.sources.close(); await this.index.clear();
  }
}
