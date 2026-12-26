import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_NOTEBOOK_SEEDS } from "@rtnote/shared/default-workspace-seeds";
import { DEFAULT_MEMO_TEMPLATE_SEEDS } from "@rtnote/shared/memo-template-seeds";
import { fetchRTNoteApp } from "./index.ts";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter.ts";

const migrationFiles = globSync("migrations/*.sql").sort();
const cleanups = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

const createInstance = (variables = {}, prepareBeforeUpgrade) => {
  const directory = mkdtempSync(join(tmpdir(), "rtnote-seed-language-"));
  const sqlite = new Database(":memory:");
  cleanups.push(() => {
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  });
  for (const file of migrationFiles) {
    if (prepareBeforeUpgrade && /0070_/.test(file)) prepareBeforeUpgrade(sqlite);
    sqlite.exec(readFileSync(file, "utf8"));
  }
  const environment = {
    storage: createSelfHostedStorageAdapter(sqlite, directory),
    RTNOTE_ALLOW_UNAUTHENTICATED: "true",
    RTNOTE_RUNTIME: "self-hosted-bun",
    ...variables,
  };
  const request = (path, { language, method = "GET" } = {}) => fetchRTNoteApp(
    new Request(`http://localhost${path}`, {
      method,
      headers: language ? { "Accept-Language": language } : {},
    }),
    environment,
    { waitUntil() {}, passThroughOnException() {} },
  );
  return { sqlite, request };
};

const DEFAULT_SLUGS = DEFAULT_NOTEBOOK_SEEDS.map((seed) => seed.slug);
const notebookNames = (sqlite) => Object.fromEntries(
  sqlite.query("SELECT slug, name FROM notebooks WHERE is_deleted = 0").all()
    .filter((row) => DEFAULT_SLUGS.includes(row.slug))
    .map((row) => [row.slug, row.name]),
);
const seededNotebooks = (locale) =>
  Object.fromEntries(DEFAULT_NOTEBOOK_SEEDS.map((seed) => [seed.slug, seed.names[locale]]));
const templateNames = (sqlite) => sqlite
  .query("SELECT name FROM memo_templates WHERE workspace_id = 'ws_default'").all().map((row) => row.name).sort();
const seededTemplates = (locale) =>
  DEFAULT_MEMO_TEMPLATE_SEEDS.map((seed) => seed.translations[locale].title).sort();
const welcomeTitle = (sqlite) => sqlite.query("SELECT title FROM memos WHERE id = 'memo_welcome'").get()?.title;

describe("an instance without a login", () => {
  test("shows the seeded notebooks, templates and welcome note in the visitor's language", async () => {
    for (const [language, locale, title] of [
      ["en-US,en;q=0.9", "en-US", "Welcome to RTNote"],
      [undefined, "en-US", "Welcome to RTNote"],
      ["pl-PL,pl;q=0.9", "pl", "Witaj w RTNote"],
    ]) {
      const { sqlite, request } = createInstance();
      const response = await request("/api/v1/notebooks", { language });
      const { notebooks } = await response.json();

      expect(response.status).toBe(200);
      expect(notebooks.map((notebook) => notebook.name)).toContain(seededNotebooks(locale).inbox);
      expect(notebookNames(sqlite)).toEqual(seededNotebooks(locale));
      expect(templateNames(sqlite)).toEqual(seededTemplates(locale));
      expect(welcomeTitle(sqlite)).toBe(title);
    }
  });

  test("settles the language once when a page loads with parallel requests", async () => {
    const { sqlite, request } = createInstance();
    const paths = ["/api/v1/notebooks", "/api/v1/memos?limit=20", "/api/v1/templates", "/api/v1/tags"];
    const responses = await Promise.all(paths.map((path) => request(path, { language: "en-US" })));
    await request("/api/v1/notebooks", { language: "ja" });

    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200]);
    expect(notebookNames(sqlite)).toEqual(seededNotebooks("en-US"));
    expect(welcomeTitle(sqlite)).toBe("Welcome to RTNote");
  });

  test("a health check does not choose the language", async () => {
    const { sqlite, request } = createInstance();
    expect((await request("/api/health")).status).toBe(200);
    expect(notebookNames(sqlite)).toEqual(seededNotebooks("zh-CN"));
  });

  test("keeps what the owner renamed, edited or deleted before this ran", async () => {
    const { sqlite, request } = createInstance();
    const deleted = DEFAULT_MEMO_TEMPLATE_SEEDS[0].translations["zh-CN"].title;
    const edited = DEFAULT_MEMO_TEMPLATE_SEEDS[1].translations["zh-CN"].title;
    sqlite.query("UPDATE notebooks SET name = 'My inbox' WHERE slug = 'inbox'").run();
    sqlite.query("UPDATE notebooks SET is_deleted = 1 WHERE slug = 'personal-life'").run();
    sqlite.query("DELETE FROM memo_templates WHERE name = ?").run(deleted);
    sqlite.query("UPDATE memo_templates SET content_markdown = 'Mine' WHERE name = ?").run(edited);
    sqlite.query("UPDATE memos SET title = 'My note', updated_by = 'user' WHERE id = 'memo_welcome'").run();

    await request("/api/v1/notebooks", { language: "en-US" });

    const { "personal-life": _deleted, ...kept } = seededNotebooks("en-US");
    expect(notebookNames(sqlite)).toEqual({ ...kept, inbox: "My inbox" });
    expect(templateNames(sqlite)).toHaveLength(DEFAULT_MEMO_TEMPLATE_SEEDS.length - 1);
    expect(templateNames(sqlite)).toContain(edited);
    expect(welcomeTitle(sqlite)).toBe("My note");
  });

  test("leaves an older installation that already holds notes unchanged", async () => {
    const { sqlite, request } = createInstance({}, (database) => {
      database.exec("INSERT INTO memos (id, notebook_id, title, excerpt) VALUES ('memo_mine', 'nb_inbox', 'Mine', 'Mine')");
    });
    await request("/api/v1/notebooks", { language: "en-US" });
    expect(notebookNames(sqlite)).toEqual(seededNotebooks("zh-CN"));
  });
});

describe("a public demo", () => {
  const demo = { RTNOTE_DEMO_MODE: "true" };

  test("is English whatever language the first visitor uses", async () => {
    const { sqlite, request } = createInstance(demo);
    await request("/api/v1/notebooks", { language: "zh-CN" });
    expect(notebookNames(sqlite)).toEqual(seededNotebooks("en-US"));
    expect(templateNames(sqlite)).toEqual(seededTemplates("en-US"));
  });

  test("the reset repairs a demo that kept the Chinese templates and removes visitors' changes", async () => {
    const { sqlite, request } = createInstance(demo);
    // Earlier versions dropped the pending row at sign-in without localizing.
    sqlite.exec("DELETE FROM workspace_seed_localizations");
    sqlite.query("UPDATE memo_templates SET name = 'Visitor text' WHERE name = ?")
      .run(DEFAULT_MEMO_TEMPLATE_SEEDS[0].translations["zh-CN"].title);

    expect((await request("/api/v1/demo/reset", { method: "POST" })).status).toBe(200);

    expect(templateNames(sqlite)).toEqual(seededTemplates("en-US"));
    expect(notebookNames(sqlite)).toEqual(seededNotebooks("en-US"));
    const han = /[\u4e00-\u9fff]/;
    const visible = [
      ...sqlite.query("SELECT name AS text FROM notebooks UNION ALL SELECT title FROM memos").all(),
      ...sqlite.query("SELECT name || title || description || content_markdown AS text FROM memo_templates").all(),
    ];
    expect(visible.filter((row) => han.test(row.text))).toEqual([]);
  });
});
