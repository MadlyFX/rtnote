import { describe, expect, test } from "bun:test";
import { NoteImportSession, MemoryImportIndex } from "../packages/shared/src/note-import/index.ts";
import { importOriginKey } from "../packages/shared/src/note-import/origins.ts";
import { executeNoteImport } from "../apps/web/src/lib/note-import/execute.ts";
import { convertImportEnml } from "../apps/web/src/lib/note-import/enml.ts";
import { startImportTarget as target } from "./helpers/note-import-target.mjs";

describe("Markdown folder import through the real API", () => {
  for (const keepRoot of [true, false]) test(`generic Markdown imports reciprocal links and folders (keep root: ${keepRoot})`, async () => {
    const { client, db } = await target();
    const { notebook: targetNotebook } = await client.createNotebook({ name: "Migration" });
    const files = [
      ["A.md", "[Plan][plan]\n\n[plan]: <Project A/Plan.markdown>"],
      ["Project A/Plan.markdown", "[Back](../A.md)\n\n![Picture](assets/Picture%201.svg)\n\n[Missing](missing.pdf)"],
      ["Project B/Plan.markdown", "Different note"],
      ["assets/Picture 1.svg", '<svg xmlns="http://www.w3.org/2000/svg"><text>Root</text></svg>'],
      ["Project A/assets/Picture 1.svg", '<svg xmlns="http://www.w3.org/2000/svg"><text>Local</text></svg>'],
    ].map(([path, content]) => ({ path, file: new File([content], path.split("/").at(-1)), expandArchive: false }));
    const session = new NoteImportSession("markdown", files, new MemoryImportIndex(), crypto.randomUUID(), { markdownRootName: keepRoot ? "Papers" : undefined });
    const before = db.query("SELECT COUNT(*) AS n FROM memos").get().n;
    expect(await session.scan()).toMatchObject({ notes: 3, notebooks: keepRoot ? 3 : 2, resources: 1, errors: 0 });
    expect(await session.index.page("issue")).toContainEqual(expect.objectContaining({ code: "missingAttachment", path: "Project A/Plan.markdown", detail: "missing.pdf" }));
    expect(db.query("SELECT COUNT(*) AS n FROM memos").get().n).toBe(before);
    const options = { reader: session, index: session.index, client, parentId: targetNotebook.id, convertEnml: convertImportEnml };
    expect(await executeNoteImport(options)).toMatchObject({ completed: 3, resources: 1, failed: 0 });
    const states = new Map((await session.index.page("result")).map(state => [state.path, state]));
    const a = states.get("A.md");
    const b = states.get("Project A/Plan.markdown");
    expect((await client.getMemo(a.memo.id)).memo.contentMarkdown).toContain(`#memo=${b.memo.id}`);
    const linked = (await client.getMemo(b.memo.id)).memo;
    expect(linked.contentMarkdown).toContain(`[Back](#memo=${a.memo.id})`);
    expect(linked.contentMarkdown).toContain("[Missing](missing.pdf)");
    expect(await (await client.getResourceBlob(b.urls["Project A/assets/Picture 1.svg"])).text()).toContain("Local");
    const { notebooks } = await client.listNotebooks();
    const newRoot = keepRoot ? notebooks.find(nb => nb.name === "Papers" && nb.parentId === targetNotebook.id) : targetNotebook;
    expect(a.memo.notebookId).toBe(newRoot.id);
    expect(notebooks.find(nb => nb.id === b.memo.notebookId)).toMatchObject({ name: "Project A", parentId: newRoot.id });
    expect(await executeNoteImport(options)).toMatchObject({ completed: 3, resources: 1, failed: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM memos").get().n).toBe(before + 3);
    await session.close(); db.close();
  });

  test("generic Markdown imports local HTML images and reports missing ones", async () => {
    const { client, db } = await target();
    const { notebook } = await client.createNotebook({ name: "Destination" });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>Imported</text></svg>';
    const remote = '<img src="https://example.com/remote.svg" data-image-align="center" width="50%">';
    const code = '```html\n<img src="assets/example.svg">\n```';
    const body = [
      '<img src="assets/picture.svg" alt="Picture" width="400">',
      '<img src="assets/missing.svg" alt="Missing">',
      remote,
      code,
    ].join("\n\n");
    const files = [
      { path: "A.md", file: new File([body], "A.md") },
      { path: "assets/picture.svg", file: new File([svg], "picture.svg") },
    ];
    const session = new NoteImportSession("markdown", files, new MemoryImportIndex());
    expect(await session.scan()).toMatchObject({ notes: 1, resources: 1, warnings: 1, errors: 0 });
    expect(await session.index.page("issue")).toContainEqual(expect.objectContaining({
      code: "missingAttachment", path: "A.md", detail: "assets/missing.svg",
    }));
    const result = await executeNoteImport({ reader: session, index: session.index, client, parentId: notebook.id, convertEnml: convertImportEnml });
    expect(result).toMatchObject({ completed: 1, resources: 1, failed: 0 });
    const [state] = await session.index.page("result");
    const { memo } = await client.getMemo(state.memo.id);
    const imageUrl = state.urls["assets/picture.svg"];
    expect(memo.contentMarkdown).toContain(`![Picture](${imageUrl})`);
    expect(memo.contentMarkdown).toContain("![Missing](assets/missing.svg)");
    expect(memo.contentMarkdown).toContain(remote);
    expect(memo.contentMarkdown).toContain(code);
    expect(await (await client.getResourceBlob(imageUrl)).text()).toBe(svg);
    await session.close(); db.close();
  });

  test("generic Markdown can reuse preflight after cancellation before any write and deletion of the destination", async () => {
    const { client, db } = await target();
    const { notebook: original } = await client.createNotebook({ name: "Original destination" });
    const { notebook: replacement } = await client.createNotebook({ name: "Replacement destination" });
    const session = new NoteImportSession("markdown", [{ path: "A.md", file: new File(["Body"], "A.md") }], new MemoryImportIndex(), crypto.randomUUID(), { markdownRootName: "Selected folder" });
    expect(await session.scan()).toMatchObject({ notes: 1, notebooks: 1, errors: 0 });
    const options = { reader: session, index: session.index, client, parentId: original.id, convertEnml: convertImportEnml };
    const abort = new AbortController();
    expect(await executeNoteImport({
      ...options, signal: abort.signal,
      pauseSync: async () => { abort.abort(); return () => {}; },
    })).toMatchObject({ cancelled: true, completed: 0, failed: 0 });
    await client.deleteNotebook(original.id);
    await expect(executeNoteImport(options)).rejects.toThrow("missingParent");
    expect(await session.index.count("folderResult")).toBe(0);
    expect(await session.index.count("result")).toBe(0);
    expect((await client.listNotebooks()).notebooks.some(notebook => notebook.name === "Selected folder")).toBe(false);
    expect(await executeNoteImport({ ...options, parentId: replacement.id })).toMatchObject({ completed: 1, failed: 0 });
    expect((await client.listNotebooks()).notebooks).toContainEqual(expect.objectContaining({ name: "Selected folder", parentId: replacement.id }));
    await session.close(); db.close();
  });

  for (const keepRoot of [false, true]) test(`generic Markdown retains the destination after a write (keep root: ${keepRoot})`, async () => {
    const { client, db, intercept } = await target();
    const { notebook: original } = await client.createNotebook({ name: "Original destination" });
    const { notebook: replacement } = await client.createNotebook({ name: "Replacement destination" });
    const session = new NoteImportSession("markdown", [{ path: "A.md", file: new File(["Body"], "A.md") }], new MemoryImportIndex(), crypto.randomUUID(), { markdownRootName: keepRoot ? "Selected folder" : undefined });
    await session.scan();
    intercept(async (url, init) => {
      if (!new URL(url).pathname.endsWith("/imports/memos")) return fetch(url, init);
      if (keepRoot) return new Response(null, { status: 503 });
      await fetch(url, init);
      throw new TypeError("Controlled lost creation response");
    });
    const options = { reader: session, index: session.index, client, parentId: original.id, convertEnml: convertImportEnml };
    expect(await executeNoteImport(options)).toMatchObject({ completed: 0, failed: 1 });
    expect(await session.index.count("result")).toBe(0);
    intercept(null);
    await expect(executeNoteImport({ ...options, parentId: replacement.id })).rejects.toThrow("destinationChanged");
    expect(await executeNoteImport(options)).toMatchObject({ completed: 1, failed: 0 });
    const [state] = await session.index.page("result");
    const { notebooks } = await client.listNotebooks();
    expect(state.memo.notebookId).toBe(keepRoot ? notebooks.find(notebook => notebook.name === "Selected folder" && notebook.parentId === original.id)?.id : original.id);
    await session.close(); db.close();
  });

  test("generic Markdown repairs forward links after a target fails and is retried", async () => {
    const { client, db, intercept } = await target();
    const { notebook } = await client.createNotebook({ name: "Destination" });
    const files = [["A.md", "[Second](B.md)"], ["B.md", "[First](A.md)"]]
      .map(([path, content]) => ({ path, file: new File([content], path) }));
    const session = new NoteImportSession("markdown", files, new MemoryImportIndex());
    expect(await session.scan()).toMatchObject({ notes: 2, notebooks: 0, errors: 0 });
    const options = { reader: session, index: session.index, client, parentId: notebook.id, convertEnml: convertImportEnml };
    intercept((url, init) => new URL(url).pathname.endsWith("/imports/memos") && JSON.parse(init.body).items[0].title === "B"
      ? new Response(null, { status: 503 })
      : undefined);
    expect(await executeNoteImport(options)).toMatchObject({ failed: 1 });
    const [original] = await session.index.page("result");
    expect((await client.getMemo(original.memo.id)).memo.contentMarkdown).toContain("[Second](B.md)");
    intercept(null);
    expect(await executeNoteImport(options)).toMatchObject({ completed: 2, failed: 0 });
    const [a, b] = await session.index.page("result");
    expect(a.memo.id).toBe(original.memo.id);
    expect((await client.getMemo(a.memo.id)).memo.contentMarkdown).toContain(`[Second](#memo=${b.memo.id})`);
    expect((await client.getMemo(b.memo.id)).memo.contentMarkdown).toContain(`[First](#memo=${a.memo.id})`);
    await session.close(); db.close();
  });

  test("generic Markdown reports an unsupported server before creating the source folder", async () => {
    const { client, db, intercept } = await target();
    const files = [{ path: "Single.md", file: new File(["Body"], "Single.md") }];
    const session = new NoteImportSession("markdown", files, new MemoryImportIndex(), crypto.randomUUID(), { markdownRootName: "Unwritten" });
    expect(await session.scan()).toMatchObject({ notes: 1, notebooks: 1, errors: 0 });
    const notebooks = (await client.listNotebooks()).notebooks.length;
    intercept(url => new URL(url).pathname.endsWith("/imports/capabilities")
      ? Response.json({ protocolVersion: 1, formats: ["obsidian"] })
      : undefined);
    await expect(executeNoteImport({ reader: session, index: session.index, client, convertEnml: convertImportEnml })).rejects.toThrow("unsupportedImportServer");
    expect((await client.listNotebooks()).notebooks).toHaveLength(notebooks);
    expect((await session.index.page("result")).length).toBe(0);
    await session.close(); db.close();
  });

  test("generic Markdown preserves a concurrent edit and connects other imported notes", async () => {
    const { client, db, intercept } = await target();
    const { notebook } = await client.createNotebook({ name: "Destination" });
    const files = [["A.md", "[Second](B.md)"], ["B.md", "Target"], ["C.md", "[Second](B.md)"]].map(
      ([path, content]) => ({ path, file: new File([content], path) }),
    );
    const session = new NoteImportSession("markdown", files, new MemoryImportIndex());
    await session.scan();
    let changed = false;
    intercept(async (url, init) => {
      if (!changed && init?.method === "PATCH" && /\/memos\/[^/]+$/.test(new URL(url).pathname)) {
        changed = true;
        const id = new URL(url).pathname.split("/").at(-1);
        const { memo } = await client.getMemo(id);
        const { editSession } = await client.createMemoEditSession(id);
        await client.updateMemo(id, { contentMarkdown: "Human edit", expectedRevision: memo.revision, expectedContentHash: memo.contentHash, editSessionId: editSession.id });
      }
      return fetch(url, init);
    });
    const opts = { reader: session, index: session.index, client, parentId: notebook.id, convertEnml: convertImportEnml };
    expect(await executeNoteImport(opts)).toMatchObject({ completed: 2, failed: 1, failure: { message: "importConflict" } });
    const [a, b, c] = await session.index.page("result");
    expect((await client.getMemo(a.memo.id)).memo.contentMarkdown).toBe("Human edit");
    expect((await client.getMemo(c.memo.id)).memo.contentMarkdown).toBe(`[Second](#memo=${b.memo.id})`);
    await session.close(); db.close();
  });

  test("generic Markdown reconciles a committed link update after the response is lost", async () => {
    const { client, db, intercept } = await target();
    const { notebook } = await client.createNotebook({ name: "Destination" });
    const files = [["A.md", "[Second](B.md)"], ["B.md", "Target"]].map(
      ([path, content]) => ({ path, file: new File([content], path) }),
    );
    const session = new NoteImportSession("markdown", files, new MemoryImportIndex());
    await session.scan();
    let linkWrites = 0;
    intercept(async (url, init) => {
      const response = await fetch(url, init);
      if (init?.method === "PATCH" && /\/memos\/[^/]+$/.test(new URL(url).pathname) && ++linkWrites === 1) {
        throw new TypeError("Controlled lost response");
      }
      return response;
    });
    const opts = { reader: session, index: session.index, client, parentId: notebook.id, convertEnml: convertImportEnml };
    expect(await executeNoteImport(opts)).toMatchObject({ failed: 1, failure: { uncertain: true } });
    expect(await executeNoteImport(opts)).toMatchObject({ completed: 2, failed: 0 });
    const [a, b] = await session.index.page("result");
    expect((await client.getMemo(a.memo.id)).memo.contentMarkdown).toBe(`[Second](#memo=${b.memo.id})`);
    expect(linkWrites).toBe(1);
    await session.close(); db.close();
  });

  for (const unreferencedName of ["markdown:destinationRequired", "note:asset.txt"]) {
    test(`generic Markdown treats ${unreferencedName} as a source filename`, async () => {
      const { client, db } = await target();
      const { notebook } = await client.createNotebook({ name: "Destination" });
      const files = [["A.md", "[Attachment](asset.txt)"], ["asset.txt", "real attachment"], [unreferencedName, "unreferenced"]].map(
        ([path, content]) => ({ path, file: new File([content], path) }),
      );
      const session = new NoteImportSession("markdown", files, new MemoryImportIndex());
      expect(await session.scan()).toMatchObject({ notes: 1, resources: 1, errors: 0 });
      const opts = { reader: session, index: session.index, client, parentId: notebook.id, convertEnml: convertImportEnml };
      expect(await executeNoteImport(opts)).toMatchObject({ completed: 1, resources: 1, failed: 0 });
      const [result] = await session.index.page("result");
      expect(await (await client.getResourceBlob(result.urls["asset.txt"])).text()).toBe("real attachment");
      await session.close(); db.close();
    });
  }

  const text = (path, content) => ({ path, file: new File([content], path.split("/").at(-1)), expandArchive: false });
  const importFiles = async (client, files, options = {}, root = "Notes") => {
    const session = new NoteImportSession("markdown", files, new MemoryImportIndex(), crypto.randomUUID(), { markdownRootName: root });
    const summary = await session.scan();
    const result = await executeNoteImport({ reader: session, index: session.index, client, convertEnml: convertImportEnml, skipImported: true, ...options });
    const states = await session.index.page("result");
    await session.close();
    return { summary, result, states };
  };

  test("a second import skips finished notes, keeps edits, and links to the existing notes", async () => {
    const { client, db } = await target();
    const files = [text("A.md", "First"), text("Sub/B.md", "Second")];
    const first = await importFiles(client, files);
    expect(first.result).toMatchObject({ completed: 2, skipped: 0, failed: 0 });
    const a = first.states.find(state => state.path === "A.md").memo;
    const { editSession } = await client.createMemoEditSession(a.id);
    await client.updateMemo(a.id, { contentMarkdown: "My own edit", expectedRevision: a.revision, expectedContentHash: a.contentHash, editSessionId: editSession.id });
    const notebooks = (await client.listNotebooks()).notebooks.length;
    const memos = () => db.query("SELECT COUNT(*) AS n FROM memos").get().n;
    const before = memos();

    const again = await importFiles(client, files);
    expect(again.result).toMatchObject({ completed: 2, skipped: 2, failed: 0 });
    expect(memos()).toBe(before);
    expect((await client.listNotebooks()).notebooks).toHaveLength(notebooks);
    expect((await client.getMemo(a.id)).memo.contentMarkdown).toBe("My own edit");

    // A new file links to the note from the earlier import; a changed file is a new note.
    const more = await importFiles(client, [files[0], text("Sub/B.md", "Second, changed"), text("C.md", "[A](A.md)")]);
    expect(more.result).toMatchObject({ completed: 3, skipped: 1, failed: 0 });
    expect(memos()).toBe(before + 2);
    const c = more.states.find(state => state.path === "C.md").memo;
    expect((await client.getMemo(c.id)).memo.contentMarkdown).toBe(`[A](#memo=${a.id})`);

    // Copies on purpose, and notes in the trash do not count as imported.
    expect((await importFiles(client, [files[0]], { skipImported: false })).result).toMatchObject({ completed: 1, skipped: 0 });
    expect(memos()).toBe(before + 3);
    const latest = (await client.findImportOrigins("markdown", [importOriginKey("A.md", "First")])).matches[0].memo;
    await client.deleteMemo(latest.id);
    expect((await importFiles(client, [files[0]])).result).toMatchObject({ completed: 1, skipped: 0 });
    db.close();
  });

  test("a note left unfinished by a failed import is imported again, finished ones are not", async () => {
    const { client, db, intercept } = await target();
    const files = [text("A.md", "First"), text("B.md", "![Picture](picture.svg)"), text("picture.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"/>")];
    intercept((url) => new URL(url).pathname.includes("/resource") ? new Response(null, { status: 503 }) : undefined);
    expect((await importFiles(client, files)).result).toMatchObject({ completed: 1, failed: 1, failure: { path: "B.md" } });
    intercept(null);
    expect((await importFiles(client, files)).result).toMatchObject({ completed: 2, skipped: 1, resources: 1, failed: 0 });
    db.close();
  });

  test("origins stay inside their workspace and never point at a foreign note", async () => {
    const { client, db } = await target();
    db.exec("INSERT INTO workspaces (id, name, is_personal) VALUES ('ws_other', 'Other', 0); INSERT INTO notebooks (id, name, slug, workspace_id) VALUES ('nb_other', 'Other', 'other', 'ws_other'); INSERT INTO memos (id, notebook_id, workspace_id, title) VALUES ('memo_other', 'nb_other', 'ws_other', 'Private')");
    const key = "0".repeat(32);
    await client.recordImportOrigins("markdown", [{ key, memoId: "memo_other" }]);
    expect(db.query("SELECT COUNT(*) AS n FROM memo_import_sources").get().n).toBe(0);
    expect((await client.findImportOrigins("markdown", [key])).matches).toEqual([]);
    await expect(client.findImportOrigins("markdown", ["not-a-key"])).rejects.toMatchObject({ status: 400 });
    db.close();
  });

  test("folders called inbox and front matter dates and tags import like other notes", async () => {
    const { client, db } = await target();
    const note = "---\ntitle: Trip plan\ntags: [travel, summer]\ncreated: 2021-05-06T07:08:09Z\nupdated: 2022-05-06T07:08:09Z\n---\nPack light";
    const { result, states } = await importFiles(client, [text("Inbox/A.md", note), text("inbox 2/B.md", "Body")], {}, "inbox");
    expect(result).toMatchObject({ completed: 2, failed: 0 });
    const { notebooks } = await client.listNotebooks();
    const root = notebooks.filter(notebook => notebook.name === "inbox");
    expect(root).toHaveLength(1);
    expect(notebooks.find(notebook => notebook.name === "Inbox" && notebook.parentId === root[0].id)).toBeDefined();
    const { memo } = await client.getMemo(states.find(state => state.path === "Inbox/A.md").memo.id);
    expect(memo).toMatchObject({ title: "Trip plan", createdAt: "2021-05-06T07:08:09.000Z", updatedAt: "2022-05-06T07:08:09.000Z" });
    expect(memo.tags).toEqual(expect.arrayContaining(["travel", "summer"]));
    expect(memo.contentJson.type).toBe("doc");
    db.close();
  });

  test("one bad file, a long title or an escaping link does not block the folder", async () => {
    const { client, db } = await target();
    const long = "t".repeat(200);
    const { summary, result, states } = await importFiles(client, [
      text("Broken.md", "---\ntitle: [unclosed\n---\nBody"),
      text("Long.md", `---\ntitle: ${long}\n---\nBody`),
      text(`${"f".repeat(100)}/Escape.md`, "[x](../../../../etc/passwd) ![y](file:///etc/passwd)\n\n<script>alert(1)</script>"),
      text("empty.pdf", ""),
      text("Empty attachment.md", "[file](empty.pdf)"),
    ]);
    expect(summary).toMatchObject({ notes: 4, errors: 0 });
    expect(result).toMatchObject({ completed: 4, failed: 0, resources: 0 });
    const read = async path => (await client.getMemo(states.find(state => state.path.endsWith(path)).memo.id)).memo;
    expect((await read("Broken.md")).contentMarkdown).toContain("Body");
    expect((await read("Long.md")).title).toBe("t".repeat(160));
    const escape = await read("Escape.md");
    expect(escape.contentMarkdown).toContain("etc/passwd");
    expect(JSON.stringify(escape.contentJson)).toContain('"text":"<script>alert(1)</script>"');
    expect((await read("Empty attachment.md")).contentMarkdown).toBe("[file](empty.pdf)");
    db.close();
  });
});
