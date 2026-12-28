import type { Editor } from "@tiptap/core";
import { TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import {
  chainMobileBlockAction,
  getMobileEditorCopy,
  getMobileEditorToolbarActionLabel,
  type MobileEditorLocale,
} from "./mobile-editor";

/**
 * The "/" insert menu of the Android and iOS editors. Both run TipTap inside a
 * WebView, so the menu is plain DOM and shared, like the Format sheet.
 *
 * It opens only while the user types a query that matches a command. Until a
 * command is chosen the "/" stays ordinary note text.
 */

export type MobileSlashCommandId =
  | "heading1"
  | "heading2"
  | "heading3"
  | "bulletList"
  | "orderedList"
  | "taskList"
  | "table"
  | "codeBlock"
  | "blockquote"
  | "details"
  | "horizontalRule"
  | "image"
  | "voiceMemo";

type MobileSlashCommand = {
  id: MobileSlashCommandId;
  badge: string;
  aliases: readonly string[];
  /** Pinyin initials, matched only in the Chinese interface. */
  pinyin: string;
};

export const MOBILE_SLASH_COMMANDS: readonly MobileSlashCommand[] = [
  { id: "heading1", badge: "H1", aliases: ["h1", "title"], pinyin: "bt1" },
  { id: "heading2", badge: "H2", aliases: ["h2"], pinyin: "bt2" },
  { id: "heading3", badge: "H3", aliases: ["h3"], pinyin: "bt3" },
  { id: "bulletList", badge: "•", aliases: ["bullet", "list", "ul"], pinyin: "wxlb" },
  { id: "orderedList", badge: "1.", aliases: ["ordered", "numbered", "list", "ol"], pinyin: "yxlb" },
  { id: "taskList", badge: "☑", aliases: ["task", "todo", "check", "list"], pinyin: "rw" },
  { id: "table", badge: "⊞", aliases: ["table", "grid"], pinyin: "bg" },
  { id: "codeBlock", badge: "</>", aliases: ["code", "pre"], pinyin: "dm" },
  { id: "blockquote", badge: "❝", aliases: ["quote", "blockquote"], pinyin: "yy" },
  { id: "details", badge: "▸", aliases: ["details", "fold", "toggle", "collapse"], pinyin: "zd" },
  { id: "horizontalRule", badge: "—", aliases: ["divider", "rule", "line", "hr"], pinyin: "fgx" },
  { id: "image", badge: "▧", aliases: ["image", "img", "photo", "picture"], pinyin: "tp" },
  { id: "voiceMemo", badge: "🎙", aliases: ["voice", "audio", "record", "memo"], pinyin: "yy" },
];

export type MobileSlashTrigger = { from: number; to: number; query: string };

const MAX_QUERY_LENGTH = 24;

/** The "/query" just before the caret, in a paragraph, after whitespace or at its start. */
export const getMobileSlashTrigger = (state: EditorState): MobileSlashTrigger | null => {
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return null;
  const { $from } = selection;
  if ($from.parent.type.name !== "paragraph") return null;
  // One extra character for the slash and one for whatever stands before it.
  const start = Math.max(0, $from.parentOffset - MAX_QUERY_LENGTH - 2);
  const before = $from.parent.textBetween(start, $from.parentOffset, "\n", "\ufffc");
  const match = /(^|\s)\/([^\s/]*)$/.exec(before);
  if (!match || (match[1] === "" && start > 0)) return null;
  const query = match[2] ?? "";
  if (query.length > MAX_QUERY_LENGTH) return null;
  return { from: $from.pos - query.length - 1, to: $from.pos, query };
};

const matchesQuery = (command: MobileSlashCommand, query: string, locale: MobileEditorLocale) => {
  const label = getMobileEditorToolbarActionLabel(command.id, locale).toLocaleLowerCase();
  const words = [label, ...label.split(/\s+/), command.id.toLowerCase(), ...command.aliases];
  if (locale === "zh-CN" || locale === "zh-TW") words.push(command.pinyin);
  // Labels in scripts without spaces can only be searched as a whole.
  return words.some((word) => word.startsWith(query)) || (/[\u0250-\uffff]/.test(query) && label.includes(query));
};

export const filterMobileSlashCommands = (query: string, locale: MobileEditorLocale): MobileSlashCommand[] => {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return [...MOBILE_SLASH_COMMANDS];
  // "1 /2" is a fraction, not a search for "Heading 2".
  if (/^\d+$/.test(normalized)) return [];
  return MOBILE_SLASH_COMMANDS.filter((command) => matchesQuery(command, normalized, locale));
};

export type MobileSlashMenu = {
  isOpen: () => boolean;
  close: () => void;
  destroy: () => void;
};

const STYLE_ID = "rtnote-slash-menu-style";
const MENU_CSS = `
.rtnote-slash-menu { position: absolute; z-index: 25; right: 12px; left: 12px; box-sizing: border-box; max-width: 420px; overflow-y: auto; padding: 6px; border: 1px solid #dbe4df; border-radius: 14px; background: #fff; box-shadow: 0 12px 32px rgb(2 6 23 / 20%); overscroll-behavior: contain; -webkit-overflow-scrolling: touch; }
.rtnote-slash-menu[hidden] { display: none; }
.rtnote-slash-item { display: flex; width: 100%; min-height: 44px; box-sizing: border-box; align-items: center; gap: 10px; padding: 6px 10px; border: 0; border-radius: 9px; background: transparent; color: #0f172a; font: inherit; font-size: 14px; font-weight: 600; text-align: left; -webkit-user-select: none; user-select: none; }
.rtnote-slash-item[aria-selected="true"], .rtnote-slash-item:active { background: #ecfdf5; color: #047857; }
.rtnote-slash-badge { display: inline-flex; flex: 0 0 auto; min-width: 34px; height: 24px; align-items: center; justify-content: center; border-radius: 7px; background: #f1f5f9; color: #475569; font-size: 12px; font-weight: 800; }
.rtnote-slash-menu.is-dark { border-color: #334155; background: #0f172a; }
.is-dark .rtnote-slash-item { color: #f8fafc; }
.is-dark .rtnote-slash-item[aria-selected="true"], .is-dark .rtnote-slash-item:active { background: #14532d; color: #86efac; }
.is-dark .rtnote-slash-badge { background: #1e293b; color: #cbd5e1; }
.rtnote-slash-status { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
`;

const GAP = 6;
const PREFERRED_HEIGHT = 240;
const MIN_HEIGHT = 96;

export const createMobileSlashMenu = ({
  editor,
  container,
  getLocale,
  isDark,
  canOpen = () => true,
  onPickImage,
  onRecordVoiceMemo,
}: {
  editor: Editor;
  /** Positioned element that holds the toolbar and the note body. */
  container: HTMLElement;
  getLocale: () => MobileEditorLocale;
  isDark: () => boolean;
  canOpen?: () => boolean;
  /** The menu offers these two only when the host can carry them out. */
  onPickImage?: () => void;
  onRecordVoiceMemo?: () => void;
}): MobileSlashMenu => {
  const doc = container.ownerDocument;
  const win = doc.defaultView ?? window;
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement("style");
    style.id = STYLE_ID;
    style.textContent = MENU_CSS;
    doc.head.appendChild(style);
  }

  const element = doc.createElement("div");
  element.id = "rtnote-slash-menu";
  element.className = "rtnote-slash-menu";
  element.setAttribute("role", "listbox");
  element.hidden = true;
  const status = doc.createElement("div");
  status.className = "rtnote-slash-status";
  status.setAttribute("role", "status");
  container.appendChild(element);
  container.appendChild(status);

  const editorDom = editor.view.dom;
  let trigger: MobileSlashTrigger | null = null;
  let items: MobileSlashCommand[] = [];
  let selected = 0;
  /** Start of a "/" the user closed the menu on; it stays closed there. */
  let dismissedFrom: number | null = null;

  const close = () => {
    if (!trigger) return;
    trigger = null;
    items = [];
    element.hidden = true;
    element.replaceChildren();
    status.textContent = "";
    editorDom.removeAttribute("aria-controls");
    editorDom.removeAttribute("aria-activedescendant");
  };

  const select = (index: number) => {
    selected = index;
    element.querySelectorAll<HTMLElement>("[role=option]").forEach((option, position) => {
      option.setAttribute("aria-selected", String(position === index));
      if (position !== index) return;
      editorDom.setAttribute("aria-activedescendant", option.id);
      // Not scrollIntoView: that could also move the note.
      if (option.offsetTop < element.scrollTop) element.scrollTop = option.offsetTop;
      const overflow = option.offsetTop + option.offsetHeight - element.scrollTop - element.clientHeight;
      if (overflow > 0) element.scrollTop += overflow;
    });
  };

  const place = () => {
    if (!trigger) return;
    try {
      const bounds = container.getBoundingClientRect();
      const viewport = win.visualViewport;
      const scroller = editorDom.parentElement?.getBoundingClientRect();
      const top = Math.max(bounds.top, viewport?.offsetTop ?? 0, scroller && scroller.top > bounds.top ? scroller.top : 0);
      const bottom = Math.min(bounds.bottom, viewport ? viewport.offsetTop + viewport.height : bounds.bottom);
      const caret = editor.view.coordsAtPos(trigger.to);
      if (caret.bottom < top || caret.top > bottom) {
        close();
        return;
      }
      const below = bottom - caret.bottom - 2 * GAP;
      const above = caret.top - top - 2 * GAP;
      const placeAbove = below < Math.min(PREFERRED_HEIGHT, element.scrollHeight) && above > below;
      element.style.maxHeight = `${Math.max(MIN_HEIGHT, Math.min(PREFERRED_HEIGHT, placeAbove ? above : below))}px`;
      element.style.top = placeAbove
        ? `${caret.top - bounds.top - GAP - element.offsetHeight}px`
        : `${caret.bottom - bounds.top + GAP}px`;
    } catch {
      close();
    }
  };

  const isAvailable = ({ id }: MobileSlashCommand) => {
    if (id === "image") return Boolean(onPickImage);
    if (id === "voiceMemo") return Boolean(onRecordVoiceMemo);
    return id !== "table" || !editor.isActive("table");
  };

  const run = (command: MobileSlashCommand) => {
    const active = trigger;
    // The note may have changed under the menu; never delete anything but the query.
    const current = getMobileSlashTrigger(editor.state);
    close();
    if (!active || !current || current.from !== active.from || current.query !== active.query) return;
    const range = { from: current.from, to: current.to };
    if (command.id === "image" || command.id === "voiceMemo") {
      editor.chain().focus().deleteRange(range).run();
      (command.id === "image" ? onPickImage : onRecordVoiceMemo)?.();
      return;
    }
    // A command that cannot run here leaves the typed text alone.
    if (!chainMobileBlockAction(editor.can().chain().deleteRange(range), command.id).run()) return;
    // One transaction, so one undo brings the typed text back.
    chainMobileBlockAction(editor.chain().focus().deleteRange(range), command.id).run();
  };

  const open = (next: MobileSlashTrigger) => {
    const locale = getLocale();
    const matches = filterMobileSlashCommands(next.query, locale).filter(isAvailable);
    if (matches.length === 0) {
      close();
      return;
    }
    const wasOpen = trigger !== null;
    trigger = next;
    items = matches;
    const title = getMobileEditorCopy(locale).slashMenu;
    element.classList.toggle("is-dark", isDark());
    element.setAttribute("aria-label", title);
    element.replaceChildren(...items.map((command, index) => {
      const option = doc.createElement("button");
      option.type = "button";
      option.id = `rtnote-slash-option-${index}`;
      option.className = "rtnote-slash-item";
      option.tabIndex = -1;
      option.setAttribute("role", "option");
      const badge = doc.createElement("span");
      badge.className = "rtnote-slash-badge";
      badge.setAttribute("aria-hidden", "true");
      badge.textContent = command.badge;
      const label = doc.createElement("span");
      label.textContent = getMobileEditorToolbarActionLabel(command.id, locale);
      option.appendChild(badge);
      option.appendChild(label);
      option.addEventListener("click", () => run(command));
      return option;
    }));
    element.hidden = false;
    element.scrollTop = 0;
    editorDom.setAttribute("aria-controls", element.id);
    if (!wasOpen) status.textContent = title;
    select(0);
    place();
  };

  const handleTransaction = ({ transaction }: { transaction: Transaction }) => {
    if (dismissedFrom !== null && transaction.docChanged) {
      const mapped = transaction.mapping.mapResult(dismissedFrom, 1);
      dismissedFrom = mapped.deleted ? null : mapped.pos;
    }
    if (!transaction.docChanged && !transaction.selectionSet) return;
    if (!editor.isEditable || !canOpen()) {
      close();
      return;
    }
    const next = getMobileSlashTrigger(editor.state);
    if (!next) {
      dismissedFrom = null;
      close();
      return;
    }
    if (!transaction.docChanged) {
      // Moving the caret never opens the menu, and closes it once it leaves the query.
      if (trigger && (next.from !== trigger.from || next.to !== trigger.to)) close();
      return;
    }
    const typed = !transaction.getMeta("preventUpdate")
      && !transaction.getMeta("paste")
      && transaction.getMeta("uiEvent") !== "drop"
      && !transaction.getMeta("history$");
    if (!typed || dismissedFrom === next.from) {
      close();
      return;
    }
    open(next);
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    // Keys that an input method is still handling belong to it.
    if (!trigger || event.isComposing || event.keyCode === 229) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape") {
      dismissedFrom = trigger.from;
      close();
    } else if (event.key === "ArrowDown") {
      select((selected + 1) % items.length);
    } else if (event.key === "ArrowUp") {
      select((selected - 1 + items.length) % items.length);
    } else if (event.key === "Enter") {
      const command = items[selected];
      if (command) run(command);
    } else {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  // Keep the caret and the keyboard while the menu is tapped or scrolled.
  const keepFocus = (event: Event) => event.preventDefault();
  const handleBlur = () => close();

  editor.on("transaction", handleTransaction);
  editor.on("blur", handleBlur);
  editorDom.addEventListener("keydown", handleKeyDown, true);
  element.addEventListener("mousedown", keepFocus);
  container.addEventListener("scroll", place, true);
  win.addEventListener("resize", place);
  win.visualViewport?.addEventListener("resize", place);

  return {
    isOpen: () => trigger !== null,
    close,
    destroy: () => {
      close();
      editor.off("transaction", handleTransaction);
      editor.off("blur", handleBlur);
      editorDom.removeEventListener("keydown", handleKeyDown, true);
      container.removeEventListener("scroll", place, true);
      win.removeEventListener("resize", place);
      win.visualViewport?.removeEventListener("resize", place);
      element.remove();
      status.remove();
    },
  };
};
