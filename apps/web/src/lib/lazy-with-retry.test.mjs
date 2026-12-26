import { afterEach, describe, expect, test } from "bun:test";
import { Component, Suspense, act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import {
  allowFailedLazyRetry,
  buildErrorDetailsText,
  formatErrorSummary,
  isChunkLoadError,
  lazyWithRetry,
  loadWithChunkRetry,
} from "./lazy-with-retry.ts";

const chunkFailure = () => new TypeError("Failed to fetch dynamically imported module");

describe("lazyWithRetry helpers", () => {
  test("detects Vite, Safari, and Webpack dynamic chunk load failures", () => {
    expect(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://example.com/assets/TableEditorPane-123.js"))).toBe(true);
    expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError(new Error("error loading dynamically imported module"))).toBe(true);
    const chunkErr = new Error("Loading chunk 42 failed.");
    chunkErr.name = "ChunkLoadError";
    expect(isChunkLoadError(chunkErr)).toBe(true);
    expect(isChunkLoadError(new Error("Cannot read properties of undefined (reading 'id')"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });

  test("retries a chunk load failure once", async () => {
    let calls = 0;
    expect(await loadWithChunkRetry(async () => {
      calls += 1;
      if (calls === 1) throw chunkFailure();
      return "loaded";
    })).toBe("loaded");
    expect(calls).toBe(2);

    calls = 0;
    await expect(loadWithChunkRetry(async () => {
      calls += 1;
      throw chunkFailure();
    })).rejects.toThrow("Failed to fetch dynamically imported module");
    expect(calls).toBe(2);
  });

  test("does not retry errors that are not chunk failures", async () => {
    let calls = 0;
    await expect(loadWithChunkRetry(async () => {
      calls += 1;
      throw new Error("Syntax or evaluation error");
    })).rejects.toThrow("Syntax or evaluation error");
    expect(calls).toBe(1);
  });

  test("formats concise summary and structured clipboard details", () => {
    const err = chunkFailure();
    expect(formatErrorSummary(err)).toBe("TypeError: Failed to fetch dynamically imported module");
    expect(formatErrorSummary(new Error("x".repeat(300)), 50).length).toBe(50);

    const details = buildErrorDetailsText(err, {
      componentStack: "\n    at TableEditorPane",
      href: "https://notes.example.com/notes/123",
    });
    expect(details).toContain("Name: TypeError");
    expect(details).toContain("Message: Failed to fetch dynamically imported module");
    expect(details).toContain("URL: https://notes.example.com/notes/123");
    expect(details).toContain("Component Stack:\nat TableEditorPane");
  });
});

describe("lazyWithRetry rendering", () => {
  const globals = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"];
  const originals = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let root;
  afterEach(async () => {
    if (root) await act(async () => root.unmount());
    root = undefined;
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });

  let boundary;
  class Boundary extends Component {
    state = { error: null };
    static getDerivedStateFromError(error) { return { error }; }
    componentDidCatch() { allowFailedLazyRetry(); }
    render() {
      boundary = this;
      return this.state.error ? "failed" : this.props.children;
    }
  }

  const mount = () => {
    const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
    globalThis.window = window;
    globalThis.document = window.document;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const container = window.document.getElementById("root");
    root = createRoot(container, { onCaughtError: () => undefined });
    const render = (Pane, props) => act(async () => {
      root.render(createElement(Boundary, null, createElement(Suspense, { fallback: "loading" }, createElement(Pane, props))));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    return { container, render };
  };

  test("a persistent failure reaches the boundary instead of importing forever, and a retry imports again", async () => {
    let calls = 0;
    const Pane = lazyWithRetry(async () => {
      calls += 1;
      if (calls <= 2) throw chunkFailure();
      return { default: () => "ready" };
    });
    const { container, render } = mount();

    await render(Pane, {});
    expect(container.textContent).toBe("failed");
    expect(calls).toBe(2);

    await act(async () => {
      boundary.setState({ error: null });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.textContent).toBe("ready");
    expect(calls).toBe(3);
  });

  test("keeps the loaded pane mounted when its parent renders again", async () => {
    let mounts = 0;
    const Pane = lazyWithRetry(async () => ({
      default: ({ label }) => {
        const [id] = useState(() => { mounts += 1; return mounts; });
        return `${label}:${id}`;
      },
    }));
    const { container, render } = mount();

    await render(Pane, { label: "first" });
    const initial = container.textContent;
    await render(Pane, { label: "second" });
    expect(container.textContent).toBe(initial.replace("first", "second"));
  });
});
