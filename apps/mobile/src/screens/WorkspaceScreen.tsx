import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData, type QueryKey } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import type { ListMemosResponse, MemoFilterMode, MemoSortMode } from "@rtnote/client";
import {
  ActivityIndicator,
  Home,
  Plus,
  UserRound,
} from "../components/icons";
import {
  BackHandler,
  InteractionManager,
  Modal,
  Share as NativeShare,
  Vibration,
  View,
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { Alert, Pressable, Text } from "../components/LocalizedText";
import { ATTACHMENT_TEXT_PREFIX, getNotebookScopeIds, getRecentNotebookUpdate, getStartupNotebookTarget, hasDiagramDocumentMarker, resolveStartupNotebook, STARTUP_CATALOG_TIMEOUT_MS, type MemoDetail, type MemoSummary, type Notebook, type StartupNotebookPreference } from "@rtnote/shared";
import { MOBILE_UI_METRICS } from "@rtnote/shared/mobile-ui";
import { DEFAULT_VOICE_MEMO_MAX_DURATION_MINUTES, type VoiceMemoMaxDurationMinutes } from "@rtnote/shared/voice-memo-names";
import { clearMobileMemoDraft, readMobileMemoDraft, type MobileMemoDraft } from "../lib/mobile-drafts";
import {
  readMobileImageCompressionEnabled,
  readMobileVoiceMemoMaxDuration,
  readMobileShowDescendantNotes,
  readMobileTapBodyToEdit,
  readMobileMemoListDensity,
  writeMobileImageCompressionEnabled,
  writeMobileVoiceMemoMaxDuration,
  saveMobileShowDescendantNotes,
  writeMobileTapBodyToEdit,
  writeMobileMemoListDensity,
  type MobileMemoListDensity,
  readMobileStartupNotebookState,
  rememberMobileNotebook,
  writeMobileStartupNotebookPreference,
} from "../lib/preferences";
import { localizeUntitledMemoTitle, localizeMissingNotebookName, toMobileSyncErrorSourceText, useMobileLocale, getMobileCatalog } from "../lib/mobile-locale";
import { useSession } from "../lib/session";
import {
  deleteMobileSyncQueueItem,
  discardMobileMemoConflict,
  getMobileConflictDraftClipboardText,
  listMobileSyncQueueItems,
} from "../lib/sync-queue";
import { deleteMobileMemos } from "../lib/mobile-memo-delete";
import { saveMobileMemo } from "../lib/mobile-memo-save";
import { removeMobileMemosFromListCache } from "../lib/mobile-memo-list-cache";
import {
  createMobileDataScope,
  createMobileMemoMirror,
  getLocalMemo,
  listLocalMemos,
  listLocalNotebooks,
  upsertLocalNotebook,
  syncMobileLocalMirror,
  upsertLocalMemo,
} from "../lib/local-mirror";
import { beginEditorStartup, markStartup } from "../lib/startup-performance";
import MobileWebClipCapture from "../components/MobileWebClipCapture";
import { MobileCreateChoiceModal, MobileTemplatePickerModal } from "../components/MobileTemplatePicker";
import { useMobileTheme } from "../lib/mobile-theme";
import { useMobileUpdateAvailable } from "../lib/mobile-update";
import { type MobileCreateMemoSeed } from "../lib/mobile-templates";
import {
  buildMobileWebClipDraft,
  buildMobileWebClipDraftFromRenderedPage,
  getSharedImages,
  getSharedWebUrl,
  isWeChatArticleUrl,
  type MobileRenderedWebPage,
  type MobileSharedImage,
  type MobileSharedPayload,
  type MobileWebClipDraft,
} from "../lib/mobile-web-clip";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { useMobileAutomaticSync } from "../hooks/useMobileAutomaticSync";
import { useMobileLocalMirrorSync } from "../hooks/useMobileLocalMirrorSync";
import { useMobileWorkspaceSelection } from "../hooks/useMobileWorkspaceSelection";
import { flattenNotebooks } from "./workspace-utils";
import {
  applyOptimisticMemoToCache,
  createOptimisticMemo,
  findCachedMemoDetail,
  memoQueriesShareScope,
  type MobileMemoUpdatePayload,
} from "./workspace-memo-cache";
import { refreshWorkspaceThemeStyles, styles } from "./workspace-styles";
import { NotesView } from "./WorkspaceNotesView";
import { SettingsView, type MobileLocaleMode } from "./WorkspaceSettingsView";
import { MemoDetailModal } from "./WorkspaceMemoDetail";
import {
  MoveSelectionModal,
  NotebookPickerModal,
  TagPickerModal,
} from "./WorkspacePickers";
import { RevisionHistoryModal } from "./WorkspaceRevisionHistory";
import { CreateMemoModal } from "./WorkspaceEditors";
import {
  NotesActionsModal,
  SelectionActionBar,
  SelectionMoreModal,
} from "./WorkspaceActionSheets";
import {
  deleteMobileResourceFromDoc,
  getMobileResourceUpdatePayload,
  renameMobileResourceInDoc,
  type MobileResourceTarget,
} from "../lib/mobile-attachments";

const ALL_NOTES_ID = "all";
type MobileView = "notes" | "settings";
type MemoView = "notebook" | "trash";
type RichEditingSession = {
  draft: MobileMemoDraft | null;
  initialFocus: "body" | "title";
  initialBodyTargetJson?: string | null;
  memo: MemoDetail;
};
type MobileMemoListCacheSnapshot = Array<[QueryKey, InfiniteData<ListMemosResponse> | undefined]>;

export const WorkspaceScreen = ({
  incomingShareError = null,
  incomingShareIsResolving = false,
  incomingSharePayloads = [],
  onIncomingShareHandled,
}: {
  incomingShareError?: Error | null;
  incomingShareIsResolving?: boolean;
  incomingSharePayloads?: MobileSharedPayload[];
  onIncomingShareHandled?: () => void;
}) => {
  const { resolvedTheme } = useMobileTheme();
  const { preference: localePreference, resolvedLocale, setPreference: setLocalePreference, translate } = useMobileLocale();
  const hasUpdate = useMobileUpdateAvailable();
  refreshWorkspaceThemeStyles(resolvedTheme);
  const { client, session, signOut } = useSession();
  const queryClient = useQueryClient();
  const safeAreaInsets = useSafeAreaInsets();
  const syncQueueScope = session?.baseUrl ?? "";
  const dataScope = createMobileDataScope(session?.baseUrl ?? "", session?.user?.id);
  const [activeView, setActiveView] = useState<MobileView>("notes");
  const [activeNotebookId, setActiveNotebookId] = useState<string>(ALL_NOTES_ID);
  const [initialStartupNotebookState, setInitialStartupNotebookState] = useState<Awaited<ReturnType<typeof readMobileStartupNotebookState>> | null>(null);
  const [startupNotebookPreference, setStartupNotebookPreference] = useState<StartupNotebookPreference | null>(null);
  const [startupNotebookPending, setStartupNotebookPending] = useState(true);
  const [startupCatalogWaitExpired, setStartupCatalogWaitExpired] = useState(false);
  const [startupNotebookSaving, setStartupNotebookSaving] = useState(false);
  const [startupNotebookSaveFailed, setStartupNotebookSaveFailed] = useState(false);

  useEffect(() => {
    let active = true;
    void readMobileStartupNotebookState(dataScope).then((state) => {
      if (!active) return;
      setInitialStartupNotebookState(state);
      setStartupNotebookPreference(state.preference);
    });
    const timer = setTimeout(() => setStartupCatalogWaitExpired(true), STARTUP_CATALOG_TIMEOUT_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [dataScope]);

  const updateStartupNotebookPreference = async (preference: StartupNotebookPreference) => {
    setStartupNotebookSaving(true);
    try {
      await writeMobileStartupNotebookPreference(dataScope, preference);
      setStartupNotebookPreference(preference);
      setStartupNotebookSaveFailed(false);
    } catch {
      setStartupNotebookSaveFailed(true);
    } finally {
      setStartupNotebookSaving(false);
    }
  };

  const [memoView, setMemoView] = useState<MemoView>("notebook");
  const [memoFilterMode, setMemoFilterMode] = useState<MemoFilterMode>("all");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [memoSortMode, setMemoSortMode] = useState<MemoSortMode>("updated-desc");
  const [memoListDensity, setMemoListDensity] = useState<MobileMemoListDensity>("preview");
  const [imageCompressionEnabled, setImageCompressionEnabled] = useState(true);
  const [voiceMemoMaxDuration, setVoiceMemoMaxDuration] = useState<VoiceMemoMaxDurationMinutes>(DEFAULT_VOICE_MEMO_MAX_DURATION_MINUTES);
  // Null until the stored value loads, so lists never flash the wrong notebook scope.
  const [showDescendantNotes, setShowDescendantNotes] = useState<boolean | null>(null);
  const [showDescendantNotesSaveFailed, setShowDescendantNotesSaveFailed] = useState(false);
  const [tapBodyToEditEnabled, setTapBodyToEditEnabled] = useState(false);
  const [selectedMemoId, setSelectedMemoId] = useState<string | null>(null);
  const [imageShareFromList, setImageShareFromList] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [finishCreateForIncomingShare, setFinishCreateForIncomingShare] = useState(false);
  const [createSeed, setCreateSeed] = useState<MobileCreateMemoSeed | null>(null);
  const [createWithVoiceMemo, setCreateWithVoiceMemo] = useState(false);
  const [createChoiceOpen, setCreateChoiceOpen] = useState(false);
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [incomingClipDraft, setIncomingClipDraft] = useState<MobileWebClipDraft | null>(null);
  const [incomingClipCaptureUrl, setIncomingClipCaptureUrl] = useState<string | null>(null);
  const [incomingShareImages, setIncomingShareImages] = useState<MobileSharedImage[]>([]);
  const [isImportingShare, setIsImportingShare] = useState(false);
  const [notesActionsOpen, setNotesActionsOpen] = useState(false);
  const [notebookPickerOpen, setNotebookPickerOpen] = useState(false);
  const [tagFilterPickerOpen, setTagFilterPickerOpen] = useState(false);
  const [richEditingSession, setRichEditingSession] = useState<RichEditingSession | null>(null);
  const [revisionMemo, setRevisionMemo] = useState<MemoDetail | null>(null);
  const {
    clearSelection,
    enterSelectionMode,
    remapSelectedMemoId,
    restoreSelection,
    selectedMemoIds,
    selectionMode,
    selectionMoreOpen,
    selectionMoveOpen,
    selectSingleMemo,
    setSelectionMoreOpen,
    setSelectionMoveOpen,
    toggleSelectedMemo,
    toggleVisibleSelection,
  } = useMobileWorkspaceSelection();
  const memoDraftPrefetchRef = useRef(new Map<string, Promise<MobileMemoDraft | null>>());
  const memoDraftValueRef = useRef(new Map<string, MobileMemoDraft | null>());
  const processedShareUrlRef = useRef<string | null>(null);
  const incomingShareTaskRef = useRef<object | null>(null);
  useEffect(() => () => {
    incomingShareTaskRef.current = null;
  }, []);
  const onIncomingShareHandledRef = useRef(onIncomingShareHandled);
  onIncomingShareHandledRef.current = onIncomingShareHandled;
  const debouncedSearchText = useDebouncedValue(searchText.trim(), 250);
  const incomingShareUrl = useMemo(() => getSharedWebUrl(incomingSharePayloads), [incomingSharePayloads]);
  const sharedImages = useMemo(() => getSharedImages(incomingSharePayloads), [incomingSharePayloads]);
  const handleMemoIdRemapped = useCallback((temporaryId: string, memo: MemoDetail) => {
    setSelectedMemoId((current) => current === temporaryId ? memo.id : current);
    remapSelectedMemoId(temporaryId, memo.id);
  }, [remapSelectedMemoId]);
  const {
    refreshSyncQueueItems,
    runForcedSync,
    syncQueueItems,
  } = useMobileAutomaticSync({
    client,
    dataScope,
    onMemoIdRemapped: handleMemoIdRemapped,
    syncQueueScope,
  });
  const {
    isInitialNotebookRefreshPending,
    initialSyncError: initialMirrorSyncError,
    initialSyncProgress: initialMirrorSyncProgress,
    isInitialStatusPending: isInitialMirrorStatusPending,
    retryInitialSync,
  } = useMobileLocalMirrorSync({ client, dataScope });

  const notebooksQuery = useQuery({
    queryKey: ["mobile", "notebooks"],
    queryFn: async () => {
      if (!client) {
        throw new Error("Client is not ready");
      }

      return listLocalNotebooks(dataScope);
    },
    enabled: Boolean(client),
  });

  const notebooks = notebooksQuery.data?.notebooks ?? [];
  useEffect(() => {
    if (!startupNotebookPending || !initialStartupNotebookState) return;
    if (activeNotebookId !== ALL_NOTES_ID || selectedTag || memoView !== "notebook") {
      setStartupNotebookPending(false);
      return;
    }
    const target = getStartupNotebookTarget(initialStartupNotebookState.preference, initialStartupNotebookState.recent);
    const catalog = notebooksQuery.isSuccess && !notebooksQuery.isFetching ? notebooks : undefined;
    const resolved = resolveStartupNotebook(target, catalog);
    // A target missing from the cached list may arrive with startup sync. Wait
    // briefly, but never hold the list back on a slow network.
    if ((resolved === undefined || (target && resolved === null && isInitialNotebookRefreshPending && !startupCatalogWaitExpired)) && !notebooksQuery.isError) return;
    setActiveNotebookId(resolved ?? ALL_NOTES_ID);
    setStartupNotebookPending(false);
  }, [activeNotebookId, initialStartupNotebookState, isInitialNotebookRefreshPending,
    memoView, notebooks, notebooksQuery.isError, notebooksQuery.isFetching, notebooksQuery.isSuccess,
    selectedTag, startupCatalogWaitExpired, startupNotebookPending]);

  const activeNotebook = notebooks.find((notebook) => notebook.id === activeNotebookId) ?? null;
  useEffect(() => {
    if (notebooksQuery.isSuccess && !notebooksQuery.isFetching && activeNotebookId !== ALL_NOTES_ID && !activeNotebook) {
      setActiveNotebookId(ALL_NOTES_ID);
    }
    const recent = getRecentNotebookUpdate(memoView, selectedTag, activeNotebook);
    if (recent !== undefined) void rememberMobileNotebook(dataScope, recent);
  }, [activeNotebook, activeNotebookId, dataScope, memoView, notebooksQuery.isFetching, notebooksQuery.isSuccess, selectedTag]);

  const activeNotebookScopeIds = useMemo(
    () => (activeNotebookId === ALL_NOTES_ID || selectedTag ? [] : getNotebookScopeIds(notebooks, activeNotebookId, showDescendantNotes ?? true)),
    [activeNotebookId, notebooks, selectedTag, showDescendantNotes]
  );

  const memosQueryKey = ["mobile", "memos", memoView, activeNotebookId, memoFilterMode, memoSortMode, activeNotebookScopeIds, selectedTag, "paged-v3"] as const;
  const memosQuery = useInfiniteQuery({
    queryKey: memosQueryKey,
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      if (!client) {
        throw new Error("Client is not ready");
      }

      return listLocalMemos(dataScope, {
        notebookIds: activeNotebookScopeIds,
        filter: memoFilterMode,
        tag: memoView === "notebook" ? selectedTag ?? undefined : undefined,
        limit: 50,
        offset: pageParam,
        sort: memoSortMode,
        trash: memoView === "trash",
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ? Number(lastPage.nextCursor) : undefined,
    enabled: Boolean(client) && showDescendantNotes !== null && !startupNotebookPending,
    placeholderData: (previousData, previousQuery) =>
      previousQuery && memoQueriesShareScope("memos", previousQuery.queryKey, memosQueryKey) ? previousData : undefined,
  });

  const searchQueryKey = ["mobile", "search", memoView, debouncedSearchText, activeNotebookId, memoFilterMode, memoSortMode, activeNotebookScopeIds, selectedTag, "paged-v5"] as const;
  const searchQuery = useInfiniteQuery({
    queryKey: searchQueryKey,
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      if (!client) {
        throw new Error("Client is not ready");
      }

      return listLocalMemos(dataScope, {
        q: debouncedSearchText,
        notebookIds: activeNotebookScopeIds,
        filter: memoFilterMode,
        tag: memoView === "notebook" ? selectedTag ?? undefined : undefined,
        limit: 50,
        offset: pageParam,
        sort: memoSortMode,
        trash: memoView === "trash",
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ? Number(lastPage.nextCursor) : undefined,
    enabled: Boolean(client && debouncedSearchText.length > 0) && showDescendantNotes !== null,
    placeholderData: (previousData, previousQuery) =>
      previousQuery && memoQueriesShareScope("search", previousQuery.queryKey, searchQueryKey) ? previousData : undefined,
  });

  const memoDetailQuery = useQuery({
    queryKey: ["mobile", "memo", memoView, selectedMemoId],
    queryFn: async () => {
      if (!client || !selectedMemoId) {
        throw new Error("Memo is not selected");
      }

      const local = await getLocalMemo(dataScope, selectedMemoId);
      if (local) {
        return { memo: local };
      }
      const response = await client.getMemo(selectedMemoId, { includeDeleted: memoView === "trash" });
      await upsertLocalMemo(dataScope, response.memo);
      return response;
    },
    enabled: Boolean(client && selectedMemoId),
  });

  useEffect(() => {
    markStartup("workspace-first-commit");
    const task = InteractionManager.runAfterInteractions(() => markStartup("workspace-interactive"));
    return () => task.cancel();
  }, []);

  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (selectedMemoId) {
        setSelectedMemoId(null);
        return true;
      }
      if (selectionMode) {
        clearSelection();
        return true;
      }
      if (searchText.trim()) {
        setSearchText("");
        return true;
      }
      if (activeView !== "notes") {
        setActiveView("notes");
        if (memoView === "trash") {
          setMemoView("notebook");
          setActiveNotebookId(ALL_NOTES_ID);
        }
        return true;
      }
      if (selectedTag) {
        setSelectedTag(null);
        setMemoFilterMode("all");
        return true;
      }
      if (memoView === "trash") {
        setMemoView("notebook");
        return true;
      }
      return false;
    });
    return () => subscription.remove();
  }, [activeView, clearSelection, memoView, searchText, selectedMemoId, selectedTag, selectionMode]);

  useEffect(() => {
    if (notebooksQuery.data && memosQuery.data) {
      markStartup("workspace-data-ready");
    }
  }, [memosQuery.data, notebooksQuery.data]);

  const refresh = async () => {
    // Pull-to-refresh must push the outbox first; previously it only pulled
    // the server mirror, so pending local edits stayed stuck on "Pending sync".
    if (client) {
      await runForcedSync();
      await syncMobileLocalMirror(client, dataScope);
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["mobile", "notebooks"] }),
      queryClient.invalidateQueries({ queryKey: ["mobile", "memos"] }),
      queryClient.invalidateQueries({ queryKey: ["mobile", "search"] }),
      queryClient.invalidateQueries({ queryKey: ["mobile", "memo"] }),
      refreshSyncQueueItems(),
    ]);
  };

  const handleMemoPress = (memoId: string) => {
    if (selectionMode) {
      toggleSelectedMemo(memoId);
      return;
    }

    setImageShareFromList(false);
    setSelectedMemoId(memoId);
  };

  const showAllNotes = () => {
    setStartupNotebookPending(false);
    if (memoView === "notebook" && !selectedTag) void rememberMobileNotebook(dataScope, null);
    setActiveView("notes");
    setMemoView("notebook");
    setActiveNotebookId(ALL_NOTES_ID);
    setSelectedTag(null);
    setSearchText("");
    clearSelection();
  };

  const clearTagFilter = () => {
    setSelectedTag(null);
    setMemoFilterMode("all");
    clearSelection();
  };

  const handleMemoFilterModeChange = (nextFilterMode: MemoFilterMode) => {
    if (nextFilterMode !== "all") {
      setSelectedTag(null);
    }
    setMemoFilterMode(nextFilterMode);
  };

  const showTrash = () => {
    setMemoView("trash");
    setActiveNotebookId(ALL_NOTES_ID);
    setSelectedTag(null);
    setSearchText("");
    clearSelection();
  };

  const openSettings = () => {
    setSearchText("");
    setActiveView("settings");
  };

  const closeSettings = () => {
    setActiveView("notes");
    if (memoView === "trash") {
      setMemoView("notebook");
      setActiveNotebookId(ALL_NOTES_ID);
    }
  };

  const closeDetail = () => {
    setSelectedMemoId(null);
    setImageShareFromList(false);
  };

  const closeRichEditor = () => {
    const memoId = richEditingSession?.memo.id ?? null;
    setRichEditingSession(null);
    setSelectedMemoId(null);
    if (memoId) {
      memoDraftPrefetchRef.current.delete(memoId);
      void loadMemoDraft(memoId);
    }
  };

  const loadMemoDraft = useCallback((memoId: string) => {
    const cached = memoDraftPrefetchRef.current.get(memoId);
    if (cached) {
      return cached;
    }
    const pending = readMobileMemoDraft(memoId).then((draft) => {
      memoDraftValueRef.current.set(memoId, draft);
      return draft;
    });
    memoDraftPrefetchRef.current.set(memoId, pending);
    return pending;
  }, []);

  const openRichEditor = useCallback((
    memo: MemoDetail,
    initialFocus: "body" | "title" = "body",
    initialBodyTargetJson: string | null = null,
  ) => {
    if (hasDiagramDocumentMarker(memo.contentMarkdown)) {
      Alert.alert(
        getMobileCatalog(resolvedLocale).mobile.workspace.diagramReadOnly,
        getMobileCatalog(resolvedLocale).mobile.workspace.diagramReadOnlyHint
      );
      return;
    }
    // Keep the detail DomWebView mounted and switch it in place. Remounting the
    // editor costs ~1s, and waiting on a network refresh made tap-to-edit feel like 2-3s.
    beginEditorStartup();
    const open = (draft: MobileMemoDraft | null) => {
      memoDraftPrefetchRef.current.delete(memo.id);
      setRichEditingSession({ draft, initialFocus, initialBodyTargetJson, memo });
    };
    if (memoDraftValueRef.current.has(memo.id)) {
      open(memoDraftValueRef.current.get(memo.id) ?? null);
      return;
    }
    void loadMemoDraft(memo.id).then(open);
  }, [loadMemoDraft, resolvedLocale]);

  const memos = useMemo(() => memosQuery.data?.pages.flatMap((page) => page.memos) ?? [], [memosQuery.data]);
  const searchResults = useMemo(() => searchQuery.data?.pages.flatMap((page) => page.memos) ?? [], [searchQuery.data]);
  const searchActive = searchText.trim().length > 0;
  const visibleMemos = searchActive ? searchResults : memos;
  const selectedMemo = memoDetailQuery.data?.memo ?? null;
  const selectedMemoSyncItem = selectedMemo
    ? syncQueueItems.find((item) => item.memoId === selectedMemo.id) ?? null
    : null;
  const selectedMemoSyncStatus = selectedMemoSyncItem?.status ?? null;
  const selectedMemoSyncError = toMobileSyncErrorSourceText(selectedMemoSyncItem?.lastError ?? null);
  const isRefreshing = notebooksQuery.isFetching || memosQuery.isFetching || searchQuery.isFetching || memoDetailQuery.isFetching;
  const selectedMemoIdList = Array.from(selectedMemoIds);
  const selectedMemos = visibleMemos.filter((memo) => selectedMemoIds.has(memo.id));
  const canToggleVisibleSelection = visibleMemos.length > 0;
  const allVisibleMemosSelected = canToggleVisibleSelection && visibleMemos.every((memo) => selectedMemoIds.has(memo.id));
  const nextSelectionPinValue = selectedMemos.some((memo) => !memo.isPinned);
  const defaultMemoNotebookId = notebooks.find(
    (notebook) => notebook.id === "nb_inbox" || notebook.slug === "inbox"
  )?.id ?? "";
  const createMemoNotebookId =
    activeNotebookId !== ALL_NOTES_ID && notebooks.some((notebook) => notebook.id === activeNotebookId)
      ? activeNotebookId
      : defaultMemoNotebookId;
  const canCreateMemo = memoView !== "trash" && Boolean(createMemoNotebookId);
  const openCreateMemo = useCallback((seed: MobileCreateMemoSeed | null = null, options: { voiceMemo?: boolean } = {}) => {
    beginEditorStartup();
    setCreateWithVoiceMemo(Boolean(options.voiceMemo));
    // Drop detail / selection so no other DomWebView stays mounted under the editor.
    // Multiple WebViews make Android IME attach to the wrong (often read-only) view.
    setSelectedMemoId(null);
    clearSelection();
    setIncomingClipDraft(null);
    setIncomingShareImages([]);
    setCreateSeed(seed);
    setCreateOpen(true);
  }, [clearSelection]);

  const openCreateFromTemplate = useCallback(() => {
    if (!canCreateMemo) {
      return;
    }
    setSelectedMemoId(null);
    setTemplatePickerOpen(true);
  }, [canCreateMemo]);

  const openIncomingClipDraft = useCallback((draft: MobileWebClipDraft) => {
    beginEditorStartup();
    setSelectedMemoId(null);
    setCreateSeed(null);
    setCreateWithVoiceMemo(false);
    setIncomingClipDraft(draft);
    setActiveView("notes");
    setMemoView("notebook");
    setCreateOpen(true);
  }, []);

  const finishIncomingShare = useCallback(() => {
    setIncomingClipCaptureUrl(null);
    setIsImportingShare(false);
    onIncomingShareHandledRef.current?.();
  }, []);

  const handleRenderedClipCaptured = useCallback((page: MobileRenderedWebPage) => {
    if (!incomingClipCaptureUrl) return;
    openIncomingClipDraft(
      buildMobileWebClipDraftFromRenderedPage(incomingClipCaptureUrl, page, { locale: resolvedLocale }),
    );
    finishIncomingShare();
  }, [finishIncomingShare, incomingClipCaptureUrl, openIncomingClipDraft, resolvedLocale]);

  const handleRenderedClipFailed = useCallback((message: string) => {
    const sourceUrl = incomingClipCaptureUrl;
    if (!sourceUrl) return;
    setIncomingClipCaptureUrl(null);
    void buildMobileWebClipDraft(sourceUrl, { locale: resolvedLocale })
      .then((draft) => {
        openIncomingClipDraft(draft);
        Alert.alert(
          "Article extraction failed",
          `${translate(message)} ${translate("The article link was kept. Share it again later to retry.")}`,
        );
      })
      .finally(finishIncomingShare);
  }, [finishIncomingShare, incomingClipCaptureUrl, openIncomingClipDraft, resolvedLocale, translate]);

  useEffect(() => {
    if (incomingShareIsResolving) {
      return;
    }

    if (incomingShareError && incomingSharePayloads.length === 0) {
      if (processedShareUrlRef.current !== "invalid-share-resolution") {
        processedShareUrlRef.current = "invalid-share-resolution";
        Alert.alert(translate("Could not read the shared content"), translate("Share it again and retry."));
        onIncomingShareHandledRef.current?.();
      }
      return;
    }

    if (incomingShareError && sharedImages.some((image) => !image.uri.startsWith("file:"))) {
      if (processedShareUrlRef.current !== "invalid-binary-share") {
        processedShareUrlRef.current = "invalid-binary-share";
        Alert.alert(translate("Could not read the shared image"), translate("Share it again and retry."));
        onIncomingShareHandledRef.current?.();
      }
      return;
    }

    // A second external share must not replace props on the mounted create
    // editor: its document and upload target belong to the previous note.
    // Keep the new payload pending until that editor has saved and unmounted.
    const pendingShareKey = sharedImages.length > 0
      ? `images:${sharedImages.map((image) => image.uri).join("|")}`
      : incomingShareUrl;
    if (createOpen && pendingShareKey && processedShareUrlRef.current !== pendingShareKey && notebooks.length > 0) {
      setFinishCreateForIncomingShare(true);
      return;
    }

    if (sharedImages.length > 0) {
      const shareKey = `images:${sharedImages.map((image) => image.uri).join("|")}`;
      if (processedShareUrlRef.current === shareKey) {
        return;
      }
      if (notebooks.length === 0) {
        if (notebooksQuery.isSuccess) {
          processedShareUrlRef.current = shareKey;
          Alert.alert("Unable to save images", "Create a notebook in RTNote first.");
          onIncomingShareHandledRef.current?.();
        }
        return;
      }

      processedShareUrlRef.current = shareKey;
      beginEditorStartup();
      setSelectedMemoId(null);
      setIncomingClipDraft(null);
      setIncomingShareImages(sharedImages);
      setCreateSeed({
        contentMarkdown: "",
        tagsText: "",
        title: translate(sharedImages.length === 1 ? "Shared image" : `Shared images (${sharedImages.length})`),
      });
      setActiveView("notes");
      setMemoView("notebook");
      setCreateOpen(true);
      onIncomingShareHandledRef.current?.();
      return;
    }

    const sourceUrl = incomingShareUrl;
    if (!sourceUrl) {
      if (incomingSharePayloads.length > 0 && processedShareUrlRef.current !== "invalid-share") {
        processedShareUrlRef.current = "invalid-share";
        Alert.alert(
          "Could not read the shared content",
          incomingShareError?.message || "The shared content has no recognizable web link or image.",
        );
        onIncomingShareHandledRef.current?.();
        return;
      }
      processedShareUrlRef.current = null;
      return;
    }
    if (processedShareUrlRef.current === sourceUrl) {
      return;
    }
    if (notebooks.length === 0) {
      if (notebooksQuery.isSuccess) {
        processedShareUrlRef.current = sourceUrl;
        Alert.alert("Unable to save clip", "Create a notebook in RTNote first.");
        onIncomingShareHandledRef.current?.();
      }
      return;
    }

    // Payload resolution and notebook refreshes rerun this effect. They must not
    // cancel an accepted clip or skip its cleanup just because its URL is unchanged.
    const task = {};
    incomingShareTaskRef.current = task;
    const isActive = () => incomingShareTaskRef.current === task;
    processedShareUrlRef.current = sourceUrl;
    setIsImportingShare(true);
    if (isWeChatArticleUrl(sourceUrl)) {
      setIncomingClipCaptureUrl(sourceUrl);
      return;
    }
    void buildMobileWebClipDraft(sourceUrl, { locale: resolvedLocale })
      .then((draft) => {
        if (!isActive()) {
          return;
        }
        openIncomingClipDraft(draft);
      })
      .catch(() => {
        if (isActive()) {
          Alert.alert("Could not clip the page", "Could not read the shared page. Try again later.");
        }
      })
      .finally(() => {
        if (isActive()) {
          incomingShareTaskRef.current = null;
          setIsImportingShare(false);
          onIncomingShareHandledRef.current?.();
        }
      });
  }, [
    createOpen,
    incomingShareError,
    incomingShareIsResolving,
    incomingSharePayloads.length,
    incomingShareUrl,
    notebooks.length,
    notebooksQuery.isSuccess,
    openIncomingClipDraft,
    resolvedLocale,
    sharedImages,
    translate,
  ]);

  useEffect(() => {
    if (selectedMemo && !selectedMemo.isDeleted) {
      void loadMemoDraft(selectedMemo.id);
    }
  }, [loadMemoDraft, selectedMemo]);

  useEffect(() => {
    clearSelection();
  }, [activeNotebookId, clearSelection, memoFilterMode, memoSortMode, memoView, selectedTag]);

  useEffect(() => {
    let mounted = true;

    refreshSyncQueueItems().then((items) => {
      if (!mounted) {
        return;
      }

      for (const item of items) {
        const cachedMemo = findCachedMemoDetail(queryClient, item.memoId);
        if (cachedMemo) {
          const optimisticMemo = createOptimisticMemo(cachedMemo, item.payload);
          applyOptimisticMemoToCache(queryClient, cachedMemo, { ...optimisticMemo, updatedAt: item.updatedAt });
        }
      }
    });

    return () => {
      mounted = false;
    };
  }, [queryClient, refreshSyncQueueItems]);

  useEffect(() => {
    let mounted = true;

    readMobileImageCompressionEnabled().then((enabled) => {
      if (mounted) {
        setImageCompressionEnabled(enabled);
      }
    });
    readMobileVoiceMemoMaxDuration().then((minutes) => {
      if (mounted) {
        setVoiceMemoMaxDuration(minutes);
      }
    });
    readMobileShowDescendantNotes().then((enabled) => {
      if (mounted) {
        setShowDescendantNotes(enabled);
      }
    });
    readMobileTapBodyToEdit().then((enabled) => {
      if (mounted) {
        setTapBodyToEditEnabled(enabled);
      }
    });

    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    let mounted = true;

    readMobileMemoListDensity().then((density) => {
      if (mounted) {
        setMemoListDensity(density);
      }
    });

    return () => {
      mounted = false;
    };
  }, []);

  const handleMemoListDensityChange = (density: MobileMemoListDensity) => {
    setMemoListDensity(density);
    void writeMobileMemoListDensity(density);
  };

  const handleLocalePreferenceChange = (locale: MobileLocaleMode) => {
    setLocalePreference(locale);
  };

  const handleImageCompressionChange = (enabled: boolean) => {
    setImageCompressionEnabled(enabled);
    void writeMobileImageCompressionEnabled(enabled);
  };

  const handleVoiceMemoMaxDurationChange = (minutes: VoiceMemoMaxDurationMinutes) => {
    setVoiceMemoMaxDuration(minutes);
    void writeMobileVoiceMemoMaxDuration(minutes);
  };

  const handleShowDescendantNotesChange = async (enabled: boolean) => {
    const result = await saveMobileShowDescendantNotes(enabled);
    setShowDescendantNotes(result.value);
    setShowDescendantNotesSaveFailed(!result.saved);
  };

  const handleTapBodyToEditChange = (enabled: boolean) => {
    setTapBodyToEditEnabled(enabled);
    void writeMobileTapBodyToEdit(enabled).catch(() => undefined);
  };

  const optimisticallyRemoveMemoIds = async (memoIds: string[]): Promise<MobileMemoListCacheSnapshot> => {
    const queryKeys: QueryKey[] = [
      ["mobile", "memos"],
      ["mobile", "search"],
    ];
    await Promise.all(queryKeys.map((queryKey) => queryClient.cancelQueries({ queryKey })));
    const snapshot = queryKeys.flatMap((queryKey) =>
      queryClient.getQueriesData<InfiniteData<ListMemosResponse>>({ queryKey })
    );
    const memoIdSet = new Set(memoIds);
    for (const queryKey of queryKeys) {
      queryClient.setQueriesData<InfiniteData<ListMemosResponse>>({ queryKey }, (current) =>
        removeMobileMemosFromListCache(current, memoIdSet)
      );
    }
    return snapshot;
  };

  const restoreMemoListCache = (snapshot: MobileMemoListCacheSnapshot | undefined) => {
    for (const [queryKey, data] of snapshot ?? []) {
      queryClient.setQueryData(queryKey, data);
    }
  };

  const invalidateWorkspace = async () => {
    if (client) {
      await syncMobileLocalMirror(client, dataScope);
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["mobile", "notebooks"] }),
      queryClient.invalidateQueries({ queryKey: ["mobile", "memos"] }),
      queryClient.invalidateQueries({ queryKey: ["mobile", "search"] }),
      queryClient.invalidateQueries({ queryKey: ["mobile", "memo"] }),
    ]);
  };

  const updateMemoMutation = useMutation({
    mutationFn: async ({ memo, payload }: { memo: MemoDetail; payload: MobileMemoUpdatePayload }) => {
      if (!client) {
        throw new Error("Client is not ready");
      }

      const editSessionResponse = payload.contentMarkdown !== undefined
        ? await client.createMemoEditSession(memo.id)
        : null;
      const response = await client.updateMemo(memo.id, {
        expectedRevision: memo.revision,
        ...(editSessionResponse
          ? {
              expectedContentHash: memo.contentHash,
              editSessionId: editSessionResponse.editSession.id,
            }
          : {}),
        ...payload,
      });

      return response.memo;
    },
    onSuccess: async (memo) => {
      await invalidateWorkspace();
      queryClient.setQueryData(["mobile", "memo", memoView, memo.id], { memo });
    },
  });

  const localUpdateMemoMutation = useMutation({
    // Saves in the foreground go to the server first. `localOnly` stores the
    // edit on the device without waiting for the network.
    mutationFn: async ({ localOnly, memo, payload }: { localOnly?: boolean; memo: MemoDetail; payload: MobileMemoUpdatePayload }) => {
      const savedMemo = await saveMobileMemo({
        client,
        localOnly,
        memo,
        mirror: createMobileMemoMirror(dataScope),
        payload,
        syncQueueScope,
      });
      await refreshSyncQueueItems();
      return savedMemo;
    },
    onSuccess: async (memo, variables) => {
      applyOptimisticMemoToCache(queryClient, variables.memo, memo);
      void runForcedSync();
    },
  });

  const deleteMemoMutation = useMutation({
    onMutate: async ({ memo }) => {
      const cacheSnapshot = await optimisticallyRemoveMemoIds([memo.id]);
      const reopenMemoId = selectedMemoId === memo.id ? memo.id : null;
      setSelectedMemoId(null);
      return { cacheSnapshot, reopenMemoId };
    },
    mutationFn: async ({ memo, permanent }: { memo: MemoDetail; permanent: boolean }) => {
      await deleteMobileMemos({
        client,
        dataScope,
        syncQueueScope,
        memoIds: [memo.id],
        permanent,
      });
      await refreshSyncQueueItems();
      return { memo, permanent };
    },
    onSuccess: async () => {
      await invalidateWorkspace();
      setRichEditingSession(null);
      setSelectedMemoId(null);
    },
    onError: (error, _variables, context) => {
      restoreMemoListCache(context?.cacheSnapshot);
      if (context?.reopenMemoId) {
        setSelectedMemoId(context.reopenMemoId);
      }
      Alert.alert("Could not delete", error instanceof Error ? error.message : "Check your network and try again");
    },
  });

  const restoreMemoMutation = useMutation({
    mutationFn: async (memo: MemoDetail) => {
      if (!client) {
        throw new Error("Client is not ready");
      }

      const response = await client.restoreMemo(memo.id);
      return response.memo;
    },
    onSuccess: async (memo) => {
      await invalidateWorkspace();
      setMemoView("notebook");
      setSelectedMemoId(memo.id);
    },
  });

  const shareMemoMutation = useMutation({
    mutationFn: async (memo: Pick<MemoSummary, "id" | "title">) => {
      if (!client || !session) {
        throw new Error("Client is not ready");
      }

      const response = await client.createMemoShare(memo.id);
      const shareUrl = `${session.baseUrl.replace(/\/+$/, "")}/share/${encodeURIComponent(response.share.token)}`;
      const shareTitle = localizeUntitledMemoTitle(memo.title, resolvedLocale);
      await NativeShare.share({
        message: `${shareTitle}\n${shareUrl}`,
        title: shareTitle,
        url: shareUrl,
      });
    },
    onError: () => {
      Alert.alert("Could not share", "Could not create a share link. Check your connection and try again.");
    },
  });

  const moveMemosMutation = useMutation({
    mutationFn: async ({ memoIds, notebookId }: { memoIds: string[]; notebookId: string }) => {
      if (!client) {
        throw new Error("Client is not ready");
      }

      return client.moveMemos({ memoIds, notebookId });
    },
    onSuccess: async () => {
      await invalidateWorkspace();
      clearSelection();
    },
  });

  const pinMemosMutation = useMutation({
    mutationFn: async ({ memoIds, isPinned }: { memoIds: string[]; isPinned: boolean }) => {
      if (!client) {
        throw new Error("Client is not ready");
      }

      await Promise.all(memoIds.map((memoId) => client.updateMemo(memoId, { isPinned })));
      return { ok: true };
    },
    onSuccess: async () => {
      await invalidateWorkspace();
      clearSelection();
    },
  });

  const deleteMemosMutation = useMutation({
    onMutate: async ({ memoIds }) => {
      const cacheSnapshot = await optimisticallyRemoveMemoIds(memoIds);
      const previousSelectionMode = selectionMode;
      const previousSelectedMemoIds = new Set(selectedMemoIds);
      clearSelection();
      return { cacheSnapshot, previousSelectionMode, previousSelectedMemoIds };
    },
    mutationFn: async ({ memoIds, permanent }: { memoIds: string[]; permanent: boolean }) => {
      const result = await deleteMobileMemos({
        client,
        dataScope,
        syncQueueScope,
        memoIds,
        permanent,
      });
      await refreshSyncQueueItems();
      return result;
    },
    onSuccess: async () => {
      await invalidateWorkspace();
      clearSelection();
    },
    onError: (error, _variables, context) => {
      restoreMemoListCache(context?.cacheSnapshot);
      restoreSelection(
        context?.previousSelectionMode ?? false,
        context?.previousSelectedMemoIds ?? new Set(),
      );
      Alert.alert("Could not delete", error instanceof Error ? error.message : "Check your network and try again");
    },
  });

  const handleDeleteMemo = (memo: MemoDetail) => {
    const permanent = memoView === "trash" || memo.isDeleted;
    if (!permanent) {
      deleteMemoMutation.mutate({ memo, permanent: false });
      return;
    }
    Alert.alert("Delete note permanently", "This action cannot be undone.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete permanently",
        style: "destructive",
        onPress: () => deleteMemoMutation.mutate({ memo, permanent: true }),
      },
    ]);
  };

  const handleRenameResource = async (memo: MemoDetail, target: MobileResourceTarget, filename: string) => {
    if (!client) throw new Error("Cannot reach the instance right now. Try again later.");
    const { resource } = await client.renameResource(target.resourceId, filename);
    const contentJson = renameMobileResourceInDoc(
      memo.contentJson,
      target,
      resource.filename || filename,
      ATTACHMENT_TEXT_PREFIX
    );
    await localUpdateMemoMutation.mutateAsync({
      memo,
      payload: getMobileResourceUpdatePayload(contentJson),
    });
  };

  const handleDeleteResource = async (memo: MemoDetail, target: MobileResourceTarget) => {
    if (!client) throw new Error("Cannot reach the instance right now. Try again later.");
    await client.deleteResource(target.resourceId);
    const contentJson = deleteMobileResourceFromDoc(memo.contentJson, target);
    await localUpdateMemoMutation.mutateAsync({
      memo,
      payload: getMobileResourceUpdatePayload(contentJson),
    });
  };

  const handleCopyConflictDraft = useCallback(async (memo: MemoDetail) => {
    try {
      const text = await getMobileConflictDraftClipboardText(syncQueueScope, memo.id);
      if (!text?.trim()) {
        Alert.alert("Copy failed", "There is no local draft to copy.");
        return;
      }
      await Clipboard.setStringAsync(text);
      Alert.alert("Copied", "Local draft copied to the clipboard.");
    } catch (error) {
      Alert.alert("Copy failed", error instanceof Error ? error.message : "Please try again");
    }
  }, [syncQueueScope]);

  const handleAdoptCloudVersion = useCallback(async (memo: MemoDetail) => {
    if (!client) {
      return;
    }

    try {
      const remoteMemo = await discardMobileMemoConflict(client, syncQueueScope, memo.id);
      await Promise.all([
        clearMobileMemoDraft(memo.id),
        upsertLocalMemo(dataScope, remoteMemo),
      ]);
      queryClient.setQueryData(["mobile", "memo", "notebook", memo.id], { memo: remoteMemo });
      queryClient.setQueryData(["mobile", "memo", "trash", memo.id], { memo: remoteMemo });
      await Promise.all([
        refreshSyncQueueItems(),
        queryClient.invalidateQueries({ queryKey: ["mobile", "memos"] }),
        queryClient.invalidateQueries({ queryKey: ["mobile", "search"] }),
        queryClient.invalidateQueries({ queryKey: ["mobile", "memo", "notebook", memo.id] }),
        queryClient.invalidateQueries({ queryKey: ["mobile", "memo", "trash", memo.id] }),
      ]);
    } catch (error) {
      Alert.alert("Could not use the cloud version", error instanceof Error ? error.message : "Check your network and try again");
    }
  }, [client, dataScope, queryClient, refreshSyncQueueItems, syncQueueScope]);

  const handleMemoSyncConflict = useCallback((memo: MemoDetail) => {
    Alert.alert(
      "Sync conflict",
      "The cloud note was updated in another tab, on another device, or while you were offline. Copy your local draft, then use the cloud version before editing again.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Copy local draft",
          onPress: () => {
            void handleCopyConflictDraft(memo);
          },
        },
        { text: "View history", onPress: () => setRevisionMemo(memo) },
        {
          text: "Use cloud and reload",
          style: "destructive",
          onPress: () => {
            void handleAdoptCloudVersion(memo);
          },
        },
      ]
    );
  }, [handleAdoptCloudVersion, handleCopyConflictDraft]);

  const handleDeleteSelection = () => {
    const permanent = memoView === "trash";
    if (!permanent) {
      deleteMemosMutation.mutate({ memoIds: selectedMemoIdList, permanent: false });
      return;
    }
    Alert.alert(`Delete ${selectedMemoIdList.length} notes permanently`, "This action cannot be undone.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete permanently",
        style: "destructive",
        onPress: () => deleteMemosMutation.mutate({ memoIds: selectedMemoIdList, permanent: true }),
      },
    ]);
  };

  // Full-tree create — never stack a second DomWebView inside an RN Modal over
  // list/detail WebViews; that breaks Android soft-input attachment.
  // Existing-note edits stay on the detail viewer and switch it in place.
  if (createOpen) {
    return (
      <CreateMemoModal
        baseUrl={session?.baseUrl ?? ""}
        client={client}
        dataScope={dataScope}
        defaultNotebookId={createMemoNotebookId}
        finishForIncomingShare={finishCreateForIncomingShare}
        imageCompressionEnabled={imageCompressionEnabled}
        initialDraft={incomingClipDraft ?? createSeed}
        initialSharedImages={incomingShareImages}
        notebooks={notebooks}
        onCreated={() => {
          setFinishCreateForIncomingShare(false);
          setCreateOpen(false);
          setCreateWithVoiceMemo(false);
          setIncomingClipDraft(null);
          setIncomingShareImages([]);
          setCreateSeed(null);
          setActiveView("notes");
          setMemoView("notebook");
          setSelectedMemoId(null);
        }}
        onDismiss={() => {
          setFinishCreateForIncomingShare(false);
          setCreateOpen(false);
          setCreateWithVoiceMemo(false);
          setIncomingClipDraft(null);
          setIncomingShareImages([]);
          setCreateSeed(null);
        }}
        onQueued={runForcedSync}
        startWithVoiceMemo={createWithVoiceMemo}
        syncQueueScope={syncQueueScope}
      />
    );
  }

  return (
    <SafeAreaView edges={["top", "left", "right"]} style={styles.safeArea}>

      {activeView === "notes" ? (
        <NotesView
          activeNotebook={activeNotebook}
          showDescendantNotes={showDescendantNotes ?? true}
          initialSyncProgress={initialMirrorSyncProgress}
          isLoading={startupNotebookPending || notebooksQuery.isLoading || (searchActive ? searchQuery.isLoading : memosQuery.isLoading) || (isInitialMirrorStatusPending && visibleMemos.length === 0)}
          isLoadingMore={searchActive ? searchQuery.isFetchingNextPage : memosQuery.isFetchingNextPage}
          isRefreshing={isRefreshing}
          memoFilterMode={memoFilterMode}
          memoListDensity={memoListDensity}
          memoSortMode={memoSortMode}
          memoView={memoView}
          memos={visibleMemos}
          notebooks={notebooks}
          onCreate={() => openCreateMemo()}
          onCreateFromTemplate={canCreateMemo ? openCreateFromTemplate : undefined}
          onClearTag={clearTagFilter}
          onClearSelection={clearSelection}
          onFilterModeChange={handleMemoFilterModeChange}
          onOpenActions={() => setNotesActionsOpen(true)}
          onOpenTagFilter={() => setTagFilterPickerOpen(true)}
          onOpenNotebookPicker={() => setNotebookPickerOpen(true)}
          onMemoPress={handleMemoPress}
          onMemoLongPress={(memo) => {
            Vibration.vibrate(8);
            selectSingleMemo(memo.id);
          }}
          onLoadMore={() => {
            const query = searchActive ? searchQuery : memosQuery;
            if (query.hasNextPage && !query.isFetchingNextPage) {
              void query.fetchNextPage();
            }
          }}
          onRefresh={refresh}
          onSearchTextChange={(value) => {
            setSearchText(value);
            clearSelection();
          }}
          onSetMemoView={(nextMemoView) => nextMemoView === "trash" ? showTrash() : showAllNotes()}
          searchText={searchText}
          selectedTag={selectedTag}
          totalMemoCount={searchActive
            ? searchQuery.data?.pages[0]?.totalCount ?? searchResults.length
            : memosQuery.data?.pages[0]?.totalCount ?? memos.length}
          selectionMode={selectionMode}
          selectedMemoIds={selectedMemoIds}
          error={initialMirrorSyncError ?? notebooksQuery.error ?? (searchActive ? searchQuery.error : memosQuery.error)}
          isError={Boolean(initialMirrorSyncError) || notebooksQuery.isError || (searchActive ? searchQuery.isError : memosQuery.isError)}
          onRetry={retryInitialSync}
        />
      ) : null}

      {activeView === "settings" ? (
        <SettingsView
          currentUser={session?.user ?? null}
          onClose={closeSettings}
          localePreference={localePreference}
          onLocalePreferenceChange={handleLocalePreferenceChange}
          imageCompressionEnabled={imageCompressionEnabled}
          onImageCompressionChange={handleImageCompressionChange}
          showDescendantNotes={showDescendantNotes ?? true}
          showDescendantNotesSaveFailed={showDescendantNotesSaveFailed}
          onShowDescendantNotesChange={(enabled) => void handleShowDescendantNotesChange(enabled)}
          startupNotebook={{
            preference: startupNotebookPreference,
            notebooks: notebooksQuery.data?.notebooks,
            onChange: (preference) => void updateStartupNotebookPreference(preference),
            saveFailed: startupNotebookSaveFailed,
            saving: startupNotebookSaving,
          }}
          tapBodyToEditEnabled={tapBodyToEditEnabled}
          onTapBodyToEditChange={handleTapBodyToEditChange}
          onSignOut={signOut}
          onVoiceMemoMaxDurationChange={handleVoiceMemoMaxDurationChange}
          voiceMemoMaxDuration={voiceMemoMaxDuration}
        />
      ) : null}

      <MemoDetailModal
        editingSession={richEditingSession}
        imageCompressionEnabled={imageCompressionEnabled}
        imageShareFromList={imageShareFromList}
        initialSearchQuery={selectedMemoId ? searchText.trim() : ""}
        isDeleting={deleteMemoMutation.isPending}
        isLoading={memoDetailQuery.isLoading}
        isRestoring={restoreMemoMutation.isPending}
        isSaving={updateMemoMutation.isPending || localUpdateMemoMutation.isPending}
        isSharing={shareMemoMutation.isPending}
        memo={selectedMemo}
        notebookName={notebooks.find((notebook) => notebook.id === selectedMemo?.notebookId)?.name ?? localizeMissingNotebookName(resolvedLocale)}
        notebooks={notebooks}
        onClose={closeDetail}
        onCloseEditor={closeRichEditor}
        onDelete={handleDeleteMemo}
        onDeleteResource={handleDeleteResource}
        onRichEdit={openRichEditor}
        onOpenRevisions={setRevisionMemo}
        onRenameResource={handleRenameResource}
        onAdoptCloudVersion={(memo) => void handleAdoptCloudVersion(memo)}
        onCopyLocalDraft={(memo) => void handleCopyConflictDraft(memo)}
        onResolveSyncConflict={handleMemoSyncConflict}
        onRetrySync={() => {
          void runForcedSync();
        }}
        onRestore={(memo) => restoreMemoMutation.mutate(memo)}
        onShare={(memo) => shareMemoMutation.mutate(memo)}
        syncError={selectedMemoSyncError}
        syncStatus={selectedMemoSyncStatus}
        tapBodyToEditEnabled={tapBodyToEditEnabled}
        updateMutation={localUpdateMemoMutation}
        visible={Boolean(selectedMemoId)}
      />

      {notebookPickerOpen ? <NotebookPickerModal
        activeNotebookId={activeNotebookId}
        notebooks={notebooks}
        onClose={() => setNotebookPickerOpen(false)}
        onCreate={async (name, parentId) => {
          if (!client) {
            throw new Error("Connection is not ready");
          }
          const { notebook } = await client.createNotebook({ name, parentId });
          queryClient.setQueryData<{ notebooks: Notebook[] }>(["mobile", "notebooks"], (current) => ({
            notebooks: [...(current?.notebooks ?? []).filter((item) => item.id !== notebook.id), notebook],
          }));
          try {
            await upsertLocalNotebook(dataScope, notebook);
            void queryClient.invalidateQueries({ queryKey: ["mobile", "notebooks"] });
          } catch {
            Alert.alert("Notebook created", "The local cache could not update. Syncing again now.", [{ text: "OK" }]);
            void syncMobileLocalMirror(client, dataScope)
              .then(() => queryClient.invalidateQueries({ queryKey: ["mobile", "notebooks"] }))
              .catch(() => undefined);
          }
          return notebook.id;
        }}
        onSelect={(notebookId) => {
          setStartupNotebookPending(false);
          if (notebookId === ALL_NOTES_ID && memoView === "notebook") void rememberMobileNotebook(dataScope, null);
          setSelectedTag(null);
          setActiveNotebookId(notebookId);
          setNotebookPickerOpen(false);
        }}
        visible
      /> : null}

      {tagFilterPickerOpen ? <TagPickerModal
        allowCreate={false}
        dataScope={dataScope}
        description="Choose a tag to view only notes with that tag"
        maxSelections={1}
        onChange={(tags) => {
          setSelectedTag(tags[0] ?? null);
          setMemoFilterMode("all");
          setMemoView("notebook");
          setActiveNotebookId(ALL_NOTES_ID);
          setSearchText("");
          clearSelection();
          setTagFilterPickerOpen(false);
        }}
        onClose={() => setTagFilterPickerOpen(false)}
        selectedTags={selectedTag ? [selectedTag] : []}
        title="Filter by tag"
        visible
      /> : null}

      {revisionMemo ? <RevisionHistoryModal
        memo={revisionMemo}
        onClose={() => setRevisionMemo(null)}
        onRestored={async (memo) => {
          const queuedItems = (await listMobileSyncQueueItems(syncQueueScope))
            .filter((item) => item.memoId === memo.id);
          await Promise.all([
            ...queuedItems.map((item) => deleteMobileSyncQueueItem(syncQueueScope, item.id)),
            clearMobileMemoDraft(memo.id),
            upsertLocalMemo(dataScope, memo),
          ]);
          queryClient.setQueryData(["mobile", "memo", "notebook", memo.id], { memo });
          queryClient.setQueryData(["mobile", "memo", "trash", memo.id], { memo });
          await refreshSyncQueueItems();
          setRevisionMemo(null);
          setSelectedMemoId(memo.id);
        }}
      /> : null}

      <MobileCreateChoiceModal
        bottomOffset={58 + safeAreaInsets.bottom}
        canCreate={canCreateMemo}
        onBlank={() => openCreateMemo()}
        onClose={() => setCreateChoiceOpen(false)}
        onTemplate={openCreateFromTemplate}
        onVoiceMemo={() => openCreateMemo(null, { voiceMemo: true })}
        visible={createChoiceOpen}
      />

      <MobileTemplatePickerModal
        bottomOffset={58 + safeAreaInsets.bottom}
        client={client}
        onClose={() => setTemplatePickerOpen(false)}
        onSelect={(seed) => openCreateMemo(seed)}
        visible={templatePickerOpen}
      />

      <Modal animationType="fade" statusBarTranslucent transparent visible={isImportingShare}>
        <View style={styles.shareImportBackdrop}>
          <View style={styles.shareImportCard}>
            <ActivityIndicator color="#059669" size="large" />
            <Text style={styles.shareImportTitle}>Clipping article</Text>
            <Text style={styles.shareImportDescription}>Extracting the title, body, and image links…</Text>
          </View>
          {incomingClipCaptureUrl ? (
            <MobileWebClipCapture
              onCaptured={handleRenderedClipCaptured}
              onFailed={handleRenderedClipFailed}
              url={incomingClipCaptureUrl}
            />
          ) : null}
        </View>
      </Modal>

      {selectionMoveOpen ? <MoveSelectionModal
        bottomOffset={58 + safeAreaInsets.bottom}
        isMoving={moveMemosMutation.isPending}
        notebooks={notebooks}
        onClose={() => setSelectionMoveOpen(false)}
        onMove={(notebookId) => moveMemosMutation.mutate({ memoIds: selectedMemoIdList, notebookId })}
        selectedCount={selectedMemoIds.size}
        selectedNotebookId={activeNotebookId === ALL_NOTES_ID ? flattenNotebooks(notebooks)[0]?.notebook.id ?? "" : activeNotebookId}
        visible
      /> : null}

      {notesActionsOpen ? <NotesActionsModal
        bottomOffset={52 + safeAreaInsets.bottom}
        canEnterSelection={visibleMemos.length > 0}
        memoListDensity={memoListDensity}
        memoSortMode={memoSortMode}
        listDescription={`${searchActive ? searchQuery.data?.pages[0]?.totalCount ?? searchResults.length : memosQuery.data?.pages[0]?.totalCount ?? memos.length} notes`}
        listTitle={memoView === "trash" ? "Trash" : selectedTag ? `#${selectedTag}` : activeNotebook?.name ?? "All notes"}
        onClose={() => setNotesActionsOpen(false)}
        onEnterSelection={() => {
          setNotesActionsOpen(false);
          enterSelectionMode();
        }}
        onMemoListDensityChange={handleMemoListDensityChange}
        onOpenTagFilter={() => {
          setNotesActionsOpen(false);
          setTagFilterPickerOpen(true);
        }}
        onSortModeChange={setMemoSortMode}
        selectionMode={selectionMode}
        visible
      /> : null}

      {selectionMoreOpen ? <SelectionMoreModal
        bottomOffset={58 + safeAreaInsets.bottom}
        canPin={memoView !== "trash" && selectedMemoIds.size > 0 && !pinMemosMutation.isPending}
        canShare={memoView !== "trash" && selectedMemoIds.size === 1 && selectedMemos.length === 1 && !selectedMemos[0]?.isDeleted && !shareMemoMutation.isPending}
        canToggleVisibleSelection={canToggleVisibleSelection}
        onClear={clearSelection}
        onClose={() => setSelectionMoreOpen(false)}
        onPin={() => {
          setSelectionMoreOpen(false);
          pinMemosMutation.mutate({ memoIds: selectedMemoIdList, isPinned: nextSelectionPinValue });
        }}
        onShare={() => {
          const memo = selectedMemos[0];
          if (!memo) return;
          setSelectionMoreOpen(false);
          shareMemoMutation.mutate(memo);
        }}
        onShareImage={() => {
          const memo = selectedMemos[0];
          if (!memo) return;
          setSelectionMoreOpen(false);
          clearSelection();
          setImageShareFromList(true);
          setSelectedMemoId(memo.id);
        }}
        onToggleVisibleSelection={() => {
          setSelectionMoreOpen(false);
          toggleVisibleSelection(visibleMemos.map((memo) => memo.id));
        }}
        pinLabel={nextSelectionPinValue ? "Pinned" : "Unpin"}
        selectedCount={selectedMemoIds.size}
        selectionToggleLabel={allVisibleMemosSelected ? "Deselect current list" : "Select current list"}
        visible
      /> : null}

      {activeView === "notes" && selectionMode ? (
        <SelectionActionBar
          bottomInset={safeAreaInsets.bottom}
          canMove={memoView !== "trash" && selectedMemoIds.size > 0}
          isBusy={deleteMemosMutation.isPending || moveMemosMutation.isPending || pinMemosMutation.isPending}
          isTrashView={memoView === "trash"}
          onDelete={handleDeleteSelection}
          onMore={() => setSelectionMoreOpen(true)}
          onMove={() => setSelectionMoveOpen(true)}
          selectedCount={selectedMemoIds.size}
        />
      ) : null}

      {!selectionMode ? (
        <View
          style={[styles.bottomNav, { height: MOBILE_UI_METRICS.bottomNavigationHeight + safeAreaInsets.bottom, paddingBottom: safeAreaInsets.bottom }]}
        >
        <BottomNavItem
          active={activeView === "notes"}
          icon={<Home color={activeView === "notes" ? styles.bottomNavIconActive.color : styles.bottomNavText.color} size={20} />}
          label="Home"
          onPress={showAllNotes}
        />
        <Pressable
          accessibilityLabel="New note"
          accessibilityRole="button"
          disabled={!canCreateMemo}
          onLongPress={() => {
            if (!canCreateMemo) {
              return;
            }
            Vibration.vibrate(8);
            setCreateChoiceOpen(true);
          }}
          onPress={() => openCreateMemo()}
          style={[styles.bottomCreateButton, !canCreateMemo && styles.bottomCreateButtonDisabled]}
        >
          <Plus color={canCreateMemo ? "#ffffff" : "#e2e8f0"} size={28} />
        </Pressable>
        <BottomNavItem
          active={activeView === "settings"}
          badge={hasUpdate}
          icon={<UserRound color={activeView === "settings" ? styles.bottomNavIconActive.color : styles.bottomNavText.color} size={20} />}
          label="Me"
          onPress={openSettings}
        />
        </View>
      ) : null}
    </SafeAreaView>
  );
};

const BottomNavItem = ({ active = false, badge = false, icon, label, onPress }: { active?: boolean; badge?: boolean; icon: ReactNode; label: string; onPress: () => void }) => (
  <Pressable
    accessibilityLabel={badge ? `${label}, update available` : label}
    accessibilityRole="button"
    accessibilityState={{ selected: active }}
    onPress={onPress}
    style={styles.bottomNavItem}
  >
    {active ? <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.bottomNavActiveIndicator} /> : null}
    <View style={styles.bottomNavIcon}>
      {icon}
      {badge ? <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.bottomNavBadge} /> : null}
    </View>
    <Text style={[styles.bottomNavText, active && styles.bottomNavTextActive]}>{label}</Text>
  </Pressable>
);
