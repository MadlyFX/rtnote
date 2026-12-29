/** Kept free of imports so server entry points loaded by Node can use it. */

export const DEFAULT_MEMO_TITLE = "Untitled note";

/**
 * Default titles that RTNote stored for untitled notes. Notes created there,
 * restored from its backups or synced from an older client still carry them,
 * so they count as untitled too. Translation data, not UI text.
 */
export const LEGACY_DEFAULT_MEMO_TITLES: readonly string[] = ["无标题笔记"];

/** True when a stored title is empty or one of the default untitled titles. */
export const isDefaultMemoTitle = (title: string | null | undefined) => {
  const trimmed = title?.trim() ?? "";
  return !trimmed || trimmed === DEFAULT_MEMO_TITLE || LEGACY_DEFAULT_MEMO_TITLES.includes(trimmed);
};

/** Maps the legacy stored default title to RTNote's; any other title is returned unchanged. */
export const normalizeLegacyMemoTitle = (title: string) =>
  LEGACY_DEFAULT_MEMO_TITLES.includes(title.trim()) ? DEFAULT_MEMO_TITLE : title;

const CHINESE_DIGITS = "一二三四五六七八九";

const parseOrdinal = (value: string): string | null => {
  if (/^[0-9]+$/.test(value)) return value;
  const match = /^(?:([二三四五六七八九]?)(十))?([一二三四五六七八九]?)$/.exec(value);
  if (!match) return null;
  const [, tens, ten, ones] = match;
  return String((ten ? 10 * (tens ? CHINESE_DIGITS.indexOf(tens) + 1 : 1) : 0) + (ones ? CHINESE_DIGITS.indexOf(ones) + 1 : 0));
};

/**
 * Key that puts numbered titles in natural order when compared as text, so
 * "Chapter 2" comes before "Chapter 10". Must equal the memo_title_keys view
 * in migration 0097, which the server and the desktop database sort by.
 */
export const memoTitleSortKey = (title: string | null | undefined): string => {
  const stored = !title || LEGACY_DEFAULT_MEMO_TITLES.includes(title) ? DEFAULT_MEMO_TITLE : title;
  return stored
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase())
    // A leading Chinese chapter, parenthesised or list ordinal.
    .replace(
      /^(?:第([一二三四五六七八九十0-9]+)章|（([一二三四五六七八九十0-9]+)）|([一二三四五六七八九十0-9]+)、)/,
      (marker, chapter, parenthesised, item) => {
        const value = parseOrdinal(chapter ?? parenthesised ?? item);
        return value === null ? marker : `${value}.`;
      },
    )
    .replace(/[0-9]+/g, (run) => {
      const digits = run.replace(/^0+/, "");
      return String(digits.length).padStart(5, "0") + digits;
    });
};

/** Compares like SQLite's BINARY collation: by code point, not UTF-16 unit. */
const compareCodePoints = (left: string, right: string): number => {
  let index = 0;
  while (index < left.length && index < right.length) {
    const a = left.codePointAt(index)!;
    const b = right.codePointAt(index)!;
    if (a !== b) return a - b;
    index += a > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
};

/**
 * The one title order used by the server, the desktop database and the
 * browser: natural title order, then newest created first in both directions.
 * Build one comparator per sort so each title key is computed once.
 */
export const createMemoTitleComparator = (sort: "title-asc" | "title-desc") => {
  const keys = new Map<string | null, string>();
  const keyOf = (title: string | null) => {
    let key = keys.get(title);
    if (key === undefined) keys.set(title, key = memoTitleSortKey(title));
    return key;
  };
  const direction = sort === "title-desc" ? -1 : 1;
  type Sortable = { id: string; title: string | null; createdAt: string };
  return (left: Sortable, right: Sortable): number =>
    direction * compareCodePoints(keyOf(left.title), keyOf(right.title))
      || compareCodePoints(right.createdAt, left.createdAt)
      || compareCodePoints(right.id, left.id);
};

/**
 * Title to show for a note. Untitled notes are stored with the default title,
 * so it is replaced by the reader's localized label like an empty one.
 */
export const getMemoDisplayTitle = (title: string | null | undefined, untitledLabel: string) =>
  isDefaultMemoTitle(title) ? untitledLabel : (title ?? "").trim();
