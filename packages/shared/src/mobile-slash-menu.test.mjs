import { describe, expect, test } from "bun:test";
import { Editor, getSchema } from "@tiptap/core";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { createRTNoteDocumentExtensions } from "./index.ts";
import { createRTNoteMarkdownMathematics } from "./mathematics-markdown.ts";
import {
  MOBILE_EDITOR_ACTIVE_FLAGS,
  MOBILE_EDITOR_TOOLBAR_ACTIONS,
  chainMobileBlockAction,
  executeMobileBlockAction,
  getMobileEditorCopy,
  getMobileEditorToolbarActionLabel,
  getMobileEditorToolbarActiveState,
} from "./mobile-editor.ts";
import { MOBILE_SLASH_COMMANDS, filterMobileSlashCommands, getMobileSlashTrigger } from "./mobile-slash-menu.ts";

const LOCALES = ["en-US", "zh-CN", "zh-TW", "ja", "pl", "ru", "es", "de", "fr"];
const createExtensions = () => createRTNoteDocumentExtensions({ mathematics: createRTNoteMarkdownMathematics(), markdown: true });
const schema = getSchema(createExtensions());
const text = (value) => (value ? [{ type: "text", text: value }] : []);
const paragraph = (value) => ({ type: "paragraph", content: text(value) });

/** State with the caret at the end of the first textblock. */
const stateOf = (block) => {
  const doc = schema.nodeFromJSON({ type: "doc", content: [block] });
  let end = 0;
  doc.descendants((node, pos) => {
    if (node.isTextblock && !end) end = pos + 1 + node.content.size;
  });
  return EditorState.create({ doc, selection: TextSelection.create(doc, end) });
};
const triggerIn = (value) => getMobileSlashTrigger(stateOf(paragraph(value)));

describe("slash trigger", () => {
  test("starts at the beginning of a paragraph or after whitespace", () => {
    expect(triggerIn("/")).toEqual({ from: 1, to: 2, query: "" });
    expect(triggerIn("/hea")).toEqual({ from: 1, to: 5, query: "hea" });
    expect(triggerIn("hello /tab")).toEqual({ from: 7, to: 11, query: "tab" });
  });

  test("leaves ordinary slashes alone", () => {
    for (const value of ["and/or", "https://example.test/a", "//", "3 / 4", "/two words", "x", ""]) {
      expect(triggerIn(value)).toBeNull();
    }
  });

  test("a slash in a long paragraph needs whitespace before it too", () => {
    const long = "a".repeat(500);
    expect(triggerIn(`${long}/h1`)).toBeNull();
    expect(triggerIn(`${long} /h1`)?.query).toBe("h1");
    expect(triggerIn(`/${"q".repeat(24)}`)?.query.length).toBe(24);
    expect(triggerIn(`/${"q".repeat(25)}`)).toBeNull();
    expect(triggerIn(`x/${"q".repeat(24)}`)).toBeNull();
  });

  test("only works in paragraphs, with a caret", () => {
    expect(getMobileSlashTrigger(stateOf({ type: "codeBlock", content: text("/h1") }))).toBeNull();
    expect(getMobileSlashTrigger(stateOf({ type: "heading", attrs: { level: 1 }, content: text("/h1") }))).toBeNull();
    const state = stateOf(paragraph("/h1"));
    expect(getMobileSlashTrigger(state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, 4))))).toBeNull();
  });
});

describe("slash commands", () => {
  const ids = (query, locale = "en-US") => filterMobileSlashCommands(query, locale).map(({ id }) => id);

  test("match names in the interface language and English aliases", () => {
    expect(ids("")).toEqual(MOBILE_SLASH_COMMANDS.map(({ id }) => id));
    expect(ids("H2")).toEqual(["heading2"]);
    expect(ids("todo")).toEqual(["taskList"]);
    expect(ids("tableau", "fr")).toEqual(["table"]);
    expect(ids("table", "ja")).toEqual(["table"]);
    expect(ids(getMobileEditorToolbarActionLabel("table", "zh-CN"), "zh-CN")).toEqual(["table"]);
    expect(ids("bg", "zh-CN")).toEqual(["table"]);
  });

  test("text that is not a command matches nothing", () => {
    for (const query of ["2", "10", "she", "not-a-command", "bg"]) expect(ids(query)).toEqual([]);
  });

  test("every command and toolbar button is named in every language", () => {
    for (const locale of LOCALES) {
      expect(getMobileEditorCopy(locale).slashMenu).toBeTruthy();
      for (const { id } of [...MOBILE_SLASH_COMMANDS, ...MOBILE_EDITOR_TOOLBAR_ACTIONS]) {
        expect(getMobileEditorToolbarActionLabel(id, locale)).toBeTruthy();
      }
    }
  });
});

describe("block actions on a real document", () => {
  const editorWith = (content, caret) => {
    const editor = new Editor({ element: null, extensions: createExtensions(), content: { type: "doc", content } });
    editor.commands.setTextSelection(caret ?? editor.state.doc.content.size - 1);
    return editor;
  };
  const blockIds = MOBILE_SLASH_COMMANDS.map(({ id }) => id).filter((id) => id !== "image" && id !== "voiceMemo");
  const nodeNames = {
    heading1: "heading", heading2: "heading", heading3: "heading", bulletList: "bulletList", orderedList: "orderedList",
    taskList: "taskList", table: "table", codeBlock: "codeBlock", blockquote: "blockquote", details: "details",
    horizontalRule: "horizontalRule",
  };

  test("each command replaces the query with its block and keeps the other text", () => {
    for (const id of blockIds) {
      const editor = editorWith([paragraph("Before"), paragraph("Keep /x")]);
      const { from, to } = getMobileSlashTrigger(editor.state);
      expect([id, chainMobileBlockAction(editor.can().chain().deleteRange({ from, to }), id).run()]).toEqual([id, true]);
      expect([id, chainMobileBlockAction(editor.chain().deleteRange({ from, to }), id).run()]).toEqual([id, true]);
      const names = [];
      editor.state.doc.descendants((node) => { names.push(node.type.name); });
      expect(names).toContain(nodeNames[id]);
      expect(editor.state.doc.textContent.replace(/\s+$/, "")).toBe("BeforeKeep");
      editor.state.doc.check();
      editor.destroy();
    }
  });

  test("a table is never put inside a table", () => {
    const editor = editorWith([paragraph("")]);
    editor.commands.insertTable({ rows: 2, cols: 2, withHeaderRow: true });
    expect(editor.isActive("table")).toBe(true);
    const before = JSON.stringify(editor.getJSON());
    expect(executeMobileBlockAction(editor, "table")).toBe(false);
    expect(JSON.stringify(editor.getJSON())).toBe(before);
    editor.destroy();
  });

  test("toolbar state reports the block at the caret", () => {
    const editor = editorWith([{ type: "heading", attrs: { level: 2 }, content: text("Title") }]);
    expect(getMobileEditorToolbarActiveState(editor)).toBe(MOBILE_EDITOR_ACTIVE_FLAGS.heading2);
    expect(getMobileEditorToolbarActiveState(null)).toBe(0);
    const flags = Object.values(MOBILE_EDITOR_ACTIVE_FLAGS);
    expect(flags.reduce((sum, flag) => sum | flag, 0)).toBe(flags.reduce((sum, flag) => sum + flag, 0));
    editor.destroy();
  });
});
