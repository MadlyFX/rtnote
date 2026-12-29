import { LINK_PREVIEW_LIMITS, type LinkPreview } from "@rtnote/shared";

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", hellip: "\u2026", mdash: "\u2014", ndash: "\u2013",
  lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", laquo: "\u00ab", raquo: "\u00bb", middot: "\u00b7",
  bull: "\u2022", copy: "\u00a9", reg: "\u00ae", trade: "\u2122",
};

const decodeEntities = (value: string) =>
  value.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/g, (match, decimal, hex, name) => {
    if (name) return ENTITIES[name] ?? match;
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
  });

/** Plain text on one line, without control, zero-width or direction-changing characters. */
const cleanText = (value: string | undefined, limit: number) => {
  // Bounded before decoding: an entity is at most ten characters long.
  const text = decodeEntities((value ?? "").slice(0, limit * 10))
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu, "")
    .trim();
  const characters = Array.from(text);
  return characters.length > limit ? `${characters.slice(0, limit - 1).join("").trimEnd()}\u2026` : text;
};

const RAW_TEXT_TAGS = new Set(["script", "style", "noscript", "template", "textarea", "iframe"]);

/** Reads the attributes that start at `from`. Returns null when the tag never ends. */
const readAttributes = (html: string, from: number) => {
  const attributes: Record<string, string> = {};
  const token = /[\s/]*(?:(>)|([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?|=)/y;
  token.lastIndex = from;
  for (let match = token.exec(html); match; match = token.exec(html)) {
    if (match[1]) return { attributes, end: token.lastIndex };
    const name = match[2]?.toLowerCase();
    if (name && !(name in attributes)) attributes[name] = match[3] ?? match[4] ?? match[5] ?? "";
  }
  return null;
};

/**
 * Reads the title and description from a page's head in one forward pass, so
 * hostile markup costs no more than its length. The result is untrusted plain
 * text: it is stored as text nodes and never as markup.
 */
export const parseLinkPreviewHtml = (html: string): LinkPreview => {
  const lower = html.toLowerCase();
  // Case folding can change the length of some characters; then keep the original.
  const search = lower.length === html.length ? lower : html;
  const meta: Record<string, string> = {};
  let title: string | undefined;

  for (let index = search.indexOf("<"); index !== -1; index = search.indexOf("<", index)) {
    if (search.startsWith("<!--", index)) {
      index = search.indexOf("-->", index + 4);
      if (index === -1) break;
      continue;
    }
    const name = /^<([a-z][a-z0-9]{0,15})(?=[\s/>])/.exec(search.slice(index, index + 18))?.[1];
    if (name === "body") break;
    index += 1 + (name?.length ?? 0);
    if (name === "meta") {
      const tag = readAttributes(html, index);
      if (!tag) break;
      const key = (tag.attributes.property ?? tag.attributes.name ?? "").toLowerCase();
      if (/^(?:og:(?:title|description|site_name)|twitter:(?:title|description)|description)$/.test(key) && !meta[key]) {
        meta[key] = tag.attributes.content ?? "";
      }
      index = tag.end;
    } else if (name === "title" || (name && RAW_TEXT_TAGS.has(name))) {
      const start = search.indexOf(">", index) + 1;
      const end = start ? search.indexOf(`</${name}`, start) : -1;
      if (end === -1) break;
      if (name === "title") title ??= html.slice(start, end);
      index = end + 2;
    }
  }

  return {
    title: cleanText(meta["og:title"] || meta["twitter:title"] || title, LINK_PREVIEW_LIMITS.title),
    description: cleanText(meta["og:description"] || meta["twitter:description"] || meta.description, LINK_PREVIEW_LIMITS.description),
    siteName: cleanText(meta["og:site_name"], LINK_PREVIEW_LIMITS.siteName),
  };
};

/** Decodes a page using its declared character set, or UTF-8. */
export const decodeHtml = (bytes: Uint8Array, contentType: string) => {
  const head = new TextDecoder("windows-1252").decode(bytes.subarray(0, 1_024));
  const charset = /charset\s*=\s*["']?([\w-]{1,40})/i.exec(contentType)?.[1]
    ?? /<meta[^>]{0,200}charset\s*=\s*["']?([\w-]{1,40})/i.exec(head)?.[1]
    ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
};
