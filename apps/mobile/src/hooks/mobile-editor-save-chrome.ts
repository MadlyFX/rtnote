export const MOBILE_EDITOR_AUTOSAVE_DELAY_MS = 1200;

export type MobileEditorSaveChromeInput = {
  dirty: boolean;
  draftRestored: boolean;
  error: boolean;
  ready: boolean;
  saving: boolean;
  uploading: boolean;
};

export type MobileEditorSaveChrome = {
  /** Green pill. Routine autosave stays on the quiet gray chip. */
  emphasized: boolean;
  label: "Save failed" | "Uploading" | "Local draft" | "Not saved" | "Saved" | "Loading";
};

/**
 * Status chip for an existing note.
 * A background save keeps the unsaved label, so the header does not cycle
 * through “Saving” and “Saved” on every pause. The Done button stays a label.
 */
export const getMobileEditorSaveChrome = ({
  dirty,
  draftRestored,
  error,
  ready,
  saving,
  uploading,
}: MobileEditorSaveChromeInput): MobileEditorSaveChrome => {
  if (error) return { emphasized: false, label: "Save failed" };
  if (uploading) return { emphasized: true, label: "Uploading" };
  if (dirty || saving) return { emphasized: false, label: draftRestored ? "Local draft" : "Not saved" };
  if (ready) return { emphasized: false, label: "Saved" };
  return { emphasized: false, label: "Loading" };
};

export type MobileCreateEditorStatusLabel =
  | "Creating"
  | "Uploading"
  | "Saving"
  | "Save failed"
  | "Preparing"
  | "Not saved"
  | "Saved";

/** Status chip for a new note. It only says "Saved" once the note exists and holds every edit. */
export const getMobileCreateEditorStatusLabel = ({
  dirty,
  editorReady,
  imageOperation,
  noteExists,
  saveFailed,
  saving,
  sharedImagesPending,
}: {
  dirty: boolean;
  editorReady: boolean;
  imageOperation: "idle" | "creating" | "uploading";
  noteExists: boolean;
  saveFailed: boolean;
  saving: boolean;
  /** Shared images are still importing, or some of them failed. */
  sharedImagesPending: boolean;
}): MobileCreateEditorStatusLabel => {
  if (imageOperation === "creating") return "Creating";
  if (imageOperation === "uploading") return "Uploading";
  if (saving) return "Saving";
  if (saveFailed) return "Save failed";
  if (!editorReady) return "Preparing";
  if (!noteExists || dirty || sharedImagesPending) return "Not saved";
  return "Saved";
};

export const shouldScheduleMobileEditorAutosave = ({
  active,
  closing,
  dirty,
  ready,
  saving,
  uploading,
}: {
  active: boolean;
  closing: boolean;
  dirty: boolean;
  ready: boolean;
  saving: boolean;
  uploading: boolean;
}) => active && dirty && ready && !saving && !uploading && !closing;
