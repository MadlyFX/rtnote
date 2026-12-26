import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { embedMermaidForPreview } from "./phone-preview-mermaid.ts";

const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
afterEach(() => {
  if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
  else delete globalThis.document;
});

const block = (current, name) => `<div class="rtnote-mermaid-code-block"><div class="rtnote-mermaid-preview" data-current="${current}">
  ${name ? `<div class="rtnote-mermaid-svg"><svg><text>${name}</text></svg></div>` : ""}</div></div>`;

describe("phone preview mermaid", () => {
  test("copies each drawing to its own block when earlier diagrams are not drawn yet", async () => {
    const { document } = parseHTML(`<html><body>
      <div id="editor">${block(false)}${block(false, "outdated")}${block(true, "third")}</div>
      <div id="preview">${["not a diagram", "not a diagram either", "graph TD"].map((source) =>
        `<pre><code class="language-mermaid">${source}</code></pre>`).join("")}</div>
    </body></html>`);
    globalThis.document = document;
    const preview = document.getElementById("preview");

    await embedMermaidForPreview(preview, { view: { dom: document.getElementById("editor") } });

    const [first, second, third] = preview.children;
    expect(third.className).toBe("rtnote-phone-mermaid");
    expect(third.textContent).toBe("third");
    // Undrawn and outdated diagrams are rendered again; these sources are invalid.
    expect(first.textContent).toBe("not a diagram");
    expect(second.textContent).toBe("not a diagram either");
  });
});
