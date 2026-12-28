import { expect, test } from "bun:test";
import { deleteSelectedResources } from "../apps/web/src/lib/assets-selection.ts";
import { startImportTarget } from "./helpers/note-import-target.mjs";

const setup = async () => {
  const { client, db, env, intercept } = await startImportTarget();
  const { notebook } = await client.createNotebook({ name: "Work" });
  const create = async (title, contentMarkdown = "Body") => (await client.createMemo({ notebookId: notebook.id, title, contentMarkdown })).memo;
  const upload = async (memo, name) => (await client.uploadMemoResource(memo.id, new File([name], name, { type: "text/plain" }))).resource;
  const write = async (memo, contentMarkdown) => {
    const { memo: current } = await client.getMemo(memo.id);
    const { editSession } = await client.createMemoEditSession(memo.id);
    return client.updateMemo(memo.id, { contentMarkdown, expectedRevision: current.revision, expectedContentHash: current.contentHash, editSessionId: editSession.id });
  };
  return { client, db, env, intercept, create, upload, write };
};

test("usage covers the owner note, other notes, the trash and older versions", async () => {
  const { client, db, create, upload, write } = await setup();
  const owner = await create("Owner");
  const [shown, shared, older, unused] = await Promise.all(["shown.txt", "shared.txt", "older.txt", "unused.txt"].map(name => upload(owner, name)));
  // Snapshots are taken at most every five minutes, so store the older version directly.
  db.query("INSERT INTO memo_revisions (id, memo_id, revision, content_json, content_hash) VALUES ('rev_old', ?, 900, ?, 'old')")
    .run(owner.id, JSON.stringify({ type: "doc", content: [{ type: "attachment", attrs: { url: older.url } }] }));
  await write(owner, `[shown](${shown.url})`);
  await create("Other", `[shared](${shared.url})`);
  const trashed = await create("Trashed", `[shared](${shared.url})`);
  await client.deleteMemo(trashed.id);
  db.exec("INSERT INTO workspaces (id, name, is_personal) VALUES ('ws_other', 'Other', 0); INSERT INTO notebooks (id, name, slug, workspace_id) VALUES ('nb_other', 'Other', 'other', 'ws_other'); INSERT INTO memos (id, notebook_id, workspace_id, title) VALUES ('memo_other', 'nb_other', 'ws_other', 'Private'); INSERT INTO resources (id, memo_id, kind, mime_type, filename, byte_size, object_key) VALUES ('res_other', 'memo_other', 'attachment', 'text/plain', 'x', 1, 'x')");

  const { usage } = await client.getResourceUsage([shown.id, shared.id, older.id, unused.id, "res_other", "missing"]);
  expect(usage.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
    { id: shown.id, noteCount: 1, inOlderVersions: false },
    { id: shared.id, noteCount: 2, inOlderVersions: false },
    { id: older.id, noteCount: 0, inOlderVersions: true },
    { id: unused.id, noteCount: 0, inOlderVersions: false },
  ].sort((a, b) => a.id.localeCompare(b.id)));
  db.close();
});

test("more than 100 attachments are looked up and deleted, and a partial failure can be retried", async () => {
  const { client, db, env, create, upload } = await setup();
  const owner = await create("Owner");
  const ids = [];
  for (let i = 0; i < 120; i++) ids.push((await upload(owner, `${i}.txt`)).id);
  expect((await client.getResourceUsage(ids)).usage).toHaveLength(120);
  await expect(client.getResourceUsage(Array.from({ length: 501 }, (_, i) => `res_${i}`))).rejects.toMatchObject({ status: 400 });

  const remove = env.storage.resources.delete.bind(env.storage.resources);
  let calls = 0;
  env.storage.resources.delete = async (key) => { if (++calls % 10 === 0) throw new Error("Storage unavailable"); return remove(key); };
  const first = await deleteSelectedResources({ resourceIds: ids, deleteResource: client.deleteResource });
  expect(first.deletedIds).toHaveLength(108);
  expect(first.failed).toHaveLength(12);
  const ownIds = async () => (await client.listResources()).resources.filter(resource => resource.memoId === owner.id).map(resource => resource.id).sort();
  const listed = await ownIds();
  expect(listed).toEqual(first.failed.map(item => item.id).sort());
  env.storage.resources.delete = remove;
  const second = await deleteSelectedResources({ resourceIds: first.failed.map(item => item.id), deleteResource: client.deleteResource });
  expect(second.failed).toEqual([]);
  expect(await ownIds()).toEqual([]);
  db.close();
}, 30_000);
