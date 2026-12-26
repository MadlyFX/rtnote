import { docToMarkdown, type TiptapMark, type TiptapNode, type TiptapTextNode } from "@rtnote/shared";

/**
 * Excel, WPS and LibreOffice put a picture of the copied cells on the clipboard
 * next to an HTML table. These helpers recognise that table so the cells are
 * pasted as a table instead of being uploaded as an image.
 *
 * The HTML is only read from an inert DOMParser document: scripts do not run and
 * nothing is loaded. Rich text still goes through the editor's schema parser,
 * and source mode only takes text, line breaks, web links, spans and alignment.
 */

const IGNORED_TAGS = new Set(["STYLE", "SCRIPT", "NOSCRIPT", "TEMPLATE", "META", "LINK", "TITLE"]);
const isBlankText = (value: string | null | undefined) => !(value ?? "").replace(/\u00a0/g, " ").trim();

/** The only thing copied is this table; surrounding wrappers may not hold other content. */
const findStandaloneTable = (root: Element): Element | null => {
  let found: Element | null = null;
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === 3) {
      if (!isBlankText(child.textContent)) return null;
      continue;
    }
    if (child.nodeType !== 1) continue;
    const element = child as Element;
    const tag = element.tagName.toUpperCase();
    if (IGNORED_TAGS.has(tag) || tag === "BR") continue;
    if (found) return null;
    found = element;
  }
  if (!found) return null;
  return found.tagName.toUpperCase() === "TABLE" ? found : findStandaloneTable(found);
};

const tableRows = (table: Element) => Array.from(table.querySelectorAll("tr"))
  .filter((row) => row.closest("table") === table)
  .map((row) => Array.from(row.children).filter((cell) => /^T[DH]$/i.test(cell.tagName)))
  .filter((cells) => cells.length > 0);

const readClipboardTable = (data: DataTransfer | null, files: readonly Pick<File, "type">[]) => {
  if (!data || data.getData("vscode-editor-data") || files.some((file) => !file.type.startsWith("image/"))) return null;
  const html = data.getData("text/html");
  // Content copied from an RTNote editor already keeps its own structure.
  if (!/<table[\s>]/i.test(html) || /\sdata-pm-slice=/i.test(html)) return null;
  const table = findStandaloneTable(new DOMParser().parseFromString(html, "text/html").body);
  if (!table) return null;
  const rows = tableRows(table);
  // A table that only positions a picture is still a picture.
  if (!rows.some((cells) => cells.some((cell) => !isBlankText(cell.textContent)))) return null;
  return rows;
};

export type ClipboardTableKind = "table" | "single-cell";

/** Set when copied cells should win over the picture attached to the same copy. */
export const getClipboardTableOverFiles = (
  data: DataTransfer | null,
  files: readonly Pick<File, "type">[],
): ClipboardTableKind | null => {
  if (files.length === 0) return null;
  const rows = readClipboardTable(data, files);
  if (!rows) return null;
  return rows.length === 1 && rows[0]!.length === 1 ? "single-cell" : "table";
};

const readInline = (node: Node, marks: TiptapMark[], output: Array<TiptapNode | TiptapTextNode>) => {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      const text = (child.textContent ?? "").replace(/[ \t\r\n\f]+/g, " ");
      if (text) output.push({ type: "text", text, ...(marks.length ? { marks } : {}) });
      continue;
    }
    if (child.nodeType !== 1) continue;
    const element = child as Element;
    const tag = element.tagName.toUpperCase();
    if (IGNORED_TAGS.has(tag)) continue;
    if (tag === "BR") {
      output.push({ type: "hardBreak" });
      continue;
    }
    const href = tag === "A" ? element.getAttribute("href")?.trim() ?? "" : "";
    readInline(element, /^https?:\/\//i.test(href) ? [{ type: "link", attrs: { href } }] : marks, output);
  }
};

const isBlankInline = (node: TiptapNode | TiptapTextNode | undefined) =>
  node?.type === "hardBreak" || (node?.type === "text" && isBlankText((node as TiptapTextNode).text));

const readSpan = (cell: Element, name: string, limit: number) => {
  const value = Number.parseInt(cell.getAttribute(name) ?? "", 10);
  return value > 1 && value <= limit ? value : 1;
};

const cellToNode = (cell: Element, header: boolean): TiptapNode => {
  const content: Array<TiptapNode | TiptapTextNode> = [];
  readInline(cell, [], content);
  while (isBlankInline(content[0])) content.shift();
  while (isBlankInline(content.at(-1))) content.pop();
  const align = (cell.getAttribute("align") ?? "").toLowerCase();
  const colspan = readSpan(cell, "colspan", 100);
  const rowspan = readSpan(cell, "rowspan", 1000);
  return {
    type: header || cell.tagName.toUpperCase() === "TH" ? "tableHeader" : "tableCell",
    attrs: {
      ...(colspan > 1 ? { colspan } : {}),
      ...(rowspan > 1 ? { rowspan } : {}),
      ...(align === "left" || align === "center" || align === "right" ? { align } : {}),
    },
    content: [{ type: "paragraph", ...(content.length ? { content } : {}) }],
  };
};

/**
 * Markdown for copied cells in source mode. The first row becomes the header,
 * because a Markdown table cannot be written without one.
 */
export const clipboardTableToMarkdown = (
  data: DataTransfer | null,
  files: readonly Pick<File, "type">[],
): string | null => {
  const rows = readClipboardTable(data, files);
  if (!rows || (rows.length === 1 && rows[0]!.length === 1)) return null;
  const headerSpansRows = rows[0]!.some((cell) => readSpan(cell, "rowspan", 1000) > 1);
  return docToMarkdown({
    type: "doc",
    content: [{
      type: "table",
      content: rows.map((cells, index) => ({
        type: "tableRow",
        content: cells.map((cell) => cellToNode(cell, index === 0 && !headerSpansRows)),
      })),
    }],
  }).trim() || null;
};
