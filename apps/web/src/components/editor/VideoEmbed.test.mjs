import { afterEach, describe, expect, test } from "bun:test";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { RTNoteLink } from "@rtnote/shared/editor-link";
import { ensureTestWindowDom } from "../../lib/restore-test-global.mjs";
import { createVideoEmbedExtension, pasteVideoUrl, videoOfParagraph } from "./VideoEmbed.ts";

const URL_TEXT = "https://youtu.be/dQw4w9WgXcQ";
const CLASS = "rtnote-video-embed";
const labels = {
  load: (host) => `Load video from ${host}`, open: (host) => `Watch on ${host}`, hint: (host) => `Nothing from ${host} yet`,
  player: "Video player", failed: "Failed", showAsLink: "Show as plain link",
};
const linked = (href, text = "Talk", cls = CLASS) => ({ type: "text", text, marks: [{ type: "link", attrs: { href, class: cls } }] });

let editor;
const createEditor = (...content) => {
  ensureTestWindowDom();
  editor = new Editor({
    extensions: [StarterKit.configure({ link: false }), RTNoteLink, createVideoEmbedExtension(() => labels)],
    content: { type: "doc", content: [{ type: "paragraph", content }] },
  });
  return editor;
};
// The editor is not mounted here, so give the paste handler a bare view.
const createView = () => {
  const view = { state: editor.state, dispatch: (transaction) => { view.state = view.state.apply(transaction); } };
  return view;
};
const clipboard = (data) => ({ getData: (type) => data[type] ?? "" });
afterEach(() => { editor?.destroy(); editor = undefined; });

describe("video embeds", () => {
  test("upgrade only a paragraph that holds a single marked, playable link", () => {
    const video = (...content) => videoOfParagraph(createEditor(...content).state.doc.firstChild);
    expect(video(linked(URL_TEXT))?.provider).toBe("youtube");
    expect(video(linked(URL_TEXT, "Talk", null))).toBeNull();
    expect(video(linked(URL_TEXT), { type: "text", text: " watch this" })).toBeNull();
    // The class alone grants nothing: the address is checked again when shown.
    expect(video(linked("https://evil.example/embed/dQw4w9WgXcQ"))).toBeNull();
  });

  test("make a video of an address pasted on its own line", () => {
    createEditor();
    const view = createView();
    expect(pasteVideoUrl(view, clipboard({ "text/plain": `${URL_TEXT}\n` }))).toBe(true);
    expect(videoOfParagraph(view.state.doc.firstChild)?.provider).toBe("youtube");
    expect(view.state.doc.childCount).toBe(2);
    expect(view.state.selection.$from.index(0)).toBe(1);
  });

  test("leave every other paste alone", () => {
    createEditor({ type: "text", text: "See " });
    expect(pasteVideoUrl(createView(), clipboard({ "text/plain": URL_TEXT }))).toBe(false);
    editor.destroy();
    createEditor();
    for (const data of [
      { "text/plain": "https://example.com/" },
      { "text/plain": `Look: ${URL_TEXT}` },
      { "text/plain": URL_TEXT, "vscode-editor-data": "{}" },
    ]) expect(pasteVideoUrl(createView(), clipboard(data))).toBe(false);
    const literal = { state: editor.state, dispatch: () => { throw new Error("must not run"); }, input: { shiftKey: true, lastKeyCode: 86 } };
    expect(pasteVideoUrl(literal, clipboard({ "text/plain": URL_TEXT }))).toBe(false);
    editor.commands.setCodeBlock();
    expect(pasteVideoUrl(createView(), clipboard({ "text/plain": URL_TEXT }))).toBe(false);
  });
});
