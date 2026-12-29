import type { Editor } from "@tiptap/core";

/**
 * Tells an opened note apart from an edited one.
 *
 * Loading a note into TipTap fills in default attributes, and the first
 * transaction can append a trailing paragraph. Neither is an edit, so leaving
 * the editor without typing must not report that version as new content: it
 * would save a revision nobody asked for.
 */
export const createMobileEditorBaseline = (serialize: (editor: Editor) => string) => {
  let baseline: { doc: Editor["state"]["doc"]; content: string } | null = null;

  return {
    /** Call when an editing session starts or native code replaces the content. */
    capture(editor: Editor) {
      // Let plugins append what they would append on the first keystroke.
      editor.view.dispatch(editor.state.tr.setMeta("preventUpdate", true).setMeta("addToHistory", false));
      baseline = { doc: editor.state.doc, content: serialize(editor) };
    },
    /**
     * Call once content was reported. From then on every flush reports again,
     * because native code may have missed the previous message.
     */
    release() {
      baseline = null;
    },
    isUntouched(editor: Editor) {
      if (!baseline) return false;
      return baseline.doc.eq(editor.state.doc) || baseline.content === serialize(editor);
    },
  };
};

export type MobileEditorBaseline = ReturnType<typeof createMobileEditorBaseline>;
