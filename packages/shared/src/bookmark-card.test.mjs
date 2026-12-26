import { describe, expect, test } from "bun:test";
import { BOOKMARK_LINK_CLASS, createLinkCard } from "./bookmark-card.ts";
import { docToMarkdown } from "./content.ts";
import { VIDEO_LINK_CLASS } from "./video-embed.ts";

const href = "https://example.com/post";
const preview = { title: "A post", description: "About\n  things", siteName: "Example" };
const markdown = (node) => docToMarkdown({ type: "doc", content: [node] });

describe("link cards", () => {
  test("use only node and mark types that released editors know", () => {
    const card = createLinkCard(href, "", preview);
    expect(card.type).toBe("paragraph");
    expect(card.content.map((node) => node.type)).toEqual(["text", "hardBreak", "text"]);
    expect(card.content[0].marks).toEqual([{ type: "link", attrs: {
      href, target: "_blank", rel: "noopener noreferrer nofollow", class: BOOKMARK_LINK_CLASS,
    } }]);
    expect(card.content[2].text).toBe("About things · Example");
  });

  test("stay a working link in Markdown", () => {
    expect(markdown(createLinkCard(href, "", preview))).toContain(`[A post](${href})`);
    const hostile = markdown(createLinkCard(href, "", { title: "x](javascript:alert(1)) <img src=x>" }));
    expect(hostile).toContain(`](${href})`);
    expect(hostile).not.toContain("x](javascript");
  });

  test("work without a preview and prefer the typed text", () => {
    expect(createLinkCard(href, "").content).toHaveLength(1);
    expect(createLinkCard(href, "").content[0].text).toBe("example.com");
    expect(createLinkCard(href, "Mine", preview).content[0].text).toBe("Mine");
  });

  test("turn video addresses into videos and refuse other schemes", () => {
    expect(createLinkCard("https://youtu.be/dQw4w9WgXcQ", "").content[0].marks[0].attrs.class).toBe(VIDEO_LINK_CLASS);
    for (const url of ["javascript:alert(1)", "mailto:a@example.com", "/local", "#memo=1"]) expect(createLinkCard(url, "x")).toBeNull();
  });
});
