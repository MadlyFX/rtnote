export type EditorCloseGate = {
  closeInFlight: boolean;
  saving: boolean;
  uploading: boolean;
};

export type EditorCloseAction = "block" | "defer" | "run";

/** Decide whether a back/done tap can close now, wait for an in-flight save, or must stay. */
export const resolveEditorCloseAction = ({
  closeInFlight,
  saving,
  uploading,
}: EditorCloseGate): EditorCloseAction => {
  if (uploading) return "block";
  if (saving || closeInFlight) return "defer";
  return "run";
};

type EditorDocNode = {
  type?: string;
  text?: string;
  content?: readonly unknown[];
};

/** True for a document without text, media or any other block that says something. */
export const isMobileEditorDocEmpty = (node: EditorDocNode | null | undefined): boolean => {
  if (!node) return true;
  if (node.type === "text") return !node.text?.trim();
  if (node.type === "hardBreak") return true;
  if (node.type !== "doc" && node.type !== "paragraph") return false;
  return (node.content ?? []).every((child) => isMobileEditorDocEmpty(child as EditorDocNode | null));
};

/** Whether a new note has a title, tags or body worth saving without being asked. */
export const hasPersistableMobileNewMemoContent = ({
  title,
  defaultTitle,
  contentMarkdown,
  contentJson,
  tags,
}: {
  title: string;
  defaultTitle: string;
  contentMarkdown: string;
  contentJson?: EditorDocNode | null;
  tags: readonly string[];
}): boolean => {
  const trimmedTitle = title.trim();
  return (trimmedTitle.length > 0 && trimmedTitle !== defaultTitle)
    || tags.length > 0
    || contentMarkdown.trim().length > 0
    || !isMobileEditorDocEmpty(contentJson);
};
