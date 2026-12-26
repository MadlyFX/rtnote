import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export const MEMO_LIST_SEARCH_DEBOUNCE_MS = 180;

type UseDebouncedMemoSearchOptions = {
  search: string;
  onSearch: (query: string) => void;
  onClearSelection: () => void;
  /** The phone search bar is open. Closing it discards text not searched yet. */
  searchBarOpen: boolean;
  debounceMs?: number;
};

/**
 * Keeps the list search input responsive: typing updates the draft at once and
 * the search shortly after the last keystroke. Clearing and leaving the input
 * apply at once, and IME text waits until it is composed.
 */
export const useDebouncedMemoSearch = ({
  search,
  onSearch,
  onClearSelection,
  searchBarOpen,
  debounceMs = MEMO_LIST_SEARCH_DEBOUNCE_MS,
}: UseDebouncedMemoSearchOptions) => {
  const [draftSearch, setDraftSearch] = useState(search);
  // What the list is searching for, including a commit the parent has not rendered yet.
  const committedRef = useRef(search);
  const pendingTimerRef = useRef<number | null>(null);
  const composingRef = useRef(false);
  const callbacksRef = useRef({ onSearch, onClearSelection });
  // A delayed commit must use the callbacks of the latest render.
  useLayoutEffect(() => {
    callbacksRef.current = { onSearch, onClearSelection };
  });

  const cancelPending = useCallback(() => {
    if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current);
    pendingTimerRef.current = null;
  }, []);

  const commit = useCallback((value: string) => {
    cancelPending();
    if (value === committedRef.current) return;
    committedRef.current = value;
    callbacksRef.current.onClearSelection();
    callbacksRef.current.onSearch(value);
  }, [cancelPending]);

  const schedule = useCallback((value: string) => {
    cancelPending();
    if (value === "") {
      commit(value);
      return;
    }
    pendingTimerRef.current = window.setTimeout(() => commit(value), debounceMs);
  }, [cancelPending, commit, debounceMs]);

  // The parent changed the search itself, for example by opening a notebook.
  useEffect(() => {
    if (search === committedRef.current) return;
    cancelPending();
    composingRef.current = false;
    committedRef.current = search;
    setDraftSearch(search);
  }, [cancelPending, search]);

  const searchBarWasOpenRef = useRef(searchBarOpen);
  useEffect(() => {
    const closed = searchBarWasOpenRef.current && !searchBarOpen;
    searchBarWasOpenRef.current = searchBarOpen;
    if (!closed) return;
    cancelPending();
    composingRef.current = false;
    setDraftSearch(committedRef.current);
  }, [cancelPending, searchBarOpen]);

  useEffect(() => cancelPending, [cancelPending]);

  const handleSearchChange = useCallback((value: string) => {
    setDraftSearch(value);
    if (composingRef.current) cancelPending();
    else schedule(value);
  }, [cancelPending, schedule]);

  const handleSearchCompositionStart = useCallback(() => {
    composingRef.current = true;
    cancelPending();
  }, [cancelPending]);

  const handleSearchCompositionEnd = useCallback((value: string) => {
    composingRef.current = false;
    setDraftSearch(value);
    schedule(value);
  }, [schedule]);

  // Leaving the input applies the text before the click that moved the focus
  // is handled. Some browsers also end a composition here without an event.
  const handleSearchBlur = useCallback((value: string) => {
    composingRef.current = false;
    setDraftSearch(value);
    commit(value);
  }, [commit]);

  const clearSearchImmediately = useCallback(() => {
    composingRef.current = false;
    setDraftSearch("");
    commit("");
  }, [commit]);

  return {
    draftSearch,
    handleSearchChange,
    handleSearchCompositionStart,
    handleSearchCompositionEnd,
    handleSearchBlur,
    clearSearchImmediately,
  };
};
