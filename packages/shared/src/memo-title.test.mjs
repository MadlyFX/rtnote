import { describe, expect, test } from "bun:test";
import { DEFAULT_MEMO_TITLE, LEGACY_DEFAULT_MEMO_TITLES, createMemoTitleComparator, memoTitleSortKey } from "./memo-title.ts";

const memo = (id, title, createdAt = "2026-01-01T00:00:00.000Z") => ({ id, title, createdAt });
const sorted = (titles, sort = "title-asc") =>
  titles.map((title, index) => memo(`memo_${index}`, title)).sort(createMemoTitleComparator(sort)).map(({ title }) => title);

describe("natural title order", () => {
  test("orders numbers anywhere in a title by value", () => {
    for (const sequence of [
      ["Chapter 1", "Chapter 2", "Chapter 10", "Chapter 10b", "Chapter 100"],
      ["1. Intro", "1.1 Scope", "1.2 Terms", "1.10 Notes", "2. Design", "10. Summary"],
      ["2026-2-1", "2026-02-10", "2026-12-01"],
      ["Release 9", "Release 1234567890123456789012345", "Release 1234567890123456789012346"],
      // Chinese "chapter one/two/ten/eleven/twenty/ninety-nine", then parenthesised and list ordinals.
      ["\u7b2c\u4e00\u7ae0", "\u7b2c2\u7ae0", "\u7b2c\u5341\u7ae0", "\u7b2c\u5341\u4e00\u7ae0", "\u7b2c\u4e8c\u5341\u7ae0", "\u7b2c\u4e5d\u5341\u4e5d\u7ae0"],
      ["\uff08\u4e00\uff09", "\uff08\u4e8c\uff09", "\uff08\u5341\uff09"],
      ["\u4e00\u3001a", "\u4e8c\u3001a", "\u5341\u3001a"],
    ]) {
      expect(sorted([...sequence].reverse())).toEqual(sequence);
      expect(sorted(sequence, "title-desc")).toEqual([...sequence].reverse());
    }
  });

  test("treats every untitled note alike and ignores ASCII case and leading zeros", () => {
    const untitled = memoTitleSortKey(DEFAULT_MEMO_TITLE);
    for (const title of [null, undefined, "", ...LEGACY_DEFAULT_MEMO_TITLES]) expect(memoTitleSortKey(title)).toBe(untitled);
    expect(memoTitleSortKey("WEEK 02")).toBe(memoTitleSortKey("week 2"));
  });

  test("puts the newest note first among equal titles in both directions", () => {
    const notes = [memo("a", "Same", "2026-01-01"), memo("b", "Same", "2026-01-02"), memo("c", "Same", "2026-01-02")];
    for (const sort of ["title-asc", "title-desc"]) {
      expect([...notes].sort(createMemoTitleComparator(sort)).map(({ id }) => id)).toEqual(["c", "b", "a"]);
    }
  });
});
