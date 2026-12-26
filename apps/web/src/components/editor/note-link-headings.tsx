import { useCallback, useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { ArrowLeft, Hash, Link2, Loader2 } from "lucide-react";
import type { DocHeadingAnchor, MemoSummary } from "@rtnote/shared";
import {
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
  COMMAND_ITEM_STRONG_SELECTED_CLASS_NAME,
} from "@/components/ui/command";

/** Null when the note cannot be read. */
export type LoadTargetMemoHeadings = (memo: MemoSummary) => Promise<DocHeadingAnchor[] | null>;

export type NoteLinkHeadingLabels = {
  chooseSection: string;
  searchSectionPlaceholder: string;
  wholeNote: string;
  loadingHeadings: string;
  noHeadings: string;
  emptyHeadings: string;
  backToNotes: string;
};

export type HeadingOption = { id: string; heading: string | null; level: number };

export const formatNoteHeadingLinkText = (noteTitle: string, heading?: string | null): string =>
  heading?.trim() ? `${noteTitle} · ${heading.trim()}` : noteTitle;

/** The whole note is always offered first, unless a filter found headings. */
export const buildHeadingOptions = (headings: readonly DocHeadingAnchor[], query: string): HeadingOption[] => {
  const filter = query.trim().toLowerCase();
  const matches = headings
    .map((heading, index) => ({ id: `heading:${index}`, heading: heading.text, level: heading.level }))
    .filter((option) => option.heading.toLowerCase().includes(filter));
  return filter && matches.length ? matches : [{ id: "whole-note", heading: null, level: 1 }, ...matches];
};

/** Loads the headings of `memo` and tracks the highlighted option for keyboard use. */
export const useNoteHeadingMenu = ({ memo, query, loadHeadings, onSelect }: {
  memo: MemoSummary | null;
  query: string;
  loadHeadings?: LoadTargetMemoHeadings;
  onSelect: (memo: MemoSummary, heading: string | null) => void;
}) => {
  const [loaded, setLoaded] = useState<{ memoId: string; headings: DocHeadingAnchor[] } | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const memoId = memo?.id ?? null;

  useEffect(() => {
    setLoaded(null);
    if (!memo || !loadHeadings) return;
    let cancelled = false;
    const finish = (headings: DocHeadingAnchor[] | null) => {
      if (!cancelled) setLoaded({ memoId: memo.id, headings: headings ?? [] });
    };
    loadHeadings(memo).then(finish, () => finish(null));
    return () => { cancelled = true; };
    // The list object changes with every search; the note itself is what matters.
  }, [memoId, loadHeadings]);

  const loading = memoId !== null && loaded?.memoId !== memoId;
  const headings = useMemo(() => (loading ? [] : loaded?.headings ?? []), [loaded, loading]);
  const options = useMemo(() => buildHeadingOptions(headings, query), [headings, query]);
  const selected = options.find((option) => option.id === selectedId) ?? options[0]!;

  const handleKey = useCallback((key: string): boolean => {
    if (!memo) return false;
    if (key === "ArrowUp" || key === "ArrowDown") {
      const index = options.indexOf(selected);
      setSelectedId(options[(index + (key === "ArrowDown" ? 1 : options.length - 1)) % options.length]!.id);
      return true;
    }
    if (key === "Enter") {
      if (!loading) onSelect(memo, selected.heading);
      return true;
    }
    return false;
  }, [loading, memo, onSelect, options, selected]);

  return { headings, loading, options, selected, setSelectedId, handleKey };
};

export const NoteLinkHeadingList = ({ memo, memoTitle, menu, query, labels, onQueryChange, onBack, onSelect, headerAction }: {
  memo: MemoSummary;
  memoTitle: string;
  menu: ReturnType<typeof useNoteHeadingMenu>;
  query: string;
  labels: NoteLinkHeadingLabels;
  /** Omit when the filter text is typed in the note itself. */
  onQueryChange?: (query: string) => void;
  onBack: () => void;
  onSelect: (memo: MemoSummary, heading: string | null) => void;
  headerAction?: ReactNode;
}) => (
  <Command
    aria-label={labels.chooseSection}
    shouldFilter={false}
    value={menu.selected.id}
    onValueChange={menu.setSelectedId}
  >
    <div className="flex items-center gap-1.5 border-b border-slate-100 px-2 py-1.5">
      <button
        type="button"
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800"
        aria-label={labels.backToNotes}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onBack}
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
      </button>
      {onQueryChange ? (
        <input
          type="text"
          autoFocus
          value={query}
          placeholder={labels.searchSectionPlaceholder}
          aria-label={`${labels.searchSectionPlaceholder}: ${memoTitle}`}
          className="min-w-0 flex-1 bg-transparent py-1 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none"
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event: ReactKeyboardEvent<HTMLInputElement>) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape" || (event.key === "Backspace" && !query)) onBack();
            else if (!menu.handleKey(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
          }}
        />
      ) : (
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-slate-600">
          {memoTitle}{query ? ` · ${query}` : ""}
        </span>
      )}
      {headerAction}
    </div>
    <CommandList className="max-h-[min(18rem,50dvh)] p-1.5">
      {menu.loading ? (
        <div className="flex items-center justify-center gap-2 p-6 text-sm text-slate-500" role="status">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          {labels.loadingHeadings}
        </div>
      ) : (
        <>
          <CommandGroup>
            {menu.options.map((option) => (
              <CommandItem
                key={option.id}
                value={option.id}
                className={COMMAND_ITEM_STRONG_SELECTED_CLASS_NAME}
                onMouseDown={(event) => event.preventDefault()}
                onSelect={() => onSelect(memo, option.heading)}
              >
                {option.heading === null
                  ? <Link2 className="h-4 w-4 shrink-0 text-slate-600" aria-hidden="true" />
                  : <Hash className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />}
                <span className="min-w-0 flex-1 truncate" style={{ paddingLeft: (option.level - 1) * 12 }}>
                  {option.heading ?? labels.wholeNote}
                </span>
              </CommandItem>
            ))}
          </CommandGroup>
          {menu.options.length === 1 && menu.options[0]!.heading === null ? (
            <p className="px-3 py-2 text-xs text-slate-400" role="status">
              {menu.headings.length ? labels.emptyHeadings : labels.noHeadings}
            </p>
          ) : null}
        </>
      )}
    </CommandList>
  </Command>
);

/** Row button that opens the heading list of one note. */
export const ChooseHeadingButton = ({ label, onChoose }: { label: string; onChoose: () => void }) => (
  <button
    type="button"
    aria-label={label}
    className="inline-flex h-6 shrink-0 items-center justify-center gap-0.5 rounded px-1.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
    onMouseDown={(event) => event.preventDefault()}
    onClick={(event) => {
      // The row itself inserts a link to the whole note.
      event.preventDefault();
      event.stopPropagation();
      onChoose();
    }}
  >
    <Hash className="h-3.5 w-3.5" aria-hidden="true" />
  </button>
);
