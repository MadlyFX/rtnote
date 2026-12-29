import type { ImportFormat } from "./types";

/**
 * Formats made of separate Markdown files. A broken link or file is reported and
 * kept instead of blocking the whole selection, links between the files become
 * note links, and a repeated import recognises notes it already finished.
 */
export const isMarkdownCollection = (format?: ImportFormat) => format === "markdown" || format === "notion";

// Notion adds a page ID to exported paths. The original path stays the identity
// and link target; only names shown to people lose the suffix.
const notionId = / ([a-f0-9]{32})(?=_all$|$)/i;
export const markdownExportName = (format: ImportFormat, name: string) =>
  format === "notion" ? name.replace(notionId, "") || name : name;

/** A page keeps its ID when an export has another folder layout. */
export const markdownExportIdentity = (format: ImportFormat, path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return format === "notion" && notionId.test(name.replace(/\.[^.]+$/, "")) ? name : path;
};

export const markdownExportTitle = (format: ImportFormat | undefined, markdown: string, fallback: string) => {
  if (format !== "notion") return fallback;
  // Only the opening heading is a page title, not a heading inside a code block
  // or a later section. Front matter is handled separately.
  const heading = /^(?:[ \t]*\r?\n)* {0,3}#(?=[ \t])([^\r\n]+)/.exec(markdown)?.[1];
  return heading?.replace(/[ \t]+#+[ \t]*$/, "").trim() || markdownExportName(format, fallback);
};

/** Notion writes callouts as raw <aside> HTML, which a note would show as text. */
export const convertNotionCallouts = (markdown: string) => {
  if (!/<aside>/i.test(markdown)) return markdown;
  const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.split(/\r?\n/);
  const output: string[] = [];
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && /^\s*[`~]+\s*$/.test(line)) fence = undefined;
      output.push(line);
      continue;
    }
    if (marker) { fence = marker; output.push(line); continue; }
    const open = /^(\s*)<aside>\s*(.*)$/i.exec(line);
    const end = open ? lines.findIndex((candidate, at) => at >= i && /<\/aside>\s*$/i.test(candidate)) : -1;
    if (!open || end < 0) { output.push(line); continue; }
    const content = [open[2]!, ...lines.slice(i + 1, end + 1)];
    content[content.length - 1] = content.at(-1)!.replace(/<\/aside>\s*$/i, "");
    while (content.length && !content[0]!.trim()) content.shift();
    while (content.length && !content.at(-1)!.trim()) content.pop();
    for (const text of content) {
      const inner = text.startsWith(open[1]!) ? text.slice(open[1]!.length) : text;
      output.push(`${open[1]}> ${inner}`.trimEnd());
    }
    i = end;
  }
  return output.join(newline);
};
