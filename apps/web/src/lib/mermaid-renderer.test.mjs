import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import mermaid from "mermaid";
import { MermaidRenderSkippedError, renderThemedMermaidSvg } from "./mermaid-renderer.ts";

test("official Mermaid accepts an implicit flowchart direction and reads the diagram configuration", async () => {
  const source = `%%{init: {"flowchart": {"curve": "linear"}}}%%
flowchart
  A --> B`;

  expect(await mermaid.parse(source)).toMatchObject({
    diagramType: "flowchart-v2",
    config: { flowchart: { curve: "linear" } },
  });
});

test("renderThemedMermaidSvg skips queued work when shouldStart returns false", async () => {
  await expect(
    renderThemedMermaidSvg("graph TD\n  A --> B", {
      palette: {
        bg: "#ffffff",
        fg: "#0f172a",
        line: "#64748b",
        accent: "#16a06e",
        muted: "#64748b",
        surface: "#f8fafc",
        border: "#cbd5e1",
      },
      font: "Inter, sans-serif",
      padding: 24,
      shouldStart: () => false,
    }),
  ).rejects.toBeInstanceOf(MermaidRenderSkippedError);
});

test("queued renders continue in hidden windows, where animation frames stop", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  globalThis.requestAnimationFrame = () => 0;
  try {
    const skipped = () => renderThemedMermaidSvg("graph TD", { palette: {}, font: "", padding: 0, shouldStart: () => false });
    const results = await Promise.race([
      Promise.allSettled([skipped(), skipped(), skipped()]),
      new Promise((resolve) => setTimeout(() => resolve("stalled"), 2_000)),
    ]);
    expect(results).toHaveLength(3);
    expect(results.every(({ reason }) => reason instanceof MermaidRenderSkippedError)).toBe(true);
  } finally {
    if (original) Object.defineProperty(globalThis, "requestAnimationFrame", original);
    else delete globalThis.requestAnimationFrame;
  }
});

test("MermaidCodeBlock gates off-screen rendering behind IntersectionObserver", () => {
  const source = readFileSync(new URL("../components/MermaidCodeBlock.tsx", import.meta.url), "utf8");
  expect(source).toContain("IntersectionObserver");
  expect(source).toContain("MermaidRenderSkippedError");
  expect(source).toContain("shouldStart");
});
