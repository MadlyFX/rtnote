import type { Editor } from "@tiptap/react";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export type NoteSearchMatch = {
  from: number;
  to: number;
};

export const getSearchNavigationIdentity = (
  memoId: string | null,
  source: "note" | "content",
  query: string,
) => JSON.stringify([memoId, source, query]);

export const CLOSED_NOTE_SEARCH_STATE = {
  open: false,
  query: "",
  replaceOpen: false,
  replacement: "",
  index: 0,
} as const;

export const shouldResetNoteSearchForMemoChange = (
  previousMemoId: string | null,
  nextMemoId: string | null,
) => previousMemoId !== nextMemoId;

export const shouldDiscardPluginNoteSearchRequest = (
  request: { noteId: string } | null | undefined,
  selectedMemoId: string | null | undefined,
) => request != null && request.noteId !== selectedMemoId;

export type NoteSearchHighlight = {
  query: string;
  activeIndex: number;
};

type NoteSearchHighlightState = NoteSearchHighlight & {
  matches: NoteSearchMatch[];
  decorations: DecorationSet;
};

export const NOTE_SEARCH_HIGHLIGHT_PLUGIN_KEY = new PluginKey<NoteSearchHighlightState>("rtnote-note-search-highlight");

export const getSearchMatchesFromDocument = (
  doc: Editor["state"]["doc"],
  query: string,
): NoteSearchMatch[] => {
  const needle = query.toLocaleLowerCase();
  if (needle.length === 0) return [];

  const characters: Array<{ char: string; pos: number }> = [];
  let previousTextEnd: number | null = null;
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    if (previousTextEnd !== null && pos > previousTextEnd) {
      characters.push({ char: "\u0000", pos: -1 });
    }
    for (let index = 0; index < node.text.length; index += 1) {
      characters.push({ char: node.text[index] ?? "", pos: pos + index });
    }
    previousTextEnd = pos + node.text.length;
  });

  const haystack = characters.map((item) => item.char).join("").toLocaleLowerCase();
  const matches: NoteSearchMatch[] = [];
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    const start = characters[index];
    const end = characters[index + needle.length - 1];
    if (start && end && start.pos >= 0 && end.pos >= 0) {
      matches.push({ from: start.pos, to: end.pos + 1 });
    }
    index = haystack.indexOf(needle, index + needle.length);
  }
  return matches;
};

const createHighlightState = (
  doc: Editor["state"]["doc"],
  { query, activeIndex }: NoteSearchHighlight,
  matches = getSearchMatchesFromDocument(doc, query),
): NoteSearchHighlightState => ({
  query,
  activeIndex,
  matches,
  decorations: DecorationSet.create(
    doc,
    matches.map((match, index) => Decoration.inline(match.from, match.to, {
      class: index === activeIndex
        ? "rtnote-search-match rtnote-search-match-active"
        : "rtnote-search-match",
    })),
  ),
});

/**
 * Highlights the matches of the current search. Dispatch a transaction with a
 * `NoteSearchHighlight` under the plugin key to change it; the note is searched
 * again only when the query or the document changes.
 */
export const createNoteSearchHighlightPlugin = (getInitial: () => NoteSearchHighlight) => new Plugin<NoteSearchHighlightState>({
  key: NOTE_SEARCH_HIGHLIGHT_PLUGIN_KEY,
  state: {
    init: (_config, state) => createHighlightState(state.doc, getInitial()),
    apply: (tr, previous) => {
      const next = (tr.getMeta(NOTE_SEARCH_HIGHLIGHT_PLUGIN_KEY) as NoteSearchHighlight | undefined) ?? previous;
      if (tr.docChanged || next.query !== previous.query) {
        return next.query || previous.query ? createHighlightState(tr.doc, next) : previous;
      }
      return next.activeIndex === previous.activeIndex
        ? previous
        : createHighlightState(tr.doc, next, previous.matches);
    },
  },
  props: {
    decorations: (state) => NOTE_SEARCH_HIGHLIGHT_PLUGIN_KEY.getState(state)?.decorations,
  },
});

export const getNextSearchMatchIndex = (
  current: number,
  direction: 1 | -1,
  matchCount: number,
) => matchCount > 0 ? (current + direction + matchCount) % matchCount : 0;

export const formatNoteSearchMatchLabel = (
  query: string,
  activeIndex: number,
  matchCount: number,
) => query.length > 0
  ? `${matchCount > 0 ? activeIndex + 1 : 0}/${matchCount}`
  : "0/0";
