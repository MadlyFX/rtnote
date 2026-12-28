import type { TiptapDoc, TiptapNode, TiptapTextNode } from "./content";

const MEMO_LINK_PREFIX = "#memo=";

const HEADING_LINK_PREFIX = "/?heading=";

export type MemoLinkTarget = { memoId: string; heading: string | null };
export type DocHeadingAnchor = { level: number; text: string };

// encodeURIComponent leaves these alone, but parentheses end a Markdown link target.
const encodeHeading = (heading: string) => encodeURIComponent(heading)
  .replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * `#memo=<id>`, or `/?heading=<text>#memo=<id>` for a heading inside the note.
 *
 * The heading goes in front of the hash on purpose. Clients released before
 * heading links read everything after the last `#memo=` as the note id, so this
 * order still opens the note there, just at the top.
 */
export const createMemoLinkHref = (memoId: string, heading?: string | null): string => {
  const base = `${MEMO_LINK_PREFIX}${encodeURIComponent(memoId)}`;
  const section = heading?.trim();
  return section ? `${HEADING_LINK_PREFIX}${encodeHeading(section)}${base}` : base;
};

export const parseMemoLinkHref = (href: unknown): string | null => {
  if (typeof href !== "string" || !href) {
    return null;
  }

  const hash = href.includes("#") ? href.slice(href.lastIndexOf("#")) : href;
  if (!hash.startsWith(MEMO_LINK_PREFIX)) {
    return null;
  }

  const encoded = hash.slice(MEMO_LINK_PREFIX.length);
  if (!encoded) {
    return null;
  }

  try {
    const memoId = decodeURIComponent(encoded);
    return /^[0-9a-f]{32}$/i.test(memoId) ? `memo_${memoId}` : memoId;
  } catch {
    return null;
  }
};

export const parseMemoLinkTarget = (href: unknown): MemoLinkTarget | null => {
  const memoId = parseMemoLinkHref(href);
  if (!memoId || typeof href !== "string") return null;
  const match = /[?&]heading=([^&#]*)/.exec(href.slice(0, href.lastIndexOf("#")));
  if (!match) return { memoId, heading: null };
  try {
    return { memoId, heading: decodeURIComponent(match[1]!).trim() || null };
  } catch {
    return { memoId, heading: null };
  }
};

/** Headings of a note in reading order, for choosing a link target. */
export const extractDocHeadingAnchors = (doc: TiptapDoc): DocHeadingAnchor[] => {
  const headings: DocHeadingAnchor[] = [];
  const textOf = (node: TiptapNode | TiptapTextNode): string => {
    if ("text" in node) return node.text;
    return "content" in node ? node.content?.map(textOf).join("") ?? "" : "";
  };
  const visit = (node: TiptapNode | TiptapTextNode) => {
    if (node.type === "heading") {
      const text = textOf(node).trim();
      const level = Number("attrs" in node ? node.attrs?.level : 1);
      if (text) headings.push({ level: level >= 1 && level <= 6 ? level : 1, text });
      return;
    }
    if ("content" in node) node.content?.forEach(visit);
  };
  doc.content.forEach(visit);
  return headings;
};

export const collectMemoLinkIds = (doc: TiptapDoc): string[] => {
  const memoIds = new Set<string>();
  const visit = (node: TiptapNode | TiptapTextNode) => {
    if ("attrs" in node) {
      const memoId = parseMemoLinkHref(node.attrs?.href);
      if (memoId) memoIds.add(memoId);
    }
    if ("marks" in node) {
      for (const mark of node.marks ?? []) {
        const memoId = parseMemoLinkHref(mark.attrs?.href);
        if (memoId) memoIds.add(memoId);
      }
    }
    if ("content" in node) node.content?.forEach(visit);
  };

  doc.content.forEach(visit);
  return [...memoIds];
};
