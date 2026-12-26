import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { createMemoTitleComparator, memoTitleSortKey } from "@rtnote/shared/memo-title";
import { listMemos } from "./memo-list-service.ts";
import { backfillMemoTitleFeed } from "./memo-title-backfill.ts";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter.ts";

const TITLE_ORDER_MIGRATION = "0097_memo_title_order.sql";
const migrations = readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort();
const WORKSPACE = "ws_default";
const NOTEBOOK = "nb_titles";

const TITLES = [
  "Chapter 1", "Chapter 2", "Chapter 10", "chapter 10", "Chapter 002", "1.", "1.1", "1.2", "1.10", "10.", "2026-2-1", "2026-12-01",
  "", null, "Untitled note", "\u65e0\u6807\u9898\u7b14\u8bb0", // RTNote's stored untitled title
  "A", "a", "\u00c9clair", "\u4e2d", "\ud83d\ude00", "0", "007", "a0b00c", "1234567890123456789012345",
  // Chinese numbered titles, valid and malformed.
  "\u7b2c1\u7ae0", "\u7b2c\u4e00\u7ae0", "\u7b2c\u5341\u7ae0", "\u7b2c\u4e8c\u5341\u4e09\u7ae0", "\u7b2c\u5341\u5341\u7ae0", "\u7b2c",
  "\uff08\u4e8c\uff09x", "\uff08\u5341\uff09", "\u5341\u4e00\u3001y", "\u4e00\u4e8c\u3001", "\u4e8c\u5341\u4e00\u4e8c\u3001", "3\u30012",
];

/** A database at the version before natural order, holding `notes`, then upgraded. */
const upgradedDatabase = (notes) => {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  const apply = (names) => names.forEach((name) => sqlite.exec(readFileSync(`migrations/${name}`, "utf8")));
  apply(migrations.filter((name) => name < TITLE_ORDER_MIGRATION));
  sqlite.query("DELETE FROM memos").run();
  sqlite.query("INSERT INTO notebooks (id, name, workspace_id) VALUES (?, 'Titles', ?)").run(NOTEBOOK, WORKSPACE);
  const insert = (note) => {
    sqlite.query("INSERT INTO memos (id, title, notebook_id, workspace_id, is_pinned, is_deleted, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(note.id, note.title, NOTEBOOK, WORKSPACE, Number(note.pinned ?? false), Number(note.deleted ?? false), note.createdAt, note.createdAt);
    sqlite.query("INSERT INTO memo_contents (memo_id, content_json, content_markdown, content_text, content_hash) VALUES (?, '{}', '', '', '')").run(note.id);
  };
  sqlite.transaction(() => notes.forEach(insert))();
  apply(migrations.filter((name) => name >= TITLE_ORDER_MIGRATION));
  return { sqlite, insert, db: createSelfHostedStorageAdapter(sqlite, "unused").db };
};

const makeNotes = () => TITLES.map((title, index) => ({
  id: `memo_${String(index).padStart(3, "0")}`,
  title,
  pinned: index % 9 === 2,
  createdAt: `2026-12-0${(index % 3) + 1}T00:00:00.000Z`,
}));

const readAll = async (db, input, onPage) => {
  const ids = [];
  let cursor;
  do {
    const page = await listMemos(db, { workspaceId: WORKSPACE, limit: 4, includeTotal: false, cursor, ...input });
    ids.push(...page.memos.map(({ id }) => id));
    cursor = page.nextCursor;
    await onPage?.(ids.length);
    expect(ids.length).toBeLessThanOrEqual(10_000);
  } while (cursor);
  return ids;
};

const expectedIds = (notes, sort) => {
  const byTitle = createMemoTitleComparator(sort);
  return notes.filter(({ deleted }) => !deleted)
    .sort((left, right) => Number(right.pinned) - Number(left.pinned) || byTitle(left, right)).map(({ id }) => id);
};

const feedIds = (sqlite) => sqlite.query("SELECT id FROM memo_title_feed ORDER BY id").all().map(({ id }) => id);

describe("natural title order in the database", () => {
  test("computes the same key as the clients", () => {
    const { sqlite } = upgradedDatabase(makeNotes());
    for (const { id, title } of makeNotes()) {
      expect(sqlite.query("SELECT sort_key FROM memo_title_keys WHERE id = ?").get(id).sort_key).toBe(memoTitleSortKey(title));
    }
    sqlite.close();
  });

  test("shows every old note before, during and after the backfill", async () => {
    const notes = makeNotes();
    const { sqlite, insert, db } = upgradedDatabase(notes);
    expect(feedIds(sqlite)).toEqual([]);

    // Written before the backfill reaches them.
    const added = { id: "memo_added", title: "Chapter 3", pinned: false, createdAt: "2026-12-05T00:00:00.000Z" };
    insert(added);
    notes.push(added);
    notes[30].title = "Chapter 4";
    sqlite.query("UPDATE memos SET title = ? WHERE id = ?").run(notes[30].title, notes[30].id);
    notes[31].deleted = true;
    sqlite.query("UPDATE memos SET is_deleted = 1 WHERE id = ?").run(notes[31].id);
    const live = notes.filter(({ deleted }) => !deleted).map(({ id }) => id).sort();

    // A list opened now holds rows with and without keys. It must finish in
    // the order it started with although the backfill completes meanwhile.
    let pending = true;
    const literal = await readAll(db, { notebookId: NOTEBOOK, sort: "title-asc" }, async () => {
      if (pending) pending = await backfillMemoTitleFeed(db, { batchSize: 10, batches: 1 });
    });
    expect(pending).toBe(false);
    expect([...literal].sort()).toEqual(live);
    expect(literal).not.toEqual(expectedIds(notes, "title-asc"));

    expect(feedIds(sqlite)).toEqual(live);
    for (const scope of [{ notebookId: NOTEBOOK }, { notebookId: NOTEBOOK, includeNotebookDescendants: true }, {}]) {
      for (const sort of ["title-asc", "title-desc"]) {
        expect(await readAll(db, { ...scope, sort })).toEqual(expectedIds(notes, sort));
      }
    }
    sqlite.close();
  });

  test("follows renames, pins, moves, trash, restore and deletion", async () => {
    const notes = makeNotes();
    const { sqlite, db } = upgradedDatabase(notes);
    await backfillMemoTitleFeed(db);
    const set = (index, sql, change) => {
      sqlite.query(`UPDATE memos SET ${sql} WHERE id = ?`).run(notes[index].id);
      Object.assign(notes[index], change);
    };
    set(0, "title = 'Chapter 20'", { title: "Chapter 20" });
    set(1, "is_pinned = 1", { pinned: true });
    set(3, "is_deleted = 1", { deleted: true });
    set(4, "is_deleted = 1", {});
    set(4, "is_deleted = 0", {});
    set(5, "created_at = '2020-01-01T00:00:00.000Z'", { createdAt: "2020-01-01T00:00:00.000Z" });
    sqlite.query("DELETE FROM memos WHERE id = ?").run(notes[6].id);
    notes[6].deleted = true;
    for (const sort of ["title-asc", "title-desc"]) {
      expect(await readAll(db, { notebookId: NOTEBOOK, sort })).toEqual(expectedIds(notes, sort));
    }
    set(7, "notebook_id = 'nb_inbox'", {});
    expect(await readAll(db, { notebookId: NOTEBOOK, sort: "title-asc" })).not.toContain(notes[7].id);
    expect(await readAll(db, { notebookId: "nb_inbox", sort: "title-asc" })).toContain(notes[7].id);
    sqlite.close();
  });

  test("does not write title keys when only a note's body or update time changes", async () => {
    const { sqlite, db } = upgradedDatabase(makeNotes());
    await backfillMemoTitleFeed(db);
    // A trigger that fired would put this row back.
    sqlite.query("DELETE FROM memo_title_feed WHERE id = 'memo_004'").run();
    sqlite.query("UPDATE memos SET title = title, notebook_id = notebook_id, is_pinned = is_pinned, excerpt = 'new', updated_at = '2027' WHERE id = 'memo_004'").run();
    expect(feedIds(sqlite)).not.toContain("memo_004");
    sqlite.query("UPDATE memos SET title = 'Renamed' WHERE id = 'memo_004'").run();
    expect(feedIds(sqlite)).toContain("memo_004");
    sqlite.close();
  });

  test("reads each page from the title index instead of rescanning the library", async () => {
    const notes = Array.from({ length: 3_000 }, (_, index) => ({
      id: `memo_${String(index).padStart(5, "0")}`,
      title: index % 3 ? `Chapter ${index}` : "Same title",
      pinned: index % 500 === 0,
      createdAt: "2026-12-01T00:00:00.000Z",
    }));
    const { sqlite, db } = upgradedDatabase(notes);
    while (await backfillMemoTitleFeed(db)) { /* next run */ }

    const plans = [];
    const explained = {
      ...db,
      prepare: (sql) => {
        const statement = db.prepare(sql);
        if (!sql.includes("LIMIT ?")) return statement;
        return {
          ...statement,
          bind: (...values) => {
            plans.push(sqlite.query(`EXPLAIN QUERY PLAN ${sql}`).all(...values).map(({ detail }) => detail).join("\n"));
            return statement.bind(...values);
          },
        };
      },
    };
    for (const scope of [{ notebookId: NOTEBOOK }, {}]) {
      for (const sort of ["title-asc", "title-desc"]) {
        plans.length = 0;
        expect(await readAll(explained, { ...scope, sort, limit: 200 })).toEqual(expectedIds(notes, sort));
        expect(plans.length).toBeGreaterThanOrEqual(15);
        for (const plan of plans) {
          expect(plan).toMatch(new RegExp(`^SEARCH f USING (?:COVERING )?INDEX idx_memo_title_feed_${scope.notebookId ? "notebook" : "workspace"}_`));
          expect(plan).not.toContain("TEMP B-TREE");
          expect(plan).not.toMatch(/^SCAN/m);
        }
      }
    }
    sqlite.close();
  }, 60_000);
});
