import { describe, expect, test } from "bun:test";
import {
  collectMemoLinkIds,
  createMemoLinkHref,
  extractDocHeadingAnchors,
  parseMemoLinkHref,
  parseMemoLinkTarget,
} from "./note-links.ts";
import { docToMarkdown, markdownToDoc } from "./content.ts";

describe("stable memo links", () => {
  test("round trips a memo id through the internal link format", () => {
    const href = createMemoLinkHref("memo/café 1");

    expect(href).toBe("#memo=memo%2Fcaf%C3%A9%201");
    expect(parseMemoLinkHref(href)).toBe("memo/café 1");
  });

  test("rejects unrelated links", () => {
    expect(parseMemoLinkHref("https://example.com")).toBeNull();
    expect(parseMemoLinkHref("#memo=")).toBeNull();
  });

  test("reads memo ids from resolved hash URLs", () => {
    expect(parseMemoLinkHref("/#memo=memo_flow")).toBe("memo_flow");
    expect(parseMemoLinkHref("http://127.0.0.1:5173/#memo=memo_flow")).toBe("memo_flow");
    expect(parseMemoLinkHref("http://127.0.0.1:5173/#memo=memo%2F%C3%A9")).toBe("memo/é");
  });

  test("restores the memo_ prefix when a model drops it from the hash", () => {
    expect(parseMemoLinkHref("#memo=04833dc5c42d4286800f13be0405f099")).toBe("memo_04833dc5c42d4286800f13be0405f099");
    expect(parseMemoLinkHref("#memo=memo_04833dc5c42d4286800f13be0405f099")).toBe("memo_04833dc5c42d4286800f13be0405f099");
  });

  test("preserves memo links in Markdown", () => {
    const markdown = "See [Project notes](#memo=memo_project).";
    const doc = markdownToDoc(markdown);

    expect(doc.content[0]?.content?.[1]).toMatchObject({
      type: "text",
      text: "Project notes",
      marks: [{ type: "link", attrs: { href: "#memo=memo_project" } }],
    });
    expect(docToMarkdown(doc)).toBe(markdown);
  });

  test("collects unique referenced memo ids from link marks", () => {
    const doc = markdownToDoc("[Project](#memo=memo_project) and [Project copy](#memo=memo_project) and [To-do](#memo=memo_todo)");

    expect(collectMemoLinkIds(doc)).toEqual(["memo_project", "memo_todo"]);
  });

  describe("links to a heading", () => {
    // The parser shipped before heading links, copied from 726d5a11.
    const releasedParser = (href) => {
      const hash = href.includes("#") ? href.slice(href.lastIndexOf("#")) : href;
      return hash.startsWith("#memo=") ? decodeURIComponent(hash.slice("#memo=".length)) : null;
    };
    const heading = "1) C++ & \"setup\" #memo=x (caf\u00e9)";

    test("round trip the heading and still open the note in released clients", () => {
      const href = createMemoLinkHref("memo_guide", heading);
      expect(parseMemoLinkTarget(href)).toEqual({ memoId: "memo_guide", heading });
      expect(parseMemoLinkHref(href)).toBe("memo_guide");
      expect(releasedParser(href)).toBe("memo_guide");
      expect(createMemoLinkHref("memo_guide", "  ")).toBe("#memo=memo_guide");
    });

    test("read plain, resolved and malformed links", () => {
      expect(parseMemoLinkTarget("#memo=memo_a")).toEqual({ memoId: "memo_a", heading: null });
      expect(parseMemoLinkTarget("https://notes.example/?heading=Intro#memo=memo_a")).toEqual({ memoId: "memo_a", heading: "Intro" });
      expect(parseMemoLinkTarget("/?heading=%E0%A4%A#memo=memo_a")).toEqual({ memoId: "memo_a", heading: null });
      expect(parseMemoLinkTarget("/?heading=Intro")).toBeNull();
    });

    test("survive Markdown", () => {
      const href = createMemoLinkHref("memo_guide", heading);
      const doc = markdownToDoc(`[Guide](${href})`);
      expect(doc.content[0].content[0].marks[0].attrs.href).toBe(href);
      expect(docToMarkdown(doc)).toBe(`[Guide](${href})`);
      expect(collectMemoLinkIds(doc)).toEqual(["memo_guide"]);
    });

    test("offer the note's headings in reading order", () => {
      expect(extractDocHeadingAnchors(markdownToDoc("# One **bold**\n\ntext\n\n##  \n\n> ### Quoted"))).toEqual([
        { level: 1, text: "One bold" }, { level: 3, text: "Quoted" },
      ]);
    });
  });
});
