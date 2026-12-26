import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { restoreTestGlobal } from "../../lib/restore-test-global.mjs";
import { useEditorNoteSearchController } from "./useEditorNoteSearchController.ts";
import {
  NOTE_SEARCH_HIGHLIGHT_PLUGIN_KEY,
  createNoteSearchHighlightPlugin,
  formatNoteSearchMatchLabel,
  getNextSearchMatchIndex,
  getSearchNavigationIdentity,
  getSearchMatchesFromDocument,
  shouldDiscardPluginNoteSearchRequest,
  shouldResetNoteSearchForMemoChange,
} from "./note-search.ts";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { content: "text*", group: "block" },
    text: { group: "inline" },
  },
});

const documentWithParagraphs = (...paragraphs) => schema.node(
  "doc",
  null,
  paragraphs.map((text) => schema.node("paragraph", null, text ? schema.text(text) : undefined)),
);

describe("note search", () => {
  test("finds case-insensitive document positions", () => {
    const matches = getSearchMatchesFromDocument(
      documentWithParagraphs("Alpha beta ALPHA"),
      "alpha",
    );

    expect(matches).toEqual([
      { from: 1, to: 6 },
      { from: 12, to: 17 },
    ]);
  });

  test("matches literal backslashes and preserves query whitespace", () => {
    const doc = documentWithParagraphs("a\\b  c");
    expect(getSearchMatchesFromDocument(doc, "\\")).toEqual([{ from: 2, to: 3 }]);
    expect(getSearchMatchesFromDocument(doc, "  ")).toEqual([{ from: 4, to: 6 }]);
    expect(getSearchMatchesFromDocument(doc, " c")).toEqual([{ from: 5, to: 7 }]);
  });

  test("does not match across block boundaries", () => {
    const doc = documentWithParagraphs("beta", "alpha");
    expect(getSearchMatchesFromDocument(doc, "betaalpha")).toEqual([]);
    expect(getSearchMatchesFromDocument(doc, "alpha")).toEqual([{ from: 7, to: 12 }]);
  });

  test("returns non-overlapping matches", () => {
    expect(getSearchMatchesFromDocument(documentWithParagraphs("aaaa"), "aa")).toEqual([
      { from: 1, to: 3 },
      { from: 3, to: 5 },
    ]);
  });

  test("wraps navigation and formats the result label", () => {
    expect(getNextSearchMatchIndex(2, 1, 3)).toBe(0);
    expect(getNextSearchMatchIndex(0, -1, 3)).toBe(2);
    expect(getNextSearchMatchIndex(4, 1, 0)).toBe(0);
    expect(formatNoteSearchMatchLabel("alpha", 1, 3)).toBe("2/3");
    expect(formatNoteSearchMatchLabel("alpha", 0, 0)).toBe("0/0");
    expect(formatNoteSearchMatchLabel("  ", 0, 3)).toBe("1/3");
    expect(formatNoteSearchMatchLabel("", 0, 0)).toBe("0/0");
  });

  test("resets in-note search when switching notes, including leftover plugin jumps", () => {
    expect(shouldResetNoteSearchForMemoChange("note-a", "note-b")).toBe(true);
    expect(shouldResetNoteSearchForMemoChange("note-a", "note-a")).toBe(false);
    expect(shouldResetNoteSearchForMemoChange(null, "note-b")).toBe(true);
    expect(shouldResetNoteSearchForMemoChange(null, null)).toBe(false);
    // Desktop create keeps the editor instance key while the local id remaps.
    expect(shouldResetNoteSearchForMemoChange("memo_local_1", "memo_local_1")).toBe(false);
    expect(shouldDiscardPluginNoteSearchRequest(
      { noteId: "note-a" },
      "note-b",
    )).toBe(true);
    expect(shouldDiscardPluginNoteSearchRequest(
      { noteId: "note-a" },
      "note-a",
    )).toBe(false);
    expect(shouldDiscardPluginNoteSearchRequest(null, "note-b")).toBe(false);
    expect(shouldDiscardPluginNoteSearchRequest({ noteId: "note-a" }, null)).toBe(true);
  });

  test("does not treat document edits as a new search navigation request", () => {
    const identityBeforeEdit = getSearchNavigationIdentity("memo-1", "note", "alpha");
    const matchesBeforeEdit = getSearchMatchesFromDocument(
      documentWithParagraphs("alpha before"),
      "alpha",
    );
    const identityAfterEdit = getSearchNavigationIdentity("memo-1", "note", "alpha");
    const matchesAfterEdit = getSearchMatchesFromDocument(
      documentWithParagraphs("changed text", "alpha after"),
      "alpha",
    );

    expect(matchesAfterEdit).not.toEqual(matchesBeforeEdit);
    expect(identityAfterEdit).toBe(identityBeforeEdit);
    expect(getSearchNavigationIdentity("memo-1", "note", "beta")).not.toBe(identityBeforeEdit);
  });
});

const highlightState = (state) => NOTE_SEARCH_HIGHLIGHT_PLUGIN_KEY.getState(state);
const setHighlight = (state, query, activeIndex = 0) =>
  state.apply(state.tr.setMeta(NOTE_SEARCH_HIGHLIGHT_PLUGIN_KEY, { query, activeIndex }));
const activeMatches = (state) => highlightState(state).decorations.find()
  .filter((decoration) => decoration.type.attrs.class.includes("rtnote-search-match-active"))
  .map(({ from }) => from);

describe("note search highlights", () => {
  test("search again only when the query or the document changes", () => {
    let state = EditorState.create({
      doc: documentWithParagraphs("alpha beta alpha"),
      plugins: [createNoteSearchHighlightPlugin(() => ({ query: "", activeIndex: 0 }))],
    });
    expect(highlightState(state).decorations.find()).toEqual([]);

    state = setHighlight(state, "alpha");
    const { matches } = highlightState(state);
    expect(matches).toEqual([{ from: 1, to: 6 }, { from: 12, to: 17 }]);
    expect(activeMatches(state)).toEqual([1]);

    state = setHighlight(state, "alpha", 1);
    expect(highlightState(state).matches).toBe(matches);
    expect(activeMatches(state)).toEqual([12]);

    const beforeSelection = highlightState(state);
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 2)));
    expect(highlightState(state)).toBe(beforeSelection);

    state = state.apply(state.tr.insertText(" alpha", 17));
    expect(highlightState(state).matches).toHaveLength(3);

    state = setHighlight(state, "");
    expect(highlightState(state).decorations.find()).toEqual([]);
  });
});

describe("note search controller", () => {
  const globals = ["window", "document", "Node", "Element", "IS_REACT_ACT_ENVIRONMENT"];
  let root;
  afterEach(async () => {
    if (root) await act(async () => root.unmount());
    root = undefined;
    for (const key of globals) restoreTestGlobal(key);
  });

  test("keeps one registered plugin while the query changes", async () => {
    const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
    window.requestAnimationFrame = () => 0;
    Object.assign(globalThis, {
      window,
      document: window.document,
      Node: window.Node,
      Element: window.Element,
      IS_REACT_ACT_ENVIRONMENT: true,
    });

    const calls = { register: 0, unregister: 0 };
    let state = EditorState.create({ doc: documentWithParagraphs("alpha beta alpha") });
    const editor = {
      isDestroyed: false,
      extensionManager: {},
      get state() { return state; },
      view: { dispatch: (tr) => { state = state.apply(tr); } },
      registerPlugin: (plugin) => {
        calls.register += 1;
        state = state.reconfigure({ plugins: [...state.plugins, plugin] });
      },
      unregisterPlugin: () => {
        calls.unregister += 1;
        state = state.reconfigure({ plugins: [] });
      },
      chain: () => ({ setTextSelection: () => ({ scrollIntoView: () => ({ run: () => true }) }) }),
    };
    const Harness = ({ query, markdownMode = false }) => {
      useEditorNoteSearchController({
        markdownMode,
        markdownSource: "",
        markdownSourceEditorRef: useRef(null),
        contentSearchQuery: query,
        dirtyVersion: 0,
        editor,
        editorInstanceKey: "memo-1",
        editorScrollContainerRef: useRef(null),
        memoId: "memo-1",
        readOnly: false,
        replaceFocusToken: 0,
        searchFocusToken: 0,
      });
      return null;
    };
    root = createRoot(window.document.getElementById("root"));
    const render = (props) => act(async () => root.render(createElement(Harness, props)));

    for (const query of ["", "a", "al", "alpha"]) await render({ query });
    expect(calls).toEqual({ register: 1, unregister: 0 });
    expect(highlightState(state).query).toBe("alpha");
    expect(highlightState(state).matches).toHaveLength(2);

    // Returning from the Markdown source editor registers it with the current query.
    await render({ query: "beta", markdownMode: true });
    expect(calls).toEqual({ register: 1, unregister: 1 });
    await render({ query: "beta" });
    expect(highlightState(state).matches).toHaveLength(1);
  });
});
