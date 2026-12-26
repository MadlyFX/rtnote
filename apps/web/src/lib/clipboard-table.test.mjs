import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { markdownToDoc } from "@rtnote/shared";
import { DOMParser as LinkedomParser } from "linkedom";
import { clipboardTableToMarkdown, getClipboardTableOverFiles } from "./clipboard-table.ts";

const originalParser = Object.getOwnPropertyDescriptor(globalThis, "DOMParser");
beforeAll(() => { globalThis.DOMParser = LinkedomParser; });
afterAll(() => {
  if (originalParser) Object.defineProperty(globalThis, "DOMParser", originalParser);
  else delete globalThis.DOMParser;
});

const clipboard = (html, extra = {}) => ({ getData: (type) => ({ "text/html": html, ...extra })[type] ?? "" });
const png = { type: "image/png" };
const page = (body) => `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><style>td{color:red}</style></head><body>${body}</body></html>`;
const excel = page(`<table border=0 cellpadding=0><!--StartFragment--><col width=72 span=2>
  <tr height=20><td>Name</td><td align="right">Score</td></tr>
  <tr height=20><td>Alice<br>Class 1</td><td align="right">9|5</td></tr><!--EndFragment--></table>`);

describe("copied spreadsheet cells", () => {
  test("win over the attached picture", () => {
    expect(getClipboardTableOverFiles(clipboard(excel), [png])).toBe("table");
    expect(getClipboardTableOverFiles(clipboard(page("<table><tr><td>One</td></tr></table>")), [png])).toBe("single-cell");
    expect(getClipboardTableOverFiles(clipboard(excel), [])).toBeNull();
  });

  test("leave real pictures, other files and mixed content alone", () => {
    const table = "<table><tr><td>A</td><td>B</td></tr></table>";
    expect(getClipboardTableOverFiles(clipboard('<img src="https://example.com/a.png">'), [png])).toBeNull();
    expect(getClipboardTableOverFiles(clipboard('<table><tr><td><img src="https://example.com/a.png"></td></tr></table>'), [png])).toBeNull();
    expect(getClipboardTableOverFiles(clipboard(page(`<p>Intro</p>${table}`)), [png])).toBeNull();
    expect(getClipboardTableOverFiles(clipboard(page(`${table}${table}`)), [png])).toBeNull();
    expect(getClipboardTableOverFiles(clipboard(excel), [png, { type: "application/pdf" }])).toBeNull();
    expect(getClipboardTableOverFiles(clipboard(excel, { "vscode-editor-data": "{}" }), [png])).toBeNull();
    expect(getClipboardTableOverFiles(clipboard(`<table data-pm-slice="1 1 []"><tr><td>A</td><td>B</td></tr></table>`), [png])).toBeNull();
  });

  test("become a Markdown table that reads back with the same cells", () => {
    const markdown = clipboardTableToMarkdown(clipboard(excel), [png]);
    expect(markdown).toStartWith("| Name");
    const rows = markdownToDoc(markdown).content[0].content;
    expect(rows).toHaveLength(2);
    expect(rows[0].content.map((cell) => cell.type)).toEqual(["tableHeader", "tableHeader"]);
    expect(rows[1].content[0].content[0].content.map((node) => node.text ?? node.type)).toEqual(["Alice", "hardBreak", "Class 1"]);
    expect(rows[1].content[1].content[0].content[0].text).toBe("9|5");
    expect(clipboardTableToMarkdown(clipboard(page("<table><tr><td>One</td></tr></table>")), [png])).toBeNull();
  });

  test("keep merged cells and drop scripts, handlers and unsafe links in source mode", () => {
    const markdown = clipboardTableToMarkdown(clipboard(page(`<table><tr><td colspan="2" onclick="x()">Total<script>bad()</script></td></tr>
      <tr><td><a href="javascript:bad()">A</a></td><td><a href="https://example.com/">B</a></td></tr></table>`)), []);
    expect(markdown).toContain('colspan="2"');
    expect(markdown).toContain("[B](https://example.com/)");
    expect(markdown).not.toMatch(/script|onclick|bad\(/);
  });
});
