import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { UseMutationResult } from "@tanstack/react-query";
import { File as ExpoFile } from "expo-file-system";
import { AppState, BackHandler, Platform, type AppStateStatus } from "react-native";
import {
  DEFAULT_MEMO_TITLE,
  isDefaultMemoTitle,
  docToMarkdown,
  resolveMemoContentDoc,
  type MemoDetail,
  type Notebook,
  type TiptapDoc,
} from "@rtnote/shared";
import { Alert } from "../components/LocalizedText";
import type { LocalTiptapEditorRef } from "../components/LocalTiptapEditor";
import {
  applyMobileEditorUpload,
  cancelMobileEditorUpload,
  ensureUploadedResourcesInDoc,
  flushMobileEditor,
  type UploadedEditorEntry,
} from "../lib/mobile-editor-controller";
import { clearMobileMemoDraft, restoreDraftDoc, writeMobileMemoDraft, type MobileMemoDraft } from "../lib/mobile-drafts";
import { prepareUploadAsset } from "../lib/mobile-image-upload";
import { localizeMissingNotebookName, useMobileLocale, getMobileCatalog, formatMobileCopy, type MobileLocale } from "../lib/mobile-locale";
import { useSession } from "../lib/session";
import { recordEditorStartup } from "../lib/startup-performance";
import { safeDomCall } from "../lib/safe-dom-call";
import { showRTNoteKeyboard } from "../../modules/rtnote-keyboard";
import { parseTags } from "../screens/workspace-utils";
import type { MobileMemoUpdatePayload } from "../screens/workspace-memo-cache";
import { resolveEditorCloseAction } from "./mobile-editor-close";
import {
  getMobileEditorSaveChrome,
  MOBILE_EDITOR_AUTOSAVE_DELAY_MS,
  shouldScheduleMobileEditorAutosave,
} from "./mobile-editor-save-chrome";
import { useMobileEditorResourceActions } from "./useMobileEditorResourceActions";
import { useMobileEditorUploadAsset } from "./useMobileEditorUploadAsset";
import { useMobileVoiceMemo } from "./useMobileVoiceMemo";
import {
  createOnceProtectedResourceFailureNotifier,
  type ProtectedResourceLoadFailure,
} from "../lib/mobile-protected-resources";
import type { MobileResourceTarget } from "../lib/mobile-attachments";
import { uploadMobileResource } from "../lib/mobile-resource-upload";

export type MobileMemoUpdateMutation = UseMutationResult<
  MemoDetail,
  Error,
  { localOnly?: boolean; memo: MemoDetail; payload: MobileMemoUpdatePayload }
>;

export const resolveEditableMemoTitle = (title?: string | null) => {
  const trimmedTitle = title?.trim() ?? "";
  return isDefaultMemoTitle(trimmedTitle) ? "" : trimmedTitle;
};

const createMobileImageUploadId = () =>
  `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const createLocalImagePreviewDataUrl = async (asset: { mimeType?: string | null; uri: string }) => {
  const file = new ExpoFile(asset.uri);
  const mimeType = asset.mimeType || file.type || "application/octet-stream";
  return `data:${mimeType};base64,${await file.base64()}`;
};

const alertProtectedImageLoadFailure = (
  locale: MobileLocale,
  failure: ProtectedResourceLoadFailure
) => {
  const statusLabel = failure.status != null
    ? String(failure.status)
    : getMobileCatalog(locale).mobile.common.networkError;
  Alert.alert(
    getMobileCatalog(locale).mobile.common.imageLoadFailed,
    formatMobileCopy(getMobileCatalog(locale).mobile.common.noteImageLoadFailed, { status: statusLabel })
  );
};

const restoreDraft = (memo: MemoDetail | null, initialDraft: MobileMemoDraft | null) =>
  initialDraft?.expectedRevision === memo?.revision ? initialDraft : null;

export const useMobileRichEditor = ({
  active,
  alreadyReady = false,
  baseUrl,
  editorRef,
  handleHardwareBack = true,
  imageCompressionEnabled,
  initialDraft,
  initialFocus = "body",
  memo,
  notebooks,
  onClose,
  updateMutation,
}: {
  active: boolean;
  alreadyReady?: boolean;
  baseUrl: string;
  editorRef: RefObject<LocalTiptapEditorRef | null>;
  handleHardwareBack?: boolean;
  imageCompressionEnabled: boolean;
  initialDraft: MobileMemoDraft | null;
  initialFocus?: "body" | "title";
  memo: MemoDetail | null;
  notebooks: Notebook[];
  onClose: () => void;
  updateMutation: MobileMemoUpdateMutation;
}) => {
  const { client, session } = useSession();
  const { resolvedLocale } = useMobileLocale();
  const restoredDraft = restoreDraft(memo, initialDraft);
  const initialContentJson = restoredDraft
    ? restoreDraftDoc(restoredDraft, memo)
    : resolveMemoContentDoc(memo?.contentJson, memo?.contentMarkdown, memo ?? undefined);
  const resourceDataUrlCacheRef = useRef(new Map<string, Promise<string | null>>());
  const imageLoadFailureNotifier = useMemo(
    () =>
      createOnceProtectedResourceFailureNotifier((failure) => {
        alertProtectedImageLoadFailure(resolvedLocale, failure);
      }),
    [memo?.id, resolvedLocale]
  );
  const initialFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionKeyRef = useRef<string | null>(null);
  const contentJsonRef = useRef<TiptapDoc>(initialContentJson);
  const contentMarkdownRef = useRef(restoredDraft?.contentMarkdown ?? memo?.contentMarkdown ?? "");
  const contentSnapshotRef = useRef(JSON.stringify(contentJsonRef.current));
  const dirtyRef = useRef(Boolean(restoredDraft));
  // Counts edits, including the title, notebook and tags, so a save that
  // finishes late cannot mark newer edits as saved.
  const editGenerationRef = useRef(0);
  const savedGenerationRef = useRef(0);
  const flushResolverRef = useRef<(() => void) | null>(null);
  const savingRef = useRef(false);
  const uploadingRef = useRef(false);
  const closingRef = useRef(false);
  const closeInFlightRef = useRef(false);
  const requestCloseRef = useRef<() => Promise<void>>(async () => undefined);
  const memoBaseRef = useRef(memo);
  const [title, setTitle] = useState(resolveEditableMemoTitle(restoredDraft?.title ?? memo?.title));
  const [tagsText, setTagsText] = useState(restoredDraft?.tagsText ?? memo?.tags.join(", ") ?? "");
  const [notebookId, setNotebookId] = useState(restoredDraft?.notebookId ?? memo?.notebookId ?? "");
  const [notebookPickerOpen, setNotebookPickerOpen] = useState(false);
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [draftRestored, setDraftRestored] = useState(Boolean(restoredDraft));
  const [ready, setReady] = useState(alreadyReady);
  const [dirty, setDirty] = useState(Boolean(restoredDraft));
  const [autosaveGeneration, setAutosaveGeneration] = useState(0);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resourceTarget, setResourceTarget] = useState<MobileResourceTarget | null>(null);
  const { pickUploadAssets, uploadSourcePicker } = useMobileEditorUploadAsset();
  const notebookLabel = notebooks.find((notebook) => notebook.id === notebookId)?.name ?? localizeMissingNotebookName(resolvedLocale);
  const saveChrome = getMobileEditorSaveChrome({
    dirty,
    draftRestored,
    error: Boolean(error),
    ready,
    saving,
    uploading,
  });
  const scheduleAutosave = () => {
    setAutosaveGeneration((current) => current + 1);
  };
  const markDirty = () => {
    editGenerationRef.current += 1;
    dirtyRef.current = true;
    setDirty(true);
    scheduleAutosave();
  };
  const titleRef = useRef(title);
  const tagsTextRef = useRef(tagsText);
  const notebookIdRef = useRef(notebookId);
  titleRef.current = title;
  tagsTextRef.current = tagsText;
  notebookIdRef.current = notebookId;
  memoBaseRef.current = memoBaseRef.current ?? memo;

  useEffect(() => () => {
    if (initialFocusTimerRef.current !== null) {
      clearTimeout(initialFocusTimerRef.current);
      initialFocusTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!active || !memo) {
      sessionKeyRef.current = null;
      return;
    }
    const sessionKey = `${memo.id}:${initialFocus}`;
    if (sessionKeyRef.current === sessionKey) {
      if (alreadyReady) {
        setReady(true);
      }
      return;
    }
    sessionKeyRef.current = sessionKey;
    memoBaseRef.current = memo;
    const nextDraft = restoreDraft(memo, initialDraft);
    const nextContentJson = nextDraft
      ? restoreDraftDoc(nextDraft, memo)
      : resolveMemoContentDoc(memo.contentJson, memo.contentMarkdown, memo);
    contentJsonRef.current = nextContentJson;
    contentMarkdownRef.current = nextDraft?.contentMarkdown ?? memo.contentMarkdown ?? "";
    contentSnapshotRef.current = JSON.stringify(nextContentJson);
    dirtyRef.current = Boolean(nextDraft);
    setTitle(resolveEditableMemoTitle(nextDraft?.title ?? memo.title));
    setTagsText(nextDraft?.tagsText ?? memo.tags.join(", ") ?? "");
    setNotebookId(nextDraft?.notebookId ?? memo.notebookId ?? "");
    setNotebookPickerOpen(false);
    setTagPickerOpen(false);
    setDraftRestored(Boolean(nextDraft));
    setDirty(Boolean(nextDraft));
    setSaving(false);
    setUploading(false);
    closingRef.current = false;
    closeInFlightRef.current = false;
    setError(null);
    setResourceTarget(null);
    if (alreadyReady) {
      setReady(true);
      recordEditorStartup(0);
      if (nextDraft) {
        safeDomCall(() => editorRef.current?.setContent(JSON.stringify(nextContentJson)));
      }
      if (Platform.OS === "android" && initialFocus === "body") {
        if (initialFocusTimerRef.current !== null) {
          clearTimeout(initialFocusTimerRef.current);
        }
        initialFocusTimerRef.current = setTimeout(() => {
          initialFocusTimerRef.current = null;
          showRTNoteKeyboard();
        }, 180);
      }
    } else {
      setReady(false);
    }
  }, [active, alreadyReady, editorRef, initialDraft, initialFocus, memo]);

  const writeDraft = (currentMemo: MemoDetail) => writeMobileMemoDraft({
    memoId: currentMemo.id,
    expectedRevision: currentMemo.revision,
    title: titleRef.current.trim(),
    contentJson: contentJsonRef.current,
    contentMarkdown: contentMarkdownRef.current,
    notebookId: notebookIdRef.current,
    tagsText: tagsTextRef.current,
    updatedAt: new Date().toISOString(),
  });

  const persistDraft = async (contentJson: TiptapDoc) => {
    const currentMemo = memoBaseRef.current;
    if (!active || !currentMemo) {
      return;
    }
    const contentSnapshot = JSON.stringify(contentJson);
    if (contentSnapshot === contentSnapshotRef.current) {
      flushResolverRef.current?.();
      flushResolverRef.current = null;
      return;
    }
    contentSnapshotRef.current = contentSnapshot;
    contentJsonRef.current = contentJson;
    contentMarkdownRef.current = docToMarkdown(contentJson);
    markDirty();
    setError(null);
    flushResolverRef.current?.();
    flushResolverRef.current = null;
    await writeDraft(currentMemo);
  };

  /** The editor had nothing to report: finish the pending flush, keep the note as it is. */
  const confirmUnchanged = async () => {
    flushResolverRef.current?.();
    flushResolverRef.current = null;
  };

  /**
   * `localOnly` stores the edit on the device at once, even while an online
   * save is running; it is used when the app leaves the foreground.
   */
  const save = async ({ localOnly = false }: { localOnly?: boolean } = {}) => {
    const currentMemo = memoBaseRef.current;
    if (!currentMemo || (savingRef.current && !localOnly) || !notebookIdRef.current) {
      return null;
    }
    if (!dirtyRef.current) {
      return currentMemo;
    }
    const generationAtStart = editGenerationRef.current;
    const sessionKeyAtStart = sessionKeyRef.current;
    if (!localOnly) {
      savingRef.current = true;
      setSaving(true);
      setError(null);
    }

    try {
      const savedMemo = await updateMutation.mutateAsync({
        localOnly,
        memo: currentMemo,
        payload: {
          title: titleRef.current.trim() || DEFAULT_MEMO_TITLE,
          contentJson: contentJsonRef.current,
          contentMarkdown: contentMarkdownRef.current,
          notebookId: notebookIdRef.current,
          tags: parseTags(tagsTextRef.current),
        },
      });
      if (sessionKeyRef.current !== sessionKeyAtStart) {
        // The editor has moved on to another note; its state is not ours.
        await clearMobileMemoDraft(currentMemo.id);
        return savedMemo;
      }
      memoBaseRef.current = savedMemo;
      savedGenerationRef.current = Math.max(savedGenerationRef.current, generationAtStart);
      if (editGenerationRef.current === savedGenerationRef.current) {
        dirtyRef.current = false;
        setDirty(false);
        await clearMobileMemoDraft(currentMemo.id);
      } else {
        // Edits landed while this save was in flight. Bump the generation so
        // the next autosave waits out another quiet period instead of firing
        // on the stale timer that already elapsed.
        dirtyRef.current = true;
        setDirty(true);
        scheduleAutosave();
      }
      setDraftRestored(false);
      return savedMemo;
    } catch (saveError) {
      if (sessionKeyRef.current !== sessionKeyAtStart) return null;
      if (!localOnly) closingRef.current = false;
      // Nothing was stored, so the draft is what brings this edit back.
      void writeDraft(currentMemo).catch(() => undefined);
      setError(saveError instanceof Error ? saveError.message : "Save failed");
      return null;
    } finally {
      if (!localOnly) {
        savingRef.current = false;
        setSaving(false);
        // A back/done tap during autosave is remembered and finished here.
        if (closingRef.current && !closeInFlightRef.current) {
          void requestCloseRef.current();
        }
      }
    }
  };

  const flushEditor = () => flushMobileEditor(editorRef, flushResolverRef);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const requestClose = async () => {
    const action = resolveEditorCloseAction({
      closeInFlight: closeInFlightRef.current,
      saving: savingRef.current,
      uploading: uploadingRef.current,
    });
    if (action === "block") {
      return;
    }
    closingRef.current = true;
    if (action === "defer") {
      return;
    }
    closeInFlightRef.current = true;
    if (initialFocusTimerRef.current !== null) {
      clearTimeout(initialFocusTimerRef.current);
      initialFocusTimerRef.current = null;
    }
    try {
      await flushEditor();
      if (!closingRef.current) {
        return;
      }
      const savedMemo = await save();
      if (savedMemo && closingRef.current) {
        onCloseRef.current();
        return;
      }
      // Keep the close queued when another save is still in flight.
      if (!savedMemo && !savingRef.current) {
        closingRef.current = false;
      }
    } finally {
      closeInFlightRef.current = false;
    }
  };
  requestCloseRef.current = requestClose;

  useEffect(() => {
    if (!active || !handleHardwareBack) {
      return;
    }
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      void requestCloseRef.current();
      return true;
    });
    return () => subscription.remove();
  }, [active, handleHardwareBack]);

  const pickAndUploadImage = async () => {
    const currentMemo = memoBaseRef.current;
    if (!client || !currentMemo || uploadingRef.current) {
      return;
    }
    if (currentMemo.id.startsWith("local:")) {
      Alert.alert("New note is syncing", "Local images can be uploaded after the first sync. Image links can already be pasted into the note.");
      return;
    }
    const assets = await pickUploadAssets();
    if (!assets.length) {
      return;
    }

    let uploadId: string | null = null;
    const sources: string[] = [];
    const uploaded: UploadedEditorEntry[] = [];
    uploadingRef.current = true;
    setUploading(true);
    setError(null);
    try {
      for (const asset of assets) {
        const isImage = asset.mimeType?.startsWith("image/") ?? false;
        uploadId = isImage ? createMobileImageUploadId() : null;
        if (isImage && uploadId) {
          const previewDataUrl = await createLocalImagePreviewDataUrl(asset).catch(() => "");
          safeDomCall(() => editorRef.current?.beginImageUpload(uploadId, previewDataUrl));
        }
        const uploadAsset = await prepareUploadAsset(asset, imageCompressionEnabled);
        const { resource } = await uploadMobileResource(client, currentMemo.id, uploadAsset);
        const fallbackFilename = uploadAsset.name || (resource.kind === "image" ? "Image" : "Attachment");
        applyMobileEditorUpload(editorRef, resource, uploadId, fallbackFilename);
        uploaded.push({ fallbackFilename, resource });
        if (resource.kind === "image") sources.push(resource.url);
        uploadId = null;
      }
    } catch (uploadError) {
      cancelMobileEditorUpload(editorRef, uploadId);
      setError(uploadError instanceof Error ? uploadError.message : "Could not upload the attachment");
    } finally {
      if (sources.length > 0) {
        safeDomCall(() => editorRef.current?.finishImageBatch(sources));
      }
      if (uploaded.length > 0) {
        await flushEditor();
        const ensuredDoc = ensureUploadedResourcesInDoc(
          contentJsonRef.current,
          uploaded,
          getMobileCatalog(resolvedLocale).mobile.common.attachmentPrefix,
        );
        if (ensuredDoc !== contentJsonRef.current) {
          contentJsonRef.current = ensuredDoc;
          contentMarkdownRef.current = docToMarkdown(ensuredDoc);
          contentSnapshotRef.current = JSON.stringify(ensuredDoc);
          safeDomCall(() => editorRef.current?.setContent(contentSnapshotRef.current));
        }
        markDirty();
      }
      uploadingRef.current = false;
      setUploading(false);
      // Save now, not after the typing pause: the file is already on the server.
      if (uploaded.length > 0) {
        await save();
      }
    }
  };

  const canMutateEditorResource = useCallback(
    () => Boolean(memoBaseRef.current && !memoBaseRef.current.id.startsWith("local:")),
    []
  );
  const {
    deleteResource,
    downloadResource,
    loadEditorResource,
    renameResource,
    saveResourceAs,
    selectResource,
  } = useMobileEditorResourceActions({
    baseUrl,
    canMutate: canMutateEditorResource,
    client,
    editorRef,
    onLoadFailure: imageLoadFailureNotifier,
    onSelect: setResourceTarget,
    resolvedLocale,
    resourceCacheRef: resourceDataUrlCacheRef,
    sessionBaseUrl: session?.baseUrl,
    token: session?.token,
  });

  const voiceMemoBusyRef = useRef(0);
  const {
    loadVoiceMemoAudio,
    openRecorder: recordVoiceMemo,
    voiceMemoRecorder,
  } = useMobileVoiceMemo({
    baseUrl: session?.baseUrl ?? baseUrl,
    client,
    editorRef,
    getDoc: () => contentJsonRef.current,
    onBusyChange: (busy) => {
      // Closing waits for an upload that is about to change the note.
      voiceMemoBusyRef.current += busy ? 1 : -1;
      const anyBusy = voiceMemoBusyRef.current > 0;
      uploadingRef.current = anyBusy;
      setUploading(anyBusy);
    },
    ready: active && ready,
    resolveUploadMemoId: async () => {
      const currentMemo = memoBaseRef.current;
      return currentMemo && !currentMemo.id.startsWith("local:") ? currentMemo.id : null;
    },
    token: session?.token,
  });

  useEffect(() => {
    const currentMemo = memoBaseRef.current;
    if (!active || !currentMemo || !dirty) {
      return;
    }
    const timeout = setTimeout(() => {
      void writeDraft(currentMemo).catch(() => undefined);
    }, 350);
    return () => clearTimeout(timeout);
  }, [active, dirty, memo, notebookId, tagsText, title]);

  useEffect(() => {
    if (!memoBaseRef.current || !shouldScheduleMobileEditorAutosave({
      active,
      closing: closingRef.current,
      dirty,
      ready,
      saving: savingRef.current,
      uploading: uploadingRef.current,
    })) {
      return;
    }
    const timeout = setTimeout(() => {
      void flushEditor().then(() => save());
    }, MOBILE_EDITOR_AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timeout);
  }, [active, autosaveGeneration, dirty, memo, notebookId, ready, tagsText, title]);

  const saveForBackgroundRef = useRef<() => void>(() => undefined);
  saveForBackgroundRef.current = () => {
    // Uploads and a running save do not matter here: placeholders are never
    // part of the reported document, and overlapping saves keep their order.
    void save({ localOnly: true });
    // Then pick up keystrokes the WebView has not reported yet.
    void flushMobileEditor(editorRef, flushResolverRef, 300).then(() => save({ localOnly: true }));
  };

  useEffect(() => {
    if (!active) {
      return;
    }
    const subscription = AppState.addEventListener("change", (nextState: AppStateStatus) => {
      if (nextState !== "active") {
        saveForBackgroundRef.current();
      }
    });
    return () => subscription.remove();
  }, [active]);

  return {
    confirmUnchanged,
    contentMarkdown: contentMarkdownRef.current,
    deleteResource,
    dirty,
    downloadResource,
    draftRestored,
    error,
    loadEditorResource,
    loadVoiceMemoAudio,
    markDirty,
    notebookId,
    notebookLabel,
    notebookPickerOpen,
    persistDraft,
    pickAndUploadImage,
    ready,
    recordVoiceMemo,
    renameResource,
    requestClose,
    resourceTarget,
    saveEmphasized: saveChrome.emphasized,
    saveLabel: saveChrome.label,
    saveResourceAs,
    saving,
    selectResource,
    setNotebookId,
    setNotebookPickerOpen,
    setResourceTarget,
    setTagPickerOpen,
    setTagsText,
    setTitle,
    tagPickerOpen,
    tagsText,
    title,
    uploadSourcePicker,
    uploading,
    voiceMemoRecorder,
  };
};

export type UseMobileRichEditorResult = ReturnType<typeof useMobileRichEditor>;
