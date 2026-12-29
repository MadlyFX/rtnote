import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { globSync, readFileSync } from "node:fs";
import { listMemos } from "./memo-list-service.ts";
import { backfillMemoTitleFeed } from "./memo-title-backfill.ts";
import { listNotebooks, updateNotebookRecord } from "./notebook-service.ts";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter.ts";

class TracedDatabase extends Database {
  reads = [];
  query(sql) {
    if (sql.startsWith("SELECT")) this.reads.push(sql);
    return super.query(sql);
  }
}

const migrationFiles = () => globSync("migrations/*.sql").map((file) => file.replaceAll("\\", "/")).sort();

test("upgrades an existing workspace and applies the signed-in user's All notes scope before paging", async () => {
  const sqlite = new TracedDatabase(":memory:");
  try {
    const apply = (file) => sqlite.exec(readFileSync(file, "utf8"));
    const files = migrationFiles();
    files.filter((file) => file < "migrations/0098").forEach(apply);
    sqlite.exec(`
      INSERT INTO workspaces(id, name) VALUES ('ws', 'Notes');
      INSERT INTO notebooks(id, name, workspace_id, parent_id) VALUES
        ('parent', 'Journal', 'ws', NULL), ('child', 'Reading', 'ws', 'parent');
      WITH RECURSIVE seed(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seed WHERE i < 320)
      INSERT INTO memos(id, workspace_id, notebook_id, title, is_pinned, created_at, updated_at, tags_json)
      SELECT 'note-'||i, 'ws', CASE WHEN i%2 THEN 'parent' ELSE 'child' END,
        'Record '||(i%12), i%4<2, '2026-12-'||printf('%02d', i%10+1), '2026-12-'||printf('%02d', i%12+1), '["log"]'
      FROM seed;
      INSERT INTO memo_contents(memo_id, content_json, content_markdown, content_text, content_hash)
        SELECT id, '{}', '', '', '' FROM memos WHERE workspace_id='ws';
    `);
    files.filter((file) => file >= "migrations/0098").forEach(apply);
    const db = createSelfHostedStorageAdapter(sqlite, "/tmp/unused-all-notes").db;
    while (await backfillMemoTitleFeed(db)) {}
    const user = { actorType: "user", actorId: "alice" };
    const input = { workspaceId: "ws", userId: user.actorId, scope: "all-notes" };
    const books = (userId) => listNotebooks(db, "ws", undefined, userId);
    const setHidden = (id, hiddenFromAllNotes) => updateNotebookRecord(db, "ws", id, { hiddenFromAllNotes }, user);
    const count = async (options) => (await listMemos(db, { ...input, limit: 1, ...options })).totalCount;
    const before = (await books("alice")).find((book) => book.id === "parent");
    expect(before.hiddenFromAllNotes).toBe(false);
    expect(await count({})).toBe(320);
    expect(await setHidden("parent", true)).toMatchObject({ hiddenFromAllNotes: true, updatedAt: before.updatedAt });
    expect((await books("alice")).find((book) => book.id === "parent").hiddenFromAllNotes).toBe(true);
    expect((await books("bob")).every((book) => !book.hiddenFromAllNotes)).toBe(true);
    expect(await count({ userId: "bob" })).toBe(320);
    expect(await count({ scope: undefined })).toBe(320);
    expect(await count({ notebookId: "parent" })).toBe(160);
    expect(await count({ notebookId: "parent", includeNotebookDescendants: true })).toBe(320);
    expect(await count({ filter: "pinned" })).toBe(80);
    // Search, tags and trash started from All notes still reach hidden notebooks.
    expect(await count({ query: "Record" })).toBe(320);
    expect(await count({ tag: "log" })).toBe(320);
    // API tokens and MCP have no account preference.
    expect(await count({ userId: undefined })).toBe(320);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM mobile_sync_changes WHERE entity_type='notebook' AND entity_id='parent' ORDER BY id DESC").get().n).toBeGreaterThan(1);
    for (const sort of ["updated-desc", "created-desc", "title-asc", "title-desc"]) {
      const expected = await listMemos(db, { workspaceId: "ws", notebookId: "child", sort, limit: 200 });
      sqlite.reads.length = 0;
      const ids = [];
      let cursor;
      do {
        const page = await listMemos(db, { ...input, sort, cursor, limit: 23, includeTotal: !cursor });
        expect(page.totalCount).toBe(cursor ? undefined : 160);
        ids.push(...page.memos.map(({ id }) => id));
        expect(ids.length).toBeLessThanOrEqual(160);
        cursor = page.nextCursor;
      } while (cursor);
      expect(ids).toEqual(expected.memos.map(({ id }) => id));
      expect(sqlite.reads.filter((sql) => sql.startsWith("SELECT COUNT(*)"))).toHaveLength(1);
    }
    await setHidden("child", true);
    expect(await count({})).toBe(0);
    await setHidden("parent", false);
    expect(await count({})).toBe(160);
    await setHidden("child", false);
    expect(await count({})).toBe(320);
    expect(sqlite.query("SELECT * FROM all_notes_hidden_notebooks").all()).toEqual([]);
  } finally {
    sqlite.close();
  }
});

test("hiding a notebook adds one small lookup to a page and no scan of notes", async () => {
  const plan = (sqlite, sql) => {
    const statement = sqlite.query(`EXPLAIN QUERY PLAN ${sql}`);
    return statement.all(...Array(statement.paramsCount).fill(null)).map((step) => step.detail);
  };
  const sqlite = new TracedDatabase(":memory:");
  try {
    for (const file of migrationFiles()) sqlite.exec(readFileSync(file, "utf8"));
    const db = createSelfHostedStorageAdapter(sqlite, "/tmp/unused-all-notes").db;
    for (const sort of ["updated-desc", "created-desc", "title-asc", "title-desc"]) {
      const steps = [];
      for (const scope of [undefined, "all-notes"]) {
        sqlite.reads.length = 0;
        await listMemos(db, { workspaceId: "ws", userId: "alice", scope, sort, limit: 20, includeTotal: false });
        const lists = sqlite.reads.filter((sql) => sql.includes("ORDER BY"));
        expect(lists).toHaveLength(1);
        steps.push(plan(sqlite, lists[0]));
      }
      const added = steps[1].filter((step) => !steps[0].includes(step));
      expect(added.filter((step) => !/SUBQUERY|BLOOM FILTER|^SEARCH all_notes_hidden_notebooks USING PRIMARY KEY/.test(step))).toEqual([]);
      expect(added.length).toBeGreaterThan(0);
    }
  } finally {
    sqlite.close();
  }
});
