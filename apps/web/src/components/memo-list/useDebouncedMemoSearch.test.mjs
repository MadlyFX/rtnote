import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { StrictMode, act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { useDebouncedMemoSearch } from "./useDebouncedMemoSearch.ts";

const globals = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"];
const originals = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const DEBOUNCE_MS = 30;
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS * 3)));

let root;
let input;
let parent;
let searches;
let selectionClears;

beforeEach(async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  globalThis.window = Object.assign(window, { setTimeout, clearTimeout });
  globalThis.document = window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  searches = [];
  selectionClears = 0;

  const Harness = () => {
    const [search, setSearch] = useState("");
    const [searchBarOpen, setSearchBarOpen] = useState(true);
    const [scope, setScope] = useState("inbox");
    parent = { search, setSearch, setSearchBarOpen, setScope };
    input = useDebouncedMemoSearch({
      search,
      searchBarOpen,
      debounceMs: DEBOUNCE_MS,
      onClearSelection: () => { selectionClears += 1; },
      onSearch: (value) => {
        searches.push([scope, value]);
        setSearch(value);
      },
    });
    return null;
  };
  root = createRoot(window.document.getElementById("root"));
  await act(async () => root.render(createElement(StrictMode, null, createElement(Harness))));
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  root = undefined;
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
});

const type = (value) => act(async () => input.handleSearchChange(value));

describe("memo list search input", () => {
  test("shows typing at once and searches the last keystroke once", async () => {
    await type("a");
    await type("ab");
    await type("abc");
    expect(input.draftSearch).toBe("abc");
    expect(searches).toEqual([]);

    await settle();
    expect(searches).toEqual([["inbox", "abc"]]);
    expect(selectionClears).toBe(1);
    expect(input.draftSearch).toBe("abc");
  });

  test("clears at once, including text that was not searched yet", async () => {
    await type("abc");
    await settle();
    await type("");
    expect(searches.at(-1)).toEqual(["inbox", ""]);

    await type("x");
    await act(async () => input.clearSearchImmediately());
    expect(input.draftSearch).toBe("");
    await settle();
    expect(searches).toHaveLength(2);
  });

  test("waits for IME text to be composed", async () => {
    await act(async () => input.handleSearchCompositionStart());
    await type("n");
    await type("ni");
    await settle();
    expect(input.draftSearch).toBe("ni");
    expect(searches).toEqual([]);

    await act(async () => input.handleSearchCompositionEnd("你"));
    await settle();
    expect(searches).toEqual([["inbox", "你"]]);
  });

  test("leaving the input searches at once, even when the composition never ends", async () => {
    await act(async () => input.handleSearchCompositionStart());
    await type("ni");
    await act(async () => input.handleSearchBlur("ni"));
    expect(searches).toEqual([["inbox", "ni"]]);

    await type("nil");
    await settle();
    expect(searches.at(-1)).toEqual(["inbox", "nil"]);
  });

  test("a delayed search uses the parent's latest callback", async () => {
    await type("abc");
    await act(async () => parent.setScope("archive"));
    await settle();
    expect(searches).toEqual([["archive", "abc"]]);
  });

  test("a search changed elsewhere replaces the text and cancels the delayed search", async () => {
    await type("abc");
    await act(async () => parent.setSearch("tag"));
    expect(input.draftSearch).toBe("tag");
    await settle();
    expect(searches).toEqual([]);
  });

  test("closing the phone search bar discards text not searched yet", async () => {
    await type("abc");
    await act(async () => {
      parent.setSearch("");
      parent.setSearchBarOpen(false);
    });
    expect(input.draftSearch).toBe("");
    await settle();
    expect(searches).toEqual([]);
  });
});
