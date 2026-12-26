import { describe, expect, test } from "bun:test";
import { hasPersistableMobileNewMemoContent, resolveEditorCloseAction } from "./mobile-editor-close";

describe("resolveEditorCloseAction", () => {
  test("runs close immediately when idle", () => {
    expect(resolveEditorCloseAction({ closeInFlight: false, saving: false, uploading: false })).toBe("run");
  });

  test("remembers a back tap while a save is already in flight", () => {
    expect(resolveEditorCloseAction({ closeInFlight: false, saving: true, uploading: false })).toBe("defer");
  });

  test("ignores duplicate taps while close is already running", () => {
    expect(resolveEditorCloseAction({ closeInFlight: true, saving: false, uploading: false })).toBe("defer");
    expect(resolveEditorCloseAction({ closeInFlight: true, saving: true, uploading: false })).toBe("defer");
  });

  test("does not leave while an upload is in progress", () => {
    expect(resolveEditorCloseAction({ closeInFlight: false, saving: false, uploading: true })).toBe("block");
  });
});

describe("hasPersistableMobileNewMemoContent", () => {
  const blank = {
    title: "",
    defaultTitle: "Untitled note",
    contentMarkdown: "",
    contentJson: { type: "doc", content: [{ type: "paragraph" }] },
    tags: [],
  };

  test("ignores a blank note", () => {
    expect(hasPersistableMobileNewMemoContent(blank)).toBe(false);
    expect(hasPersistableMobileNewMemoContent({ ...blank, title: " Untitled note ", contentMarkdown: "  " })).toBe(false);
    expect(hasPersistableMobileNewMemoContent({
      ...blank,
      contentJson: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: " " }, { type: "hardBreak" }] }] },
    })).toBe(false);
  });

  test("keeps a title, a tag, text or a block without text", () => {
    expect(hasPersistableMobileNewMemoContent({ ...blank, title: "Quick thought" })).toBe(true);
    expect(hasPersistableMobileNewMemoContent({ ...blank, tags: ["inbox"] })).toBe(true);
    expect(hasPersistableMobileNewMemoContent({ ...blank, contentMarkdown: "Buy milk" })).toBe(true);
    for (const type of ["image", "horizontalRule", "rtnoteVoiceMemo"]) {
      expect(hasPersistableMobileNewMemoContent({ ...blank, contentJson: { type: "doc", content: [{ type }] } })).toBe(true);
    }
  });
});
