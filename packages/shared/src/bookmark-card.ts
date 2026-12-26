import type { TiptapNode, TiptapTextNode } from "./content";
import { parseExternalVideoUrl, VIDEO_LINK_CLASS } from "./video-embed";

/**
 * A bookmark card is an ordinary paragraph: a link with this class, then
 * optionally a line break and plain text. Released editors keep all of it and
 * show a link with a line of text (see VIDEO_LINK_CLASS for why).
 */
export const BOOKMARK_LINK_CLASS = "rtnote-bookmark-card";

export const LINK_PREVIEW_LIMITS = { title: 200, description: 300, siteName: 80 } as const;

export type LinkPreview = { title: string; description: string; siteName: string };

/** Host of an http(s) address, or null when it cannot be a card. */
export const bookmarkHost = (href: string): string | null => {
  try {
    const url = new URL(href);
    return url.protocol === "https:" || url.protocol === "http:" ? url.host : null;
  } catch {
    return null;
  }
};

const linkText = (text: string, href: string, className: string): TiptapTextNode => ({
  type: "text",
  text,
  marks: [{ type: "link", attrs: { href, target: "_blank", rel: "noopener noreferrer nofollow", class: className } }],
});

const textOf = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");

/** A video for playable addresses, otherwise a card. The preview may be missing. */
export const createLinkCard = (href: string, title: string, preview?: Partial<LinkPreview> | null): TiptapNode | null => {
  const host = bookmarkHost(href);
  if (!host) return null;
  if (parseExternalVideoUrl(href)) {
    return { type: "paragraph", content: [linkText(title.trim() || href, href, VIDEO_LINK_CLASS)] };
  }
  const heading = title.trim() || textOf(preview?.title) || host;
  const site = textOf(preview?.siteName) || host;
  const details = [textOf(preview?.description), site === heading ? "" : site].filter(Boolean).join(" · ");
  return {
    type: "paragraph",
    content: [
      linkText(heading, href, BOOKMARK_LINK_CLASS),
      ...(details ? [{ type: "hardBreak" }, { type: "text", text: details } as TiptapTextNode] : []),
    ],
  };
};
