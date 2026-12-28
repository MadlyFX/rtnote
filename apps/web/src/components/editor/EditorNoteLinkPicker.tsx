import { useState } from "react";
import { Link2, X } from "lucide-react";
import { getMemoDisplayTitle } from "@rtnote/shared";
import { useTranslation } from "react-i18next";
import type { MemoSummary } from "@rtnote/shared";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  ChooseHeadingButton,
  NoteLinkHeadingList,
  useNoteHeadingMenu,
  type LoadTargetMemoHeadings,
  type NoteLinkHeadingLabels,
} from "./note-link-headings";

export const EditorNoteLinkPicker = ({
  query,
  isLoading,
  memos,
  currentMemoId,
  onQueryChange,
  onClose,
  onInsert,
  loadHeadings,
  headingLabels,
}: {
  query: string;
  isLoading: boolean;
  memos: MemoSummary[];
  currentMemoId: string;
  onQueryChange: (query: string) => void;
  onClose: () => void;
  onInsert: (memo: MemoSummary, heading?: string | null) => void;
  loadHeadings: LoadTargetMemoHeadings;
  headingLabels: NoteLinkHeadingLabels;
}) => {
  const { t } = useTranslation();
  const candidates = memos.filter((candidate) => candidate.id !== currentMemoId && !candidate.isDeleted);
  const [selectedId, setSelectedId] = useState("");
  const [headingMemo, setHeadingMemo] = useState<MemoSummary | null>(null);
  const [headingQuery, setHeadingQuery] = useState("");
  const headingMenu = useNoteHeadingMenu({ memo: headingMemo, query: headingQuery, loadHeadings, onSelect: onInsert });
  const openHeadings = (candidate: MemoSummary) => {
    setHeadingQuery("");
    setHeadingMemo(candidate);
  };
  const closeButton = (
    <button
      type="button"
      className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
      aria-label={t("noteLinkPicker.close")}
      onClick={onClose}
    >
      <X className="h-4 w-4" />
    </button>
  );

  return (
    <div
      className="absolute left-3 right-3 top-14 z-30 h-[min(22rem,calc(100%-4rem))] max-w-xl rounded-lg border border-slate-200 bg-card shadow-xl sm:left-5 sm:right-auto sm:w-[28rem]"
      role="dialog"
      aria-label={t("noteLinkPicker.title")}
    >
      {headingMemo ? (
        <NoteLinkHeadingList
          memo={headingMemo}
          memoTitle={getMemoDisplayTitle(headingMemo.title, t("common.untitledMemo"))}
          menu={headingMenu}
          query={headingQuery}
          labels={headingLabels}
          onQueryChange={setHeadingQuery}
          onBack={() => setHeadingMemo(null)}
          onSelect={onInsert}
          headerAction={closeButton}
        />
      ) : (
      <Command shouldFilter={false} value={selectedId} onValueChange={setSelectedId}>
        <div className="flex items-center justify-between border-b border-slate-100 pr-2">
          <CommandInput
            autoFocus
            value={query}
            placeholder={t("noteLinkPicker.searchPlaceholder")}
            onValueChange={onQueryChange}
            onKeyDown={(event) => {
              if (event.key === "Escape") onClose();
              const input = event.currentTarget;
              if (event.key !== "ArrowRight" || input.selectionStart !== input.value.length) return;
              const candidate = candidates.find((item) => item.id === selectedId) ?? candidates[0];
              if (!candidate) return;
              event.preventDefault();
              openHeadings(candidate);
            }}
          />
          {closeButton}
        </div>
        <CommandList>
          {isLoading ? (
            <div className="p-6 text-center text-sm text-slate-500">{t("noteLinkPicker.loading")}</div>
          ) : (
            <>
              <CommandEmpty>{t("noteLinkPicker.empty")}</CommandEmpty>
              <CommandGroup>
                {candidates.map((candidate) => (
                  <CommandItem key={candidate.id} value={candidate.id} onSelect={() => onInsert(candidate)}>
                    <Link2 className="h-4 w-4 shrink-0 text-slate-600" />
                    <span className="min-w-0 flex-1 truncate">{getMemoDisplayTitle(candidate.title, t("common.untitledMemo"))}</span>
                    <span className="max-w-40 truncate text-xs text-slate-400">{candidate.excerpt}</span>
                    <ChooseHeadingButton
                      label={`${headingLabels.chooseSection}: ${getMemoDisplayTitle(candidate.title, t("common.untitledMemo"))}`}
                      onChoose={() => openHeadings(candidate)}
                    />
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          )}
        </CommandList>
      </Command>
      )}
    </div>
  );
};
