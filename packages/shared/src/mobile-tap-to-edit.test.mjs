import { afterEach, describe, expect, test } from "bun:test";
import { Editor, getSchema } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { createRTNoteDocumentExtensions } from "./index.ts";
import { createRTNoteMarkdownMathematics } from "./mathematics-markdown.ts";
import { createMobileEditorBaseline } from "./mobile-editor-baseline.ts";
import {
  attachViewerBodyEditGestures,
  findEditorPosForTextOffset,
  isInteractiveViewerBodyTarget,
  isViewerTapWithinThreshold,
  parseMobileBodyFocusTarget,
  resolveEditorFocusPosition,
  resolveViewerBodyFocusTarget,
  snapEditorTextPosition,
} from "./mobile-tap-to-edit.ts";

const createExtensions = () => createRTNoteDocumentExtensions({ mathematics: createRTNoteMarkdownMathematics(), markdown: true });
const schema = getSchema(createExtensions());
const text = (value) => (value ? [{ type: "text", text: value }] : []);
const paragraph = (value) => ({ type: "paragraph", content: text(value) });
const doc = (...content) => schema.nodeFromJSON({ type: "doc", content });
const editorFor = (node, view = {}) => ({ isDestroyed: false, state: { doc: node }, view });

describe("mapping a tap to a caret position", () => {
  const note = doc(paragraph("Alpha"), paragraph("Beta gamma"), { type: "horizontalRule" }, paragraph("Delta"));

  test("snaps to a caret position, never to a gap or an atom", () => {
    expect(snapEditorTextPosition(note, -5)).toBe(1);
    expect(note.resolve(snapEditorTextPosition(note, 9999)).parent.textContent).toBe("Delta");
    expect(snapEditorTextPosition(note, Number.NaN)).toBe(note.content.size - 1);
    const rulePos = note.child(0).nodeSize + note.child(1).nodeSize;
    expect(note.resolve(snapEditorTextPosition(note, rulePos)).parent.textContent).toBe("Delta");
    for (let pos = 0; pos <= note.content.size; pos += 1) {
      expect(note.resolve(snapEditorTextPosition(note, pos)).parent.inlineContent).toBe(true);
    }
  });

  test("the text offset leads back to the same position everywhere", () => {
    const editor = editorFor(note);
    note.descendants((node, pos) => {
      if (!node.isTextblock) return;
      for (let offset = 0; offset <= node.content.size; offset += 1) {
        const at = pos + 1 + offset;
        const textOffset = note.textBetween(0, at, "\n", "").length;
        expect(findEditorPosForTextOffset(note, textOffset)).toBe(at);
        expect(resolveEditorFocusPosition(editor, { pos: at, textOffset })).toBe(at);
      }
    });
  });

  test("follows the text when the editor document is structured differently", () => {
    const quoted = doc({ type: "blockquote", content: [paragraph("Alpha")] }, paragraph("Beta gamma"));
    const textOffset = "Alpha\nBeta ".length;
    const pos = resolveEditorFocusPosition(editorFor(quoted), { pos: findEditorPosForTextOffset(note, textOffset), textOffset });
    expect(quoted.textBetween(0, pos, "\n")).toBe("Alpha\nBeta ");
  });

  test("a target past the end of a shorter document lands at its end", () => {
    const short = doc(paragraph("Hi"));
    expect(resolveEditorFocusPosition(editorFor(short), { pos: 5000, textOffset: 4990 })).toBe(3);
  });

  test("maps a tap deep inside a long note", () => {
    const long = doc(...Array.from({ length: 4000 }, (_, index) => paragraph(`Paragraph number ${index}`)));
    let expected = 0;
    long.forEach((node, offset, index) => { if (index === 3000) expected = offset + 4; });
    const target = resolveViewerBodyFocusTarget(editorFor(long, { posAtCoords: () => ({ pos: expected, inside: -1 }) }), { clientX: 1, clientY: 1 });
    expect(target.pos).toBe(expected);
    expect(findEditorPosForTextOffset(long, target.textOffset)).toBe(expected);
  });

  test("falls back to the start of the nearest block, or the end below the note", () => {
    const heights = [[100, 120], [140, 200], [210, 212], [230, 260]];
    const starts = [];
    note.forEach((_node, offset) => starts.push(offset));
    const view = {
      posAtCoords: () => null,
      nodeDOM: (pos) => {
        const [top, bottom] = heights[starts.indexOf(pos)];
        return { getBoundingClientRect: () => ({ top, bottom }) };
      },
    };
    const at = (clientY) => resolveViewerBodyFocusTarget(editorFor(note, view), { clientX: 2, clientY }).pos;
    expect(at(20)).toBe(1);
    expect(at(170)).toBe(starts[1] + 1);
    expect(at(205)).toBeGreaterThan(starts[1]);
    expect(at(900)).toBe(note.content.size - 1);
  });

  test("a failing view still gives a usable position", () => {
    const view = { posAtCoords: () => { throw new Error("no layout"); } };
    expect(resolveViewerBodyFocusTarget(editorFor(note, view), { clientX: 0, clientY: 0 }).pos).toBe(note.content.size - 1);
  });

  test("ignores malformed targets from the native bridge", () => {
    expect(parseMobileBodyFocusTarget("{")).toBeNull();
    expect(parseMobileBodyFocusTarget(undefined)).toBeNull();
    expect(parseMobileBodyFocusTarget("null")).toBeNull();
    expect(parseMobileBodyFocusTarget({ pos: "3", textOffset: 1 })).toBeNull();
    expect(parseMobileBodyFocusTarget('{"pos":3,"textOffset":2,"scrollTop":null}')).toEqual({ pos: 3, textOffset: 2 });
  });
});

describe("viewer gestures", () => {
  const originalNow = Date.now;
  afterEach(() => { Date.now = originalNow; });

  const setup = ({ tap = true, doubleTap = true } = {}) => {
    const listeners = new Map();
    let selected = "";
    let now = 1000;
    Date.now = () => now;
    const opened = [];
    const container = {
      scrollTop: 40,
      ownerDocument: { getSelection: () => ({ isCollapsed: !selected, toString: () => selected }) },
      getBoundingClientRect: () => ({ top: 10 }),
      addEventListener: (name, listener) => listeners.set(name, listener),
      removeEventListener: (name) => listeners.delete(name),
    };
    const detach = attachViewerBodyEditGestures({
      editor: editorFor(doc(paragraph("Body text")), { posAtCoords: () => ({ pos: 3, inside: 0 }) }),
      container,
      canTap: () => tap,
      canDoubleTap: () => doubleTap,
      onTap: (target) => opened.push(["tap", target]),
      onDoubleTap: (target) => opened.push(["double", target]),
    });
    const fire = (name, event = {}) => {
      const full = { clientX: 50, clientY: 60, defaultPrevented: false, target: { closest: () => null }, preventDefault() {}, stopPropagation() {}, ...event };
      listeners.get(name)?.(full);
    };
    const touch = (clientX = 50, clientY = 60) => ({ touches: [{ clientX, clientY }] });
    return { detach, fire, listeners, opened, touch, select: (value) => { selected = value; }, wait: (ms) => { now += ms; } };
  };

  test("a tap opens the editor at the tapped position", () => {
    const { fire, opened, touch } = setup();
    fire("touchstart", touch());
    fire("click");
    expect(opened).toEqual([["tap", { pos: 3, textOffset: 2, viewportOffsetY: 50, scrollTop: 40 }]]);
  });

  test("scrolling, pinching, long presses and existing handlers do not open the editor", () => {
    const { fire, opened, touch, wait } = setup();
    fire("touchstart", touch());
    fire("touchmove", touch(50, 90));
    fire("click");
    fire("touchstart", { touches: [touch().touches[0], touch().touches[0]] });
    fire("click");
    fire("touchstart", touch());
    wait(600);
    fire("click");
    fire("click", { defaultPrevented: true });
    expect(opened).toEqual([]);
  });

  test("selected text is kept, and a tap that only clears it does not open the editor", () => {
    const { fire, opened, select, touch } = setup();
    select("Body");
    fire("click");
    fire("touchstart", touch());
    select("");
    fire("mousedown");
    fire("click");
    expect(opened).toEqual([]);
    fire("touchstart", touch());
    fire("click");
    expect(opened).toHaveLength(1);
  });

  test("the setting decides between one tap and two", () => {
    const off = setup({ tap: false });
    off.fire("click");
    off.fire("dblclick");
    expect(off.opened.map(([kind]) => kind)).toEqual(["double"]);
    const on = setup();
    on.fire("dblclick");
    expect(on.opened).toEqual([]);
    const locked = setup({ tap: false, doubleTap: false });
    locked.fire("click");
    locked.fire("dblclick");
    expect(locked.opened).toEqual([]);
  });

  test("controls keep their own tap behaviour", () => {
    const { fire, opened } = setup();
    for (const selector of ["a", "button", "img", "input", "label", "audio", ".rtnote-native-voice-memo", ".rtnote-file-attachment", ".rtnote-mermaid", ".rtnote-image-node"]) {
      const target = { closest: (query) => (query.split(", ").includes(selector) ? {} : null) };
      expect(isInteractiveViewerBodyTarget(target)).toBe(true);
      fire("click", { target });
    }
    expect(opened).toEqual([]);
    expect(isInteractiveViewerBodyTarget(null)).toBe(false);
  });

  test("removes its listeners", () => {
    const { detach, listeners } = setup();
    detach();
    expect(listeners.size).toBe(0);
  });

  test("tap limits", () => {
    const tap = { startX: 10, startY: 20, endX: 14, endY: 25, durationMs: 120 };
    expect(isViewerTapWithinThreshold(tap)).toBe(true);
    expect(isViewerTapWithinThreshold({ ...tap, endX: 30 })).toBe(false);
    expect(isViewerTapWithinThreshold({ ...tap, durationMs: 520 })).toBe(false);
  });
});

describe("leaving the editor without typing", () => {
  const open = (content) => {
    const editor = new Editor({ element: null, extensions: createExtensions(), content });
    // Without a mounted view, run transactions through the editor state directly.
    let state = EditorState.create({ doc: editor.state.doc, plugins: editor.extensionManager.plugins, schema: editor.schema });
    const session = {
      get state() { return state; },
      view: { dispatch: (transaction) => { state = state.apply(transaction); } },
      getJSON: () => state.doc.toJSON(),
    };
    const baseline = createMobileEditorBaseline((active) => JSON.stringify(active.getJSON()));
    baseline.capture(session);
    return { baseline, session };
  };
  const table = { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [{ type: "paragraph" }] }] }] };

  test("default attributes and an appended trailing paragraph are not edits", () => {
    for (const last of [paragraph("End"), { type: "codeBlock", content: text("code") }, table]) {
      const { baseline, session } = open({ type: "doc", content: [{ type: "heading", attrs: { level: 1 }, content: text("Title") }, last] });
      session.view.dispatch(session.state.tr.setMeta("focus", true));
      expect(baseline.isUntouched(session)).toBe(true);
    }
  });

  test("typing is an edit, typing and undoing it before a report is not", () => {
    const { baseline, session } = open({ type: "doc", content: [paragraph("Text")] });
    session.view.dispatch(session.state.tr.insertText("x", 1));
    expect(baseline.isUntouched(session)).toBe(false);
    session.view.dispatch(session.state.tr.delete(1, 2));
    expect(baseline.isUntouched(session)).toBe(true);
  });

  test("after a report every flush reports again", () => {
    const { baseline, session } = open({ type: "doc", content: [paragraph("Text")] });
    baseline.release();
    expect(baseline.isUntouched(session)).toBe(false);
  });
});
