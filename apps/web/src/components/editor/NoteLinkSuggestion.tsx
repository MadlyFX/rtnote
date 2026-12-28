import { forwardRef, useCallback, useEffect, useImperativeHandle, useState } from "react";
import { Extension, type Editor, type Range } from "@tiptap/core";
import { ReactRenderer } from "@tiptap/react";
import { PluginKey } from "@tiptap/pm/state";
import Suggestion, { type SuggestionKeyDownProps, type SuggestionProps } from "@tiptap/suggestion";
import { Link2 } from "lucide-react";
import { createMemoLinkHref, type MemoSummary } from "@rtnote/shared";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
  COMMAND_ITEM_STRONG_SELECTED_CLASS_NAME,
} from "@/components/ui/command";
import {
  ChooseHeadingButton,
  formatNoteHeadingLinkText,
  NoteLinkHeadingList,
  useNoteHeadingMenu,
  type LoadTargetMemoHeadings,
  type NoteLinkHeadingLabels,
} from "./note-link-headings";

export type NoteLinkSuggestionLabels = NoteLinkHeadingLabels & {
  menu: string;
  empty: string;
  close: string;
  untitled: string;
};

export type NoteLinkSelection = { memo: MemoSummary; heading: string | null };

type NoteLinkSuggestionProps = SuggestionProps<MemoSummary, NoteLinkSelection> & {
  labels: NoteLinkSuggestionLabels;
  loadHeadings: LoadTargetMemoHeadings;
};

export type NoteLinkSuggestionHandle = {
  onKeyDown: (props: SuggestionKeyDownProps) => boolean;
};

const noteLinkSuggestionPluginKey = new PluginKey("rtnote-note-link-suggestion");

export const filterNoteLinkSuggestions = (items: MemoSummary[], currentMemoId: string | null) =>
  items.filter((memo) => memo.id !== currentMemoId && !memo.isDeleted);

export const NoteLinkSuggestion = forwardRef<NoteLinkSuggestionHandle, NoteLinkSuggestionProps>(
  ({ command, editor, items, labels, loadHeadings, query }, ref) => {
    const [selectedIndex, setSelectedIndex] = useState(0);
    const selectedItem = items[Math.min(selectedIndex, Math.max(0, items.length - 1))];

    // After choosing a note, further typing filters its headings. Remember where
    // that filter starts, so note titles that contain "#" stay searchable.
    const [headingStep, setHeadingStep] = useState<{ memo: MemoSummary; queryStart: number } | null>(null);
    const step = headingStep && query.length >= headingStep.queryStart ? headingStep : null;
    const headingQuery = step ? query.slice(step.queryStart) : "";
    const select = useCallback((memo: MemoSummary, heading: string | null) => command({ memo, heading }), [command]);
    const headingMenu = useNoteHeadingMenu({ memo: step?.memo ?? null, query: headingQuery, loadHeadings, onSelect: select });
    const openHeadings = (memo: MemoSummary) => {
      setHeadingStep({ memo, queryStart: query.length });
      editor.commands.focus();
    };

    useEffect(() => setSelectedIndex(0), [items]);
    // Deleting back into the note search leaves the heading list for good.
    useEffect(() => {
      if (headingStep && !step) setHeadingStep(null);
    }, [headingStep, step]);

    useImperativeHandle(ref, () => ({
      onKeyDown: ({ event }) => {
        if (step) {
          if (event.key === "ArrowLeft") {
            setHeadingStep(null);
            return true;
          }
          return headingMenu.handleKey(event.key);
        }
        if (!items.length) return false;
        if (event.key === "Tab" || event.key === "ArrowRight") {
          openHeadings(items[Math.min(selectedIndex, items.length - 1)]!);
          return true;
        }
        if (event.key === "ArrowUp") {
          setSelectedIndex((current) => (current + items.length - 1) % items.length);
          return true;
        }
        if (event.key === "ArrowDown") {
          setSelectedIndex((current) => (current + 1) % items.length);
          return true;
        }
        if (event.key === "Enter") {
          select(items[Math.min(selectedIndex, items.length - 1)]!, null);
          return true;
        }
        return false;
      },
    }), [headingMenu.handleKey, items, query, select, selectedIndex, step]);

    if (step) {
      return (
        <div className="w-[min(28rem,calc(100vw-1.5rem))] overflow-hidden rounded-xl border border-slate-200 bg-card shadow-2xl ring-1 ring-slate-950/5">
          <NoteLinkHeadingList
            memo={step.memo}
            memoTitle={step.memo.title || labels.untitled}
            menu={headingMenu}
            query={headingQuery}
            labels={labels}
            onBack={() => setHeadingStep(null)}
            onSelect={select}
          />
          <div className="flex items-center justify-between border-t border-slate-100 px-3 py-2 text-xs text-slate-400">
            <span>↑↓ · Enter</span>
            <span>{labels.backToNotes} · ←</span>
          </div>
        </div>
      );
    }

    return (
      <Command
        aria-label={labels.menu}
        className="w-[min(28rem,calc(100vw-1.5rem))] rounded-xl border border-slate-200 shadow-2xl ring-1 ring-slate-950/5"
        shouldFilter={false}
        value={selectedItem?.id}
        onValueChange={(value) => {
          const index = items.findIndex((item) => item.id === value);
          if (index >= 0) setSelectedIndex(index);
        }}
      >
        <CommandList className="max-h-[min(22rem,55dvh)] p-1.5">
          <CommandEmpty>{labels.empty}</CommandEmpty>
          <CommandGroup>
            {items.map((item) => (
              <CommandItem
                key={item.id}
                value={item.id}
                className={COMMAND_ITEM_STRONG_SELECTED_CLASS_NAME}
                onMouseDown={(event) => event.preventDefault()}
                onSelect={() => select(item, null)}
              >
                <Link2 className="h-4 w-4 shrink-0 text-slate-600" />
                <span className="min-w-0 flex-1 truncate">{item.title || labels.untitled}</span>
                <span className="max-w-40 truncate text-xs text-slate-400">{item.excerpt}</span>
                <ChooseHeadingButton label={`${labels.chooseSection}: ${item.title || labels.untitled}`} onChoose={() => openHeadings(item)} />
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
        <div className="flex items-center justify-between border-t border-slate-100 px-3 py-2 text-xs text-slate-400">
          <span>↑↓ · Enter · {labels.chooseSection} →</span>
          <span>{labels.close} · Esc</span>
        </div>
      </Command>
    );
  },
);
NoteLinkSuggestion.displayName = "NoteLinkSuggestion";

export const insertSuggestedNoteLink = ({
  editor,
  item,
  heading = null,
  labels,
  range,
}: {
  editor: Editor;
  item: MemoSummary;
  heading?: string | null;
  labels: NoteLinkSuggestionLabels;
  range: Range;
}) => {
  editor
    .chain()
    .focus()
    .deleteRange(range)
    .insertContent({
      type: "text",
      text: formatNoteHeadingLinkText(item.title || labels.untitled, heading),
      marks: [{
        type: "link",
        attrs: { href: createMemoLinkHref(item.id, heading), class: "rtnote-note-link" },
      }],
    })
    .run();
};

export const createNoteLinkSuggestionExtension = ({
  getCurrentMemoId,
  getLabels,
  searchMemos,
  loadHeadings,
}: {
  getCurrentMemoId: () => string | null;
  getLabels: () => NoteLinkSuggestionLabels;
  searchMemos: (query: string) => Promise<MemoSummary[]>;
  loadHeadings: LoadTargetMemoHeadings;
}) => Extension.create({
  name: "rtnoteNoteLinkSuggestion",
  addProseMirrorPlugins() {
    return [Suggestion<MemoSummary, NoteLinkSelection>({
      editor: this.editor,
      pluginKey: noteLinkSuggestionPluginKey,
      char: "@",
      allowSpaces: true,
      allowedPrefixes: null,
      placement: "bottom-start",
      offset: { mainAxis: 6 },
      decorationClass: "rtnote-note-link-query",
      allow: ({ state, range }) => {
        const position = state.doc.resolve(range.from);
        // Check the paragraph boundary, since formatting can split a word into text nodes.
        const prefix = position.parent.textBetween(
          Math.max(0, position.parentOffset - 1), position.parentOffset, "\n",
          (node) => node.type.name === "hardBreak" ? "\n" : "\ufffc",
        );
        return this.editor.isEditable && position.parent.type.name === "paragraph"
          && (position.parentOffset === 0 || /\s/u.test(prefix));
      },
      items: async ({ query }) => {
        const currentMemoId = getCurrentMemoId();
        const memos = await searchMemos(query);
        return filterNoteLinkSuggestions(memos, currentMemoId);
      },
      command: ({ editor, range, props }) => insertSuggestedNoteLink({
        editor,
        item: props.memo,
        heading: props.heading,
        labels: getLabels(),
        range,
      }),
      render: () => {
        let renderer: ReactRenderer<NoteLinkSuggestionHandle, NoteLinkSuggestionProps> | null = null;
        let unmount: (() => void) | null = null;
        return {
          onStart: (props) => {
            renderer = new ReactRenderer(NoteLinkSuggestion, {
              editor: props.editor,
              props: { ...props, labels: getLabels(), loadHeadings },
            });
            unmount = props.mount(renderer.element);
          },
          onUpdate: (props) => renderer?.updateProps({ ...props, labels: getLabels(), loadHeadings }),
          onKeyDown: (props) => renderer?.ref?.onKeyDown(props) ?? false,
          onExit: () => {
            unmount?.();
            renderer?.destroy();
            unmount = null;
            renderer = null;
          },
        };
      },
    })];
  },
});
