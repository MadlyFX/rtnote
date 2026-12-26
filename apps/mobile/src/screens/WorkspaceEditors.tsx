import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient, type UseMutationResult } from "@tanstack/react-query";
import { File as ExpoFile } from "expo-file-system";
import { ActivityIndicator, ChevronDown, ChevronLeft, RotateCcw } from "../components/icons";
import { AppState, BackHandler, KeyboardAvoidingView, Platform, View, type AppStateStatus } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Alert, Pressable, Text, TextInput } from "../components/LocalizedText";
import {
  DEFAULT_MEMO_TITLE,
  isDefaultMemoTitle,
  docToMarkdown,
  markdownToDoc,
  resolveMemoContentDoc,
  type MemoDetail,
  type Notebook,
  type TiptapDoc,
} from "@rtnote/shared";
import {
  clearMobileMemoDraft,
  clearMobileNewMemoDraft,
  restoreDraftDoc,
  writeMobileMemoDraft,
  type MobileMemoDraft,
} from "../lib/mobile-drafts";
import { localizeMissingNotebookName, useMobileLocale, getMobileCatalog, formatMobileCopy, type MobileLocale } from "../lib/mobile-locale";
import { useSession } from "../lib/session";
import { createMobileDataScope, createMobileMemoMirror } from "../lib/local-mirror";
import { createLocalMobileMemo, createMobileNewMemoSession, saveMobileMemo } from "../lib/mobile-memo-save";
import { recordEditorStartup } from "../lib/startup-performance";
import { prepareUploadAsset, type MobileImageUploadAsset } from "../lib/mobile-image-upload";
import { uploadMobileResource } from "../lib/mobile-resource-upload";
import LocalTiptapEditor, { type LocalTiptapEditorRef } from "../components/LocalTiptapEditor";
import { SAFE_DOM_WEBVIEW_PROPS } from "../lib/mobile-dom";
import { safeDomCall } from "../lib/safe-dom-call";
import {
  applyMobileEditorUpload,
  cancelMobileEditorUpload,
  ensureUploadedResourcesInDoc,
  flushMobileEditor,
  type UploadedEditorEntry,
} from "../lib/mobile-editor-controller";
import {
  getMobileCreateEditorStatusLabel,
  getMobileEditorSaveChrome,
  MOBILE_EDITOR_AUTOSAVE_DELAY_MS,
  shouldScheduleMobileEditorAutosave,
} from "../hooks/mobile-editor-save-chrome";
import { hasPersistableMobileNewMemoContent } from "../hooks/mobile-editor-close";
import { showRTNoteKeyboard } from "../../modules/rtnote-keyboard";
import { MobileResourceActions } from "../components/MobileResourceActions";
import { MobileTemplatePickerModal } from "../components/MobileTemplatePicker";
import { useMobileTheme } from "../lib/mobile-theme";
import { createMemoSeedHasContent, type MobileCreateMemoSeed } from "../lib/mobile-templates";
import { createMobileDraftWriteBarrier } from "../lib/mobile-draft-write-barrier";
import {
  type MobileSharedImage,
  type MobileWebClipDraft,
} from "../lib/mobile-web-clip";
import { useMobileEditorResourceActions } from "../hooks/useMobileEditorResourceActions";
import { useMobileEditorUploadAsset } from "../hooks/useMobileEditorUploadAsset";
import { useMobileVoiceMemo } from "../hooks/useMobileVoiceMemo";
import { parseTags } from "./workspace-utils";
import type { MobileMemoUpdatePayload } from "./workspace-memo-cache";
import { styles } from "./workspace-styles";
import { NotebookPickerModal, TagPickerModal } from "./WorkspacePickers";
import {
  type MobileResourceTarget,
} from "../lib/mobile-attachments";
import {
  createOnceProtectedResourceFailureNotifier,
  type ProtectedResourceLoadFailure,
} from "../lib/mobile-protected-resources";

type MobileMemoUpdateMutation = UseMutationResult<MemoDetail, Error, { memo: MemoDetail; payload: MobileMemoUpdatePayload }>;

const MOBILE_EDITOR_STARTUP_TIMEOUT_MS = 10_000;

const useMobileEditorStartupGuard = ({ active, ready }: { active: boolean; ready: boolean }) => {
  const [attempt, setAttempt] = useState(0);
  const [timedOut, setTimedOut] = useState(false);

  useEffect(() => {
    if (!active || ready) {
      setTimedOut(false);
      return;
    }
    const timeout = setTimeout(() => setTimedOut(true), MOBILE_EDITOR_STARTUP_TIMEOUT_MS);
    return () => clearTimeout(timeout);
  }, [active, attempt, ready]);

  const restart = useCallback(() => {
    setTimedOut(false);
    setAttempt((current) => current + 1);
  }, []);

  return { attempt, restart, timedOut };
};

const MobileEditorStartupOverlay = ({
  onRetry,
  timedOut,
}: {
  onRetry: () => void;
  timedOut: boolean;
}) => {
  const { translate } = useMobileLocale();
  return (
    <View accessibilityLiveRegion="polite" style={styles.richEditorLoading}>
      {!timedOut ? <ActivityIndicator color="#16a06e" size="large" /> : null}
      <Text style={styles.richEditorLoadingTitle}>
        {translate(timedOut ? "The editor is taking too long to start" : "Starting editor")}
      </Text>
      <Text style={styles.mutedText}>
        {translate(timedOut
          ? "The local editor did not start in time. You can retry or go back; your current draft will not be lost."
          : "Preparing the local editor. Your note is safe.")}
      </Text>
      {timedOut ? (
        <Pressable
          accessibilityLabel={translate("Retry")}
          accessibilityRole="button"
          onPress={onRetry}
          style={styles.actionButton}
        >
          <RotateCcw color="#0f172a" size={16} />
          <Text style={styles.actionButtonText}>{translate("Retry")}</Text>
        </Pressable>
      ) : null}
    </View>
  );
};

const resolveEditableMemoTitle = (title?: string | null) => {
  const trimmedTitle = title?.trim() ?? "";
  return isDefaultMemoTitle(trimmedTitle) ? "" : trimmedTitle;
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

export const CreateMemoModal = ({
  baseUrl,
  client: clientProp,
  dataScope,
  defaultNotebookId,
  finishForIncomingShare = false,
  imageCompressionEnabled,
  initialDraft,
  initialSharedImages = [],
  notebooks,
  onCreated,
  onQueued,
  startWithVoiceMemo = false,
  syncQueueScope,
}: {
  baseUrl: string;
  client?: ReturnType<typeof useSession>["client"];
  dataScope: string;
  defaultNotebookId: string;
  finishForIncomingShare?: boolean;
  imageCompressionEnabled: boolean;
  initialDraft?: MobileCreateMemoSeed | MobileWebClipDraft | null;
  initialSharedImages?: MobileSharedImage[];
  notebooks: Notebook[];
  onCreated: (memo: MemoDetail) => void;
  onDismiss: () => void;
  onQueued: () => void | Promise<void>;
  /** Open the voice memo recorder as soon as the editor is ready ("New voice memo"). */
  startWithVoiceMemo?: boolean;
  syncQueueScope: string;
}) => {
  const sessionState = useSession();
  const client = clientProp ?? sessionState.client;
  const session = sessionState.session;
  const queryClient = useQueryClient();
  const { resolvedLocale, translate } = useMobileLocale();
  const { resolvedTheme } = useMobileTheme();
  const fallbackNotebookId = defaultNotebookId;
  const editorRef = useRef<LocalTiptapEditorRef>(null);
  const resourceDataUrlCacheRef = useRef(new Map<string, Promise<string | null>>());
  const imageLoadFailureNotifier = useMemo(
    () =>
      createOnceProtectedResourceFailureNotifier((failure) => {
        alertProtectedImageLoadFailure(resolvedLocale, failure);
      }),
    [resolvedLocale]
  );
  const contentJsonRef = useRef<TiptapDoc>(markdownToDoc(""));
  const contentMarkdownRef = useRef("");
  const contentSnapshotRef = useRef(JSON.stringify(contentJsonRef.current));
  // Counts edits. A save only marks the note as saved up to the edit it started from.
  const draftVersionRef = useRef(0);
  const savedVersionRef = useRef(0);
  const dirtyRef = useRef(false);
  const draftWriteBarrier = useMemo(createMobileDraftWriteBarrier, []);
  const flushResolverRef = useRef<(() => void) | null>(null);
  const mirror = useMemo(() => createMobileMemoMirror(dataScope), [dataScope]);
  const memoSession = useMemo(() => createMobileNewMemoSession({
    create: async (snapshot) => {
      const memo = await createLocalMobileMemo({ mirror, snapshot, syncQueueScope });
      void queryClient.invalidateQueries({ queryKey: ["mobile", "notebooks"] });
      void queryClient.invalidateQueries({ queryKey: ["mobile", "memos"] });
      return memo;
    },
    // Always store locally first; the sync queue sends it right after.
    update: (memo, snapshot) => saveMobileMemo({
      client: null,
      localOnly: true,
      memo,
      mirror,
      payload: {
        title: snapshot.title.trim() || DEFAULT_MEMO_TITLE,
        contentJson: snapshot.contentJson,
        contentMarkdown: snapshot.contentMarkdown.trim(),
        notebookId: snapshot.notebookId,
        tags: snapshot.tags,
      },
      syncQueueScope,
    }),
  }), [mirror, queryClient, syncQueueScope]);
  const [noteExists, setNoteExists] = useState(false);
  const [hasServerMemo, setHasServerMemo] = useState(false);
  const hasServerMemoRef = useRef(false);
  hasServerMemoRef.current = hasServerMemo;
  const savingRef = useRef(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [autosaveGeneration, setAutosaveGeneration] = useState(0);
  const [notebookId, setNotebookId] = useState(fallbackNotebookId);
  const [title, setTitle] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [contentMarkdown, setContentMarkdown] = useState("");
  const [notebookPickerOpen, setNotebookPickerOpen] = useState(false);
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [editorReady, setEditorReady] = useState(false);
  const [imageOperation, setImageOperation] = useState<"idle" | "creating" | "uploading">("idle");
  const imageOperationRef = useRef(imageOperation);
  const sharedImagesHandledRef = useRef(false);
  const [importingSharedImages, setImportingSharedImages] = useState(initialSharedImages.length > 0);
  const [sharedImageImportFailed, setSharedImageImportFailed] = useState(false);
  const failedSharedImageUrisRef = useRef(new Set<string>());
  const shareHandoffStartedRef = useRef(false);
  const createPendingRef = useRef(false);
  const submitStartedRef = useRef(false);
  const [submitStarted, setSubmitStarted] = useState(false);
  const [resourceTarget, setResourceTarget] = useState<MobileResourceTarget | null>(null);
  const editorStartup = useMobileEditorStartupGuard({ active: draftLoaded && Boolean(baseUrl), ready: editorReady });
  const { pickUploadAssets, uploadSourcePicker } = useMobileEditorUploadAsset();
  const targetNotebookId = notebookId || fallbackNotebookId;
  const selectedNotebookName = notebooks.find((notebook) => notebook.id === targetNotebookId)?.name ?? "Choose notebook";
  const titleRef = useRef(title);
  const tagsTextRef = useRef(tagsText);
  const targetNotebookIdRef = useRef(targetNotebookId);
  const userEditedSinceOpenRef = useRef(false);
  const notebooksRef = useRef(notebooks);
  notebooksRef.current = notebooks;
  titleRef.current = title;
  tagsTextRef.current = tagsText;
  targetNotebookIdRef.current = targetNotebookId;
  imageOperationRef.current = imageOperation;

  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keyboardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pushBodyToEditor = useCallback((doc: TiptapDoc) => {
    safeDomCall(() => editorRef.current?.setContent(JSON.stringify(doc)));
  }, []);

  const clearFocusTimers = useCallback(() => {
    if (focusTimerRef.current !== null) {
      clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
    if (keyboardTimerRef.current !== null) {
      clearTimeout(keyboardTimerRef.current);
      keyboardTimerRef.current = null;
    }
  }, []);

  const scheduleBodyKeyboard = useCallback((delayMs = 160, focusEditor = true) => {
    clearFocusTimers();
    // Full-tree create only mounts the editor DomWebView, so native IME show is safe again.
    focusTimerRef.current = setTimeout(() => {
      focusTimerRef.current = null;
      if (focusEditor) {
        safeDomCall(() => editorRef.current?.focusEnd());
      }
      if (Platform.OS === "android") {
        keyboardTimerRef.current = setTimeout(() => {
          keyboardTimerRef.current = null;
          showRTNoteKeyboard();
        }, focusEditor ? 120 : 0);
      }
    }, delayMs);
  }, [clearFocusTimers]);

  const retryEditorStartup = useCallback(() => {
    clearFocusTimers();
    setEditorReady(false);
    editorStartup.restart();
  }, [clearFocusTimers, editorStartup.restart]);

  // Component is only mounted while create is open — init once on mount.
  useEffect(() => {
    let active = true;
    setDraftLoaded(false);
    setEditorReady(false);
    setTemplatePickerOpen(false);
    userEditedSinceOpenRef.current = false;
    draftVersionRef.current = 0;
    savedVersionRef.current = 0;
    dirtyRef.current = false;

    if (initialDraft) {
      const markdown = initialDraft.contentMarkdown;
      contentMarkdownRef.current = markdown;
      contentJsonRef.current = markdownToDoc(markdown);
      contentSnapshotRef.current = JSON.stringify(contentJsonRef.current);
      setTitle(initialDraft.title);
      setTagsText(initialDraft.tagsText);
      setContentMarkdown(markdown);
      setNotebookId(fallbackNotebookId);
      setDirty(false);
      setDraftLoaded(true);
      return () => {
        active = false;
      };
    }

    contentMarkdownRef.current = "";
    contentJsonRef.current = markdownToDoc("");
    contentSnapshotRef.current = JSON.stringify(contentJsonRef.current);
    setTitle("");
    setTagsText("");
    setContentMarkdown("");
    setNotebookId(fallbackNotebookId);
    setDirty(false);

    // A regular create session must always start blank. Remove any legacy
    // auto-saved create draft instead of restoring content from the last one.
    void clearMobileNewMemoDraft(dataScope).catch(() => undefined).finally(() => {
      if (active) {
        setDraftLoaded(true);
      }
    });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only for create screen lifetime
  }, []);

  const isWebClipDraft = Boolean(
    initialDraft && "sourceUrl" in initialDraft && typeof initialDraft.sourceUrl === "string" && initialDraft.sourceUrl.length > 0
  );

  const persistCurrentDraft = useCallback(() => {
    const savedMemo = memoSession.memo;
    const currentTitle = titleRef.current;
    const currentContentMarkdown = contentMarkdownRef.current;
    const currentNotebookId = targetNotebookIdRef.current;
    const currentTagsText = tagsTextRef.current;
    const updatedAt = new Date().toISOString();

    return draftWriteBarrier.enqueue(() => savedMemo
      ? writeMobileMemoDraft({
        memoId: savedMemo.id,
        expectedRevision: savedMemo.revision,
        title: currentTitle,
        contentJson: contentJsonRef.current,
        contentMarkdown: currentContentMarkdown,
        notebookId: currentNotebookId,
        tagsText: currentTagsText,
        updatedAt,
      })
      : Promise.resolve());
  }, [draftWriteBarrier, memoSession]);

  const markDirty = useCallback(() => {
    if (submitStartedRef.current) {
      return;
    }
    userEditedSinceOpenRef.current = true;
    draftVersionRef.current += 1;
    dirtyRef.current = true;
    setDirty(true);
    setSaveError(null);
    setAutosaveGeneration((current) => current + 1);
  }, []);

  /**
   * Store the note on the device: the first call creates it, later ones update
   * it. Never waits for the network; callers start a sync when they want one.
   */
  const saveNote = useCallback(async (options?: { force?: boolean }): Promise<MemoDetail | null> => {
    const versionAtStart = draftVersionRef.current;
    savingRef.current = true;
    setSaveError(null);
    try {
      const memo = await memoSession.save(() => ({
        title: titleRef.current,
        contentJson: contentJsonRef.current,
        contentMarkdown: contentMarkdownRef.current,
        notebookId: targetNotebookIdRef.current,
        tags: parseTags(tagsTextRef.current),
      }), options);
      if (!memo) {
        return null;
      }
      setNoteExists(true);
      setHasServerMemo(!memo.id.startsWith("local:"));
      savedVersionRef.current = Math.max(savedVersionRef.current, versionAtStart);
      if (draftVersionRef.current === savedVersionRef.current) {
        dirtyRef.current = false;
        setDirty(false);
        // The note itself now holds everything the recovery draft had.
        await draftWriteBarrier.enqueue(() => clearMobileMemoDraft(memo.id)).catch(() => undefined);
      }
      return memo;
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Save failed");
      if (options?.force) {
        throw error;
      }
      return null;
    } finally {
      savingRef.current = false;
      if (draftVersionRef.current > versionAtStart && dirtyRef.current) {
        // Edited during the save: wait out another typing pause, then save again.
        setAutosaveGeneration((current) => current + 1);
      }
    }
  }, [draftWriteBarrier, memoSession]);

  const applyTemplateSeed = useCallback((seed: MobileCreateMemoSeed) => {
    const markdown = seed.contentMarkdown;
    const doc = markdownToDoc(markdown);
    contentMarkdownRef.current = markdown;
    contentJsonRef.current = doc;
    contentSnapshotRef.current = JSON.stringify(doc);
    setTitle(seed.title);
    setTagsText(seed.tagsText);
    setContentMarkdown(markdown);
    markDirty();
    // In-place body replace — never remount DomWebView (remount costs ~1s and breaks Android IME).
    pushBodyToEditor(doc);
    scheduleBodyKeyboard(80);
  }, [markDirty, pushBodyToEditor, scheduleBodyKeyboard]);

  const flushEditor = useCallback(() => flushMobileEditor(editorRef, flushResolverRef), []);

  const requestApplyTemplateSeed = useCallback((seed: MobileCreateMemoSeed) => {
    const current = {
      title: titleRef.current,
      contentMarkdown: contentMarkdownRef.current,
      tagsText: tagsTextRef.current,
    };
    if (createMemoSeedHasContent(current)) {
      Alert.alert(translate("Apply template?"), translate("The current content will be replaced by the template."), [
        { text: translate("Cancel"), style: "cancel" },
        { text: translate("Replace"), style: "destructive", onPress: () => applyTemplateSeed(seed) },
      ]);
      return;
    }
    applyTemplateSeed(seed);
  }, [applyTemplateSeed, translate]);

  useEffect(() => {
    if (!draftLoaded || !dirty || isWebClipDraft) {
      return;
    }
    const timeout = setTimeout(() => {
      // Crash recovery only. The note counts as saved once it is stored itself.
      void persistCurrentDraft().catch(() => undefined);
    }, 350);
    return () => clearTimeout(timeout);
  }, [contentMarkdown, dirty, draftLoaded, isWebClipDraft, persistCurrentDraft, tagsText, targetNotebookId, title]);

  const createMutation = useMutation({
    mutationFn: async () => {
      if (!targetNotebookId) {
        throw new Error("Create a notebook first");
      }
      // Autosave may already have stored everything.
      const memo = memoSession.memo && !dirtyRef.current
        ? await mirror.resolve(memoSession.memo.id) ?? memoSession.memo
        : await saveNote({ force: true });
      if (!memo) {
        throw new Error("Could not create");
      }
      return memo;
    },
    onSuccess: async (memo) => {
      const sessionMemoId = memoSession.memo?.id ?? memo.id;
      // Wait for any already-running AsyncStorage write before removing the
      // draft. Nothing queued after submit began is allowed to recreate it.
      await draftWriteBarrier.blockAndDrain();
      if (!isWebClipDraft) {
        await clearMobileNewMemoDraft(dataScope);
      }
      await clearMobileMemoDraft(memo.id);
      if (sessionMemoId !== memo.id) {
        await clearMobileMemoDraft(sessionMemoId);
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["mobile", "notebooks"] }),
        queryClient.invalidateQueries({ queryKey: ["mobile", "memos"] }),
      ]);
      setTitle("");
      setTagsText("");
      setContentMarkdown("");
      contentMarkdownRef.current = "";
      contentJsonRef.current = markdownToDoc("");
      contentSnapshotRef.current = JSON.stringify(contentJsonRef.current);
      memoSession.reset();
      dirtyRef.current = false;
      setDirty(false);
      void onQueued();
      onCreated(memo);
    },
    onError: (error) => {
      submitStartedRef.current = false;
      draftWriteBarrier.unblock();
      setSubmitStarted(false);
      markDirty();
      setSaveError(error instanceof Error ? error.message : "Could not create");
      if (!isWebClipDraft) {
        void persistCurrentDraft().catch(() => undefined);
      }
    },
  });
  createPendingRef.current = createMutation.isPending;
  const canSubmitCreateMemo = Boolean(targetNotebookId) && !submitStarted && !createMutation.isPending && imageOperation === "idle";
  const canUseTemplate = editorReady && imageOperation === "idle" && !submitStarted && !createMutation.isPending;

  /** The note on the server, which uploads attach to. Creates the note first when needed. */
  const ensureServerMemo = async () => {
    const readServerMemo = async () => {
      const memo = memoSession.memo ? await mirror.resolve(memoSession.memo.id) : null;
      if (!memo || memo.id.startsWith("local:")) return null;
      setHasServerMemo(true);
      return memo;
    };
    const existing = await readServerMemo();
    if (existing) {
      return existing;
    }
    if (!client || !targetNotebookIdRef.current) {
      throw new Error("Cannot reach the instance right now. Try again later.");
    }
    setImageOperation("creating");
    await flushEditor();
    if (!memoSession.memo || dirtyRef.current) {
      await saveNote({ force: true });
    }
    // Only the sync queue creates notes on the server. A second path could
    // race it and leave a duplicate.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await onQueued();
      const created = await readServerMemo();
      if (created) {
        return created;
      }
    }
    throw new Error("Cannot reach the instance right now. Try again later.");
  };

  /** Store finished uploads in the note right away, even if the editor could not report them. */
  const persistUploadedResources = async (entries: UploadedEditorEntry[]) => {
    if (entries.length === 0) {
      return;
    }
    await flushEditor();
    const ensuredDoc = ensureUploadedResourcesInDoc(
      contentJsonRef.current,
      entries,
      getMobileCatalog(resolvedLocale).mobile.common.attachmentPrefix,
    );
    if (ensuredDoc !== contentJsonRef.current) {
      const markdown = docToMarkdown(ensuredDoc);
      contentJsonRef.current = ensuredDoc;
      contentMarkdownRef.current = markdown;
      contentSnapshotRef.current = JSON.stringify(ensuredDoc);
      setContentMarkdown(markdown);
      pushBodyToEditor(ensuredDoc);
    }
    markDirty();
    if (await saveNote()) {
      void onQueued();
    }
  };

  /** Resolves to the upload, null when there was nothing to upload, or undefined when it failed. */
  const uploadImageAsset = async (
    asset: MobileImageUploadAsset | null,
    keepBusy = false,
  ): Promise<UploadedEditorEntry | null | undefined> => {
    let uploadId: string | null = null;
    try {
      if (!asset) {
        return null;
      }
      const isImage = asset.mimeType?.startsWith("image/") ?? false;
      if (isImage) {
        uploadId = createMobileImageUploadId();
        const previewDataUrl = await createLocalImagePreviewDataUrl(asset).catch(() => "");
        safeDomCall(() => editorRef.current?.beginImageUpload(uploadId, previewDataUrl));
      }
      const memo = await ensureServerMemo();
      setImageOperation("uploading");
      const uploadAsset = await prepareUploadAsset(asset, imageCompressionEnabled);
      const { resource } = await uploadMobileResource(client!, memo.id, uploadAsset);
      const entry = { fallbackFilename: uploadAsset.name || (resource.kind === "image" ? "Image" : "Attachment"), resource };
      applyMobileEditorUpload(editorRef, resource, uploadId, entry.fallbackFilename);
      if (!keepBusy) {
        if (resource.kind === "image") {
          safeDomCall(() => editorRef.current?.finishImageBatch([resource.url]));
        }
        await persistUploadedResources([entry]);
      }
      failedSharedImageUrisRef.current.delete(asset.uri);
      setSharedImageImportFailed(failedSharedImageUrisRef.current.size > 0);
      return entry;
    } catch (error) {
      cancelMobileEditorUpload(editorRef, uploadId);
      if (asset && initialSharedImages.some((image) => image.uri === asset.uri)) {
        failedSharedImageUrisRef.current.add(asset.uri);
        setSharedImageImportFailed(true);
      }
      Alert.alert("Could not upload the attachment", error instanceof Error ? error.message : "Check your connection and try again", [
        { text: "Cancel", style: "cancel" },
        // Keep the source asset in this editor so retrying does not require
        // sharing again or creating another remote memo.
        { text: "Retry", onPress: () => { void uploadImageAsset(asset); } },
      ]);
      return undefined;
    } finally {
      if (!keepBusy) setImageOperation("idle");
    }
  };

  const pickAndUploadImage = async () => {
    const assets = await pickUploadAssets();
    if (!assets.length) return;
    const entries: UploadedEditorEntry[] = [];
    setImageOperation("uploading");
    try {
      for (const asset of assets) {
        const entry = await uploadImageAsset(asset, true);
        if (entry === undefined) break;
        if (entry) entries.push(entry);
      }
      await finishUploadBatch(entries);
    } finally {
      setImageOperation("idle");
    }
  };

  const finishUploadBatch = async (entries: UploadedEditorEntry[]) => {
    const sources = entries.filter(({ resource }) => resource.kind === "image").map(({ resource }) => resource.url);
    if (sources.length > 0) {
      safeDomCall(() => editorRef.current?.finishImageBatch(sources));
    }
    await persistUploadedResources(entries);
  };

  useEffect(() => {
    if (!editorReady || sharedImagesHandledRef.current || initialSharedImages.length === 0) {
      return;
    }
    sharedImagesHandledRef.current = true;
    void (async () => {
      const entries: UploadedEditorEntry[] = [];
      try {
        for (const image of initialSharedImages) {
          const entry = await uploadImageAsset(image, true);
          if (entry === undefined) {
            setSharedImageImportFailed(true);
          } else if (entry) {
            entries.push(entry);
          }
        }
        await finishUploadBatch(entries);
      } finally {
        setImageOperation("idle");
        setImportingSharedImages(false);
      }
    })();
  }, [editorReady, initialSharedImages]);

  useEffect(() => {
    const canSave = noteExists || hasPersistableMobileNewMemoContent({
      title,
      defaultTitle: DEFAULT_MEMO_TITLE,
      contentMarkdown,
      contentJson: contentJsonRef.current,
      tags: parseTags(tagsText),
    });
    if (!canSave || !shouldScheduleMobileEditorAutosave({
      active: draftLoaded,
      closing: submitStarted,
      dirty,
      ready: editorReady,
      saving: savingRef.current,
      uploading: imageOperation !== "idle" || importingSharedImages,
    })) {
      return;
    }
    const timeout = setTimeout(() => {
      void flushEditor().then(async () => {
        if (!submitStartedRef.current && dirtyRef.current && await saveNote()) {
          void onQueued();
        }
      });
    }, MOBILE_EDITOR_AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timeout);
  }, [
    autosaveGeneration,
    contentMarkdown,
    dirty,
    draftLoaded,
    editorReady,
    flushEditor,
    imageOperation,
    importingSharedImages,
    noteExists,
    onQueued,
    saveNote,
    submitStarted,
    tagsText,
    targetNotebookId,
    title,
  ]);

  const saveForBackgroundRef = useRef<() => void>(() => undefined);
  saveForBackgroundRef.current = () => {
    const saveIfNeeded = async () => {
      // Done is already storing the note.
      if (submitStartedRef.current || createPendingRef.current) return;
      // A clip or template counts before the first edit; saveNote skips a blank note.
      if (memoSession.memo && !dirtyRef.current) return;
      if (await saveNote()) {
        void onQueued();
      }
    };
    // Store what is known at once. This is safe during an upload or a voice
    // memo: upload placeholders are never part of the reported document, and
    // a pending recording is a block that is filled in later.
    void saveIfNeeded();
    // Then pick up keystrokes the WebView has not reported yet.
    void flushMobileEditor(editorRef, flushResolverRef, 300).then(saveIfNeeded);
  };

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState: AppStateStatus) => {
      if (nextState !== "active") {
        saveForBackgroundRef.current();
      }
    });
    return () => subscription.remove();
  }, []);

  const submitCreateMemo = async () => {
    if (submitStartedRef.current || createPendingRef.current || imageOperationRef.current !== "idle") {
      return;
    }
    submitStartedRef.current = true;
    setSubmitStarted(true);
    const draftsDrained = draftWriteBarrier.blockAndDrain();
    try {
      await flushEditor();
      await draftsDrained;
      createMutation.mutate();
    } catch {
      submitStartedRef.current = false;
      draftWriteBarrier.unblock();
      setSubmitStarted(false);
    }
  };

  const requestClose = () => submitCreateMemo();

  useEffect(() => {
    if (!finishForIncomingShare) {
      shareHandoffStartedRef.current = false;
      return;
    }
    if (!draftLoaded || !editorReady || importingSharedImages || sharedImageImportFailed || imageOperation !== "idle" || submitStarted || shareHandoffStartedRef.current) {
      return;
    }
    // Save through the normal close path, including editor flush and queued
    // writes. On failure keep both this editor and the next share intact;
    // the user can retry saving without an automatic retry loop.
    shareHandoffStartedRef.current = true;
    void submitCreateMemo();
  }, [finishForIncomingShare, draftLoaded, editorReady, importingSharedImages, sharedImageImportFailed, imageOperation, submitStarted, submitCreateMemo]);

  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      void requestClose();
      return true;
    });
    return () => {
      subscription.remove();
      clearFocusTimers();
    };
  }, [clearFocusTimers]);

  const voiceMemoAutoStartedRef = useRef(false);
  const {
    loadVoiceMemoAudio,
    openRecorder: recordVoiceMemo,
    voiceMemoRecorder,
  } = useMobileVoiceMemo({
    baseUrl: session?.baseUrl ?? baseUrl,
    client,
    editorRef,
    getDoc: () => contentJsonRef.current,
    onBusyChange: (busy) => setImageOperation(busy ? "uploading" : "idle"),
    ready: editorReady,
    reportRetryBusy: true,
    // Uploads need a server note; offline, the memo waits as a pending block.
    resolveUploadMemoId: async () => (await ensureServerMemo().catch(() => null))?.id ?? null,
    token: session?.token,
  });

  useEffect(() => {
    if (!startWithVoiceMemo || !editorReady || voiceMemoAutoStartedRef.current) return;
    voiceMemoAutoStartedRef.current = true;
    void recordVoiceMemo();
  }, [editorReady, recordVoiceMemo, startWithVoiceMemo]);

  const canMutateEditorResource = useCallback(() => hasServerMemoRef.current, []);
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

  const editorElement = useMemo(() => draftLoaded && baseUrl ? (
    <LocalTiptapEditor
      autoFocus
      baseUrl={baseUrl}
      content={contentJsonRef.current}
      dom={{
        ...SAFE_DOM_WEBVIEW_PROPS,
        bounces: false,
        contentInsetAdjustmentBehavior: "never",
        overScrollMode: "never",
        scrollEnabled: false,
        style: styles.createMemoEditor,
      }}
      onChange={async (contentJson) => {
        // A flush reports the document even when nothing changed.
        const snapshot = JSON.stringify(contentJson);
        if (snapshot === contentSnapshotRef.current) {
          flushResolverRef.current?.();
          flushResolverRef.current = null;
          return;
        }
        contentSnapshotRef.current = snapshot;
        contentJsonRef.current = contentJson;
        const markdown = docToMarkdown(contentJson);
        contentMarkdownRef.current = markdown;
        setContentMarkdown(markdown);
        markDirty();
        flushResolverRef.current?.();
        flushResolverRef.current = null;
      }}
      onResourcePress={selectResource}
      onLoadResource={loadEditorResource}
      onLoadVoiceMemoAudio={loadVoiceMemoAudio}
      onPickImage={pickAndUploadImage}
      onRecordVoiceMemo={recordVoiceMemo}
      onReady={async (elapsedMs) => {
        setEditorReady(true);
        recordEditorStartup(elapsedMs);
        // LocalTiptapEditor owns caret placement; native only reveals the IME after
        // its final focus retry so the two layers cannot race each other.
        scheduleBodyKeyboard(180, false);
      }}
      key={editorStartup.attempt}
      ref={editorRef}
      locale={resolvedLocale}
      theme={resolvedTheme}
    />
  ) : null, [baseUrl, draftLoaded, editorStartup.attempt, loadEditorResource, loadVoiceMemoAudio, pushBodyToEditor, recordVoiceMemo, resolvedLocale, resolvedTheme, scheduleBodyKeyboard, selectResource]);

  return (
    <SafeAreaView edges={["top", "left", "right", "bottom"]} style={styles.createMemoSafeArea}>
      <View style={styles.createMemoHeader}>
        <Pressable accessibilityLabel="Back" accessibilityRole="button" disabled={submitStarted || createMutation.isPending || imageOperation !== "idle"} onPress={() => void requestClose()} style={styles.createMemoBackButton}>
          <ChevronLeft color={submitStarted || createMutation.isPending || imageOperation !== "idle" ? "#cbd5e1" : "#0f172a"} size={30} />
        </Pressable>
        <View style={styles.createMemoHeaderActions}>
          <Text style={[styles.createMemoStatus, (submitStarted || createMutation.isPending) && styles.createMemoStatusActive]}>
            {getMobileCreateEditorStatusLabel({
              dirty,
              editorReady,
              imageOperation,
              noteExists,
              saveFailed: Boolean(saveError),
              saving: submitStarted || createMutation.isPending,
              sharedImagesPending: importingSharedImages || sharedImageImportFailed,
            })}
          </Text>
          <Pressable
            accessibilityLabel={translate("Template")}
            accessibilityRole="button"
            disabled={!canUseTemplate}
            onPress={() => setTemplatePickerOpen(true)}
            style={[styles.createMemoTemplateButton, !canUseTemplate && styles.createMemoDoneButtonDisabled]}
          >
            <Text style={[styles.createMemoTemplateButtonText, !canUseTemplate && styles.createMemoDoneTextDisabled]}>{translate("Template")}</Text>
          </Pressable>
          <Pressable
            accessibilityLabel="Finish creating note"
            disabled={!canSubmitCreateMemo}
            onPress={() => void submitCreateMemo()}
            style={[styles.createMemoDoneButton, !canSubmitCreateMemo && styles.createMemoDoneButtonDisabled]}
          >
            {submitStarted || createMutation.isPending ? <ActivityIndicator color="#64748b" size="small" /> : <Text style={[styles.createMemoDoneText, !canSubmitCreateMemo && styles.createMemoDoneTextDisabled]}>Done</Text>}
          </Pressable>
        </View>
      </View>

      <View style={styles.createMemoMain}>
        <TextInput
          autoCorrect
          accessibilityLabel="Note title"
          onChangeText={(value) => {
            setTitle(value);
            markDirty();
          }}
          placeholder={DEFAULT_MEMO_TITLE}
          placeholderTextColor="#94a3b8"
          style={styles.createMemoTitleInput}
          value={title}
        />

        <View style={styles.createMemoMetaRow}>
          <Pressable accessibilityLabel="Notebook" accessibilityRole="button" onPress={() => setNotebookPickerOpen(true)} style={styles.createMemoNotebookButton}>
            <Text numberOfLines={1} style={styles.createMemoNotebookText}>{selectedNotebookName}</Text>
            <ChevronDown color="#64748b" size={14} />
          </Pressable>
          <Pressable accessibilityLabel="Choose note tags" accessibilityRole="button" onPress={() => setTagPickerOpen(true)} style={styles.createMemoTagsButton}>
            <Text numberOfLines={1} style={[styles.createMemoTagsInput, !tagsText && styles.createMemoTagsPlaceholder]}>
              {tagsText || "Add tags"}
            </Text>
            <ChevronDown color="#94a3b8" size={14} />
          </Pressable>
        </View>

        <View style={styles.createMemoEditorFrame}>
          {editorElement}
          {!editorReady ? <MobileEditorStartupOverlay onRetry={retryEditorStartup} timedOut={editorStartup.timedOut} /> : null}
        </View>

        {saveError ? <Text style={styles.errorText}>{saveError}</Text> : null}
      </View>
      <NotebookPickerModal
        activeNotebookId={targetNotebookId}
        includeAllNotes={false}
        notebooks={notebooks}
        onClose={() => setNotebookPickerOpen(false)}
        onSelect={(nextNotebookId) => {
          if (!nextNotebookId || nextNotebookId === "all") {
            setNotebookPickerOpen(false);
            return;
          }
          setNotebookId(nextNotebookId);
          setNotebookPickerOpen(false);
          markDirty();
        }}
        visible={notebookPickerOpen}
      />
      <TagPickerModal
        dataScope={dataScope}
        onChange={(nextTags) => {
          setTagsText(nextTags.join(", "));
          markDirty();
        }}
        onClose={() => setTagPickerOpen(false)}
        selectedTags={parseTags(tagsText)}
        visible={tagPickerOpen}
      />
      <MobileResourceActions
        canMutate={hasServerMemo}
        onClose={() => setResourceTarget(null)}
        onDelete={deleteResource}
        onDownload={downloadResource}
        onRename={renameResource}
        onSaveAs={saveResourceAs}
        target={resourceTarget}
      />
      <MobileTemplatePickerModal
        client={client}
        onClose={() => {
          setTemplatePickerOpen(false);
          scheduleBodyKeyboard(80);
        }}
        onSelect={requestApplyTemplateSeed}
        presentation="overlay"
        visible={templatePickerOpen}
      />
      {uploadSourcePicker}
      {voiceMemoRecorder}
    </SafeAreaView>
  );
};

/** Full-tree editor for paths that do not already have a mounted viewer WebView. Existing notes edit in place on the detail viewer. */
export const RichEditorModal = ({
  baseUrl,
  initialDraft,
  initialFocus = "body",
  imageCompressionEnabled,
  memo,
  notebooks,
  onClose,
  updateMutation,
}: {
  baseUrl: string;
  initialDraft: MobileMemoDraft | null;
  initialFocus?: "body" | "title";
  imageCompressionEnabled: boolean;
  memo: MemoDetail | null;
  notebooks: Notebook[];
  onClose: () => void;
  updateMutation: MobileMemoUpdateMutation;
}) => {
  const { client, session } = useSession();
  const { resolvedLocale } = useMobileLocale();
  const { resolvedTheme } = useMobileTheme();
  const restoredDraft = initialDraft?.expectedRevision === memo?.revision ? initialDraft : null;
  const initialContentJson = restoredDraft
    ? restoreDraftDoc(restoredDraft, memo)
    : resolveMemoContentDoc(memo?.contentJson, memo?.contentMarkdown, memo ?? undefined);
  const editorRef = useRef<LocalTiptapEditorRef>(null);
  const resourceDataUrlCacheRef = useRef(new Map<string, Promise<string | null>>());
  const imageLoadFailureNotifier = useMemo(
    () =>
      createOnceProtectedResourceFailureNotifier((failure) => {
        alertProtectedImageLoadFailure(resolvedLocale, failure);
      }),
    [memo?.id, resolvedLocale]
  );
  const initialFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const contentJsonRef = useRef<TiptapDoc>(initialContentJson);
  const contentMarkdownRef = useRef(restoredDraft?.contentMarkdown ?? memo?.contentMarkdown ?? "");
  const contentSnapshotRef = useRef(JSON.stringify(contentJsonRef.current));
  const dirtyRef = useRef(Boolean(restoredDraft));
  const flushResolverRef = useRef<(() => void) | null>(null);
  const savingRef = useRef(false);
  const uploadingRef = useRef(false);
  const memoBaseRef = useRef(memo);
  const [title, setTitle] = useState(resolveEditableMemoTitle(restoredDraft?.title ?? memo?.title));
  const [tagsText, setTagsText] = useState(restoredDraft?.tagsText ?? memo?.tags.join(", ") ?? "");
  const [notebookId, setNotebookId] = useState(restoredDraft?.notebookId ?? memo?.notebookId ?? "");
  const [notebookPickerOpen, setNotebookPickerOpen] = useState(false);
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [draftRestored, setDraftRestored] = useState(Boolean(restoredDraft));
  const [ready, setReady] = useState(false);
  const [dirty, setDirty] = useState(Boolean(restoredDraft));
  const [autosaveGeneration, setAutosaveGeneration] = useState(0);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [startupMs, setStartupMs] = useState<number | null>(null);
  const [resourceTarget, setResourceTarget] = useState<MobileResourceTarget | null>(null);
  const editorStartup = useMobileEditorStartupGuard({ active: Boolean(memo && baseUrl), ready });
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
  const closingRef = useRef(false);
  const requestCloseRef = useRef<() => Promise<void>>(async () => undefined);
  const markAutosaveDirty = () => {
    dirtyRef.current = true;
    setDirty(true);
    setAutosaveGeneration((current) => current + 1);
  };
  const titleRef = useRef(title);
  const tagsTextRef = useRef(tagsText);
  const notebookIdRef = useRef(notebookId);
  titleRef.current = title;
  tagsTextRef.current = tagsText;
  notebookIdRef.current = notebookId;

  useEffect(() => () => {
    if (initialFocusTimerRef.current !== null) {
      clearTimeout(initialFocusTimerRef.current);
      initialFocusTimerRef.current = null;
    }
  }, []);

  const retryEditorStartup = useCallback(() => {
    if (initialFocusTimerRef.current !== null) {
      clearTimeout(initialFocusTimerRef.current);
      initialFocusTimerRef.current = null;
    }
    setReady(false);
    setStartupMs(null);
    setError(null);
    editorStartup.restart();
  }, [editorStartup.restart]);

  const persistDraft = async (contentJson: TiptapDoc) => {
    const currentMemo = memoBaseRef.current;
    if (!currentMemo) {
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
    markAutosaveDirty();
    setError(null);
    flushResolverRef.current?.();
    flushResolverRef.current = null;
    await writeMobileMemoDraft({
      memoId: currentMemo.id,
      expectedRevision: currentMemo.revision,
      title: titleRef.current.trim(),
      contentJson: contentJsonRef.current,
      contentMarkdown: contentMarkdownRef.current,
      notebookId: notebookIdRef.current,
      tagsText: tagsTextRef.current,
      updatedAt: new Date().toISOString(),
    });
  };

  const save = async () => {
    const currentMemo = memoBaseRef.current;
    if (!currentMemo || savingRef.current || !notebookIdRef.current) {
      return null;
    }
    if (!dirtyRef.current) {
      return currentMemo;
    }
    // Capture whether the user kept typing while this save is in flight so we
    // do not clear the dirty flag and drop their next autosave.
    const dirtyGenerationAtStart = contentSnapshotRef.current;
    savingRef.current = true;
    setSaving(true);
    setError(null);

    try {
      const savedMemo = await updateMutation.mutateAsync({
        memo: currentMemo,
        payload: {
          title: titleRef.current.trim() || DEFAULT_MEMO_TITLE,
          contentJson: contentJsonRef.current,
          contentMarkdown: contentMarkdownRef.current,
          notebookId: notebookIdRef.current,
          tags: parseTags(tagsTextRef.current),
        },
      });
      memoBaseRef.current = savedMemo;
      await clearMobileMemoDraft(currentMemo.id);
      if (contentSnapshotRef.current === dirtyGenerationAtStart) {
        dirtyRef.current = false;
        setDirty(false);
      } else {
        // Newer local edits arrived during the save. Restart the quiet period
        // so the follow-up save does not fire on the timer that already elapsed.
        markAutosaveDirty();
      }
      setDraftRestored(false);
      return savedMemo;
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Save failed");
      return null;
    } finally {
      savingRef.current = false;
      setSaving(false);
      if (closingRef.current) {
        closingRef.current = false;
        void requestCloseRef.current();
      }
    }
  };

  const flushEditor = () => flushMobileEditor(editorRef, flushResolverRef);
  const requestClose = async () => {
    if (uploadingRef.current) {
      return;
    }
    if (savingRef.current) {
      closingRef.current = true;
      return;
    }
    closingRef.current = false;
    if (initialFocusTimerRef.current !== null) {
      clearTimeout(initialFocusTimerRef.current);
      initialFocusTimerRef.current = null;
    }
    await flushEditor();
    const savedMemo = await save();
    if (savedMemo) {
      onClose();
    }
  };
  requestCloseRef.current = requestClose;

  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      void requestCloseRef.current();
      return true;
    });
    return () => subscription.remove();
  }, []);

  const pickAndUploadImage = async () => {
    if (!client || !memo || uploadingRef.current) {
      return;
    }
    if (memo.id.startsWith("local:")) {
      Alert.alert("New note is syncing", "Local images can be uploaded after the first sync. Image links can already be pasted into the note.");
      return;
    }
    const assets = await pickUploadAssets();
    if (!assets.length) {
      return;
    }

    let uploadId: string | null = null;
    const sources: string[] = [];
    uploadingRef.current = true;
    setUploading(true);
    setError(null);
    try {
      for (const asset of assets) {
        const isImage = asset.mimeType?.startsWith("image/") ?? false;
        uploadId = isImage ? createMobileImageUploadId() : null;
        if (isImage && uploadId) {
          const previewDataUrl = await createLocalImagePreviewDataUrl(asset);
          safeDomCall(() => editorRef.current?.beginImageUpload(uploadId, previewDataUrl));
        }
        const uploadAsset = await prepareUploadAsset(asset, imageCompressionEnabled);
        const { resource } = await uploadMobileResource(client, memo.id, uploadAsset);
        applyMobileEditorUpload(editorRef, resource, uploadId, uploadAsset.name || (resource.kind === "image" ? "Image" : "Attachment"));
        if (resource.kind === "image") sources.push(resource.url);
        uploadId = null;
      }
    } catch (uploadError) {
      cancelMobileEditorUpload(editorRef, uploadId);
      setError(uploadError instanceof Error ? uploadError.message : "Could not upload the attachment");
    } finally {
      safeDomCall(() => editorRef.current?.finishImageBatch(sources));
      uploadingRef.current = false;
      setUploading(false);
    }
  };

  const canMutateEditorResource = useCallback(() => Boolean(memo && !memo.id.startsWith("local:")), [memo]);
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

  const editorElement = useMemo(
    () => memo && baseUrl ? (
      <LocalTiptapEditor
        autoFocus={initialFocus === "body"}
        baseUrl={baseUrl}
        content={contentJsonRef.current}
        dom={{
          ...SAFE_DOM_WEBVIEW_PROPS,
          bounces: false,
          contentInsetAdjustmentBehavior: "never",
          overScrollMode: "never",
          scrollEnabled: false,
          style: styles.richEditorWebView,
        }}
        onChange={persistDraft}
        onResourcePress={selectResource}
        onLoadResource={loadEditorResource}
        onPickImage={pickAndUploadImage}
        onReady={async (elapsedMs) => {
          setStartupMs(elapsedMs);
          setReady(true);
          recordEditorStartup(elapsedMs);
          if (initialFocusTimerRef.current !== null) {
            clearTimeout(initialFocusTimerRef.current);
          }
          // The DOM editor performs its own bounded focus retry. Reveal the Android
          // keyboard only after that retry instead of issuing another competing focus.
          if (Platform.OS === "android" && initialFocus === "body") {
            initialFocusTimerRef.current = setTimeout(() => {
              initialFocusTimerRef.current = null;
              showRTNoteKeyboard();
            }, 180);
          }
        }}
        key={editorStartup.attempt}
        ref={editorRef}
        locale={resolvedLocale}
        theme={resolvedTheme}
      />
    ) : null,
    [baseUrl, editorStartup.attempt, initialFocus, loadEditorResource, memo?.id, resolvedLocale, resolvedTheme, selectResource]
  );

  useEffect(() => {
    const currentMemo = memoBaseRef.current;
    if (!currentMemo || !dirty) {
      return;
    }
    const timeout = setTimeout(() => {
      void writeMobileMemoDraft({
        memoId: currentMemo.id,
        expectedRevision: currentMemo.revision,
        title: titleRef.current.trim(),
        contentJson: contentJsonRef.current,
        contentMarkdown: contentMarkdownRef.current,
        notebookId: notebookIdRef.current,
        tagsText: tagsTextRef.current,
        updatedAt: new Date().toISOString(),
      });
    }, 350);
    return () => clearTimeout(timeout);
  }, [dirty, memo, notebookId, tagsText, title]);

  useEffect(() => {
    if (!memoBaseRef.current || !shouldScheduleMobileEditorAutosave({
      active: true,
      closing: closingRef.current,
      dirty,
      ready,
      saving: savingRef.current,
      uploading: uploadingRef.current,
    })) {
      return;
    }
    const timeout = setTimeout(() => {
      void flushEditor().then(save);
    }, MOBILE_EDITOR_AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timeout);
  }, [autosaveGeneration, dirty, memo, notebookId, ready, tagsText, title]);

  return (
    <SafeAreaView style={styles.richEditorSafeArea}>
      <KeyboardAvoidingView
        behavior="height"
        enabled={Platform.OS === "android"}
        style={styles.richEditorKeyboardAvoiding}
      >
        <View style={styles.createMemoHeader}>
          <Pressable accessibilityLabel="Back" accessibilityRole="button" disabled={uploading} onPress={() => void requestClose()} style={styles.createMemoBackButton}>
            <ChevronLeft color={uploading ? "#cbd5e1" : "#0f172a"} size={30} />
          </Pressable>
          <View style={styles.createMemoHeaderActions}>
            <Text numberOfLines={1} style={[styles.createMemoStatus, styles.richEditorHeaderStatus, saveChrome.emphasized && styles.createMemoStatusActive, error && styles.richEditorStatusError]}>{saveChrome.label}</Text>
            <Pressable
              accessibilityLabel="Finish editing"
              accessibilityRole="button"
              disabled={uploading || !ready}
              onPress={() => void requestClose()}
              style={[styles.createMemoDoneButton, (uploading || !ready) && styles.createMemoDoneButtonDisabled]}
            >
              <Text style={[styles.createMemoDoneText, (uploading || !ready) && styles.createMemoDoneTextDisabled]}>Done</Text>
            </Pressable>
          </View>
        </View>

        {memo && baseUrl ? (
          <View style={styles.richEditorContainer}>
            <TextInput
              autoFocus={initialFocus === "title"}
              onChangeText={(value) => {
                setTitle(value);
                markAutosaveDirty();
              }}
              placeholder={DEFAULT_MEMO_TITLE}
              placeholderTextColor="#94a3b8"
              selectTextOnFocus={initialFocus === "title"}
              style={styles.createMemoTitleInput}
              value={title}
            />
            <View style={[styles.createMemoMetaRow, styles.richStandaloneMetaRow]}>
              <Pressable accessibilityLabel="Notebook" accessibilityRole="button" onPress={() => setNotebookPickerOpen(true)} style={styles.createMemoNotebookButton}>
                <Text numberOfLines={1} style={styles.createMemoNotebookText}>{notebookLabel}</Text>
                <ChevronDown color="#64748b" size={14} />
              </Pressable>
              <Pressable accessibilityLabel="Choose note tags" accessibilityRole="button" onPress={() => setTagPickerOpen(true)} style={[styles.createMemoTagsButton, styles.richStandaloneTagsInput]}>
                <Text numberOfLines={1} style={[styles.createMemoTagsInput, !tagsText && styles.createMemoTagsPlaceholder]}>
                  {tagsText || "Add tags"}
                </Text>
                <ChevronDown color="#94a3b8" size={14} />
              </Pressable>
            </View>
            {draftRestored ? <Text style={styles.richEditorDraftNotice}>Restored your unfinished local draft</Text> : null}
            <View style={styles.richEditorFrame}>
              {editorElement}
              {!ready ? <MobileEditorStartupOverlay onRetry={retryEditorStartup} timedOut={editorStartup.timedOut} /> : null}
            </View>
            {error ? <Text style={styles.richEditorInlineError}>{error}</Text> : null}
            {startupMs !== null && __DEV__ ? <Text style={styles.richEditorPerf}>{`Local editor startup: ${startupMs}ms`}</Text> : null}
          </View>
        ) : (
          <View style={styles.centerState}>
            <Text style={styles.errorText}>The note data is missing, so the rich text editor cannot open.</Text>
          </View>
        )}
        <NotebookPickerModal
          activeNotebookId={notebookId}
          includeAllNotes={false}
          notebooks={notebooks}
          onClose={() => setNotebookPickerOpen(false)}
          onSelect={(nextNotebookId) => {
            if (!nextNotebookId || nextNotebookId === "all") {
              setNotebookPickerOpen(false);
              return;
            }
            setNotebookId(nextNotebookId);
            setNotebookPickerOpen(false);
            markAutosaveDirty();
          }}
          visible={notebookPickerOpen}
        />
        <TagPickerModal
          dataScope={createMobileDataScope(session?.baseUrl ?? baseUrl, session?.user?.id)}
          onChange={(nextTags) => {
            setTagsText(nextTags.join(", "));
            markAutosaveDirty();
          }}
          onClose={() => setTagPickerOpen(false)}
          selectedTags={parseTags(tagsText)}
          visible={tagPickerOpen}
        />
        <MobileResourceActions
          canMutate={Boolean(memo && !memo.id.startsWith("local:"))}
          onClose={() => setResourceTarget(null)}
          onDelete={deleteResource}
          onDownload={downloadResource}
          onRename={renameResource}
          onSaveAs={saveResourceAs}
          target={resourceTarget}
        />
        {uploadSourcePicker}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
};

const createMobileImageUploadId = () =>
  `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const createLocalImagePreviewDataUrl = async (asset: { mimeType?: string | null; uri: string }) => {
  const file = new ExpoFile(asset.uri);
  const mimeType = asset.mimeType || file.type || "application/octet-stream";
  return `data:${mimeType};base64,${await file.base64()}`;
};
