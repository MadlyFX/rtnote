import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { startImportTarget } from "./helpers/note-import-target.mjs";

const PART = 5 * 1024 * 1024;
const FILE = new Uint8Array(2 * PART + 3).map((_, index) => (index * 31) % 251);

const setup = async () => {
  const target = await startImportTarget();
  const { notebooks } = await target.client.listNotebooks();
  const { memo } = await target.client.createMemo({ notebookId: notebooks[0].id, title: "Uploads", contentMarkdown: "" });
  const directory = join(dirname(target.db.filename), "resources");
  /** Files on disk that belong to unfinished uploads. */
  const storedParts = async () => existsSync(join(directory, ".uploads"))
    ? (await readdir(join(directory, ".uploads"), { recursive: true })).filter((name) => name.endsWith(".part")).length
    : 0;
  const objects = async () => (await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isFile() && !entry.parentPath.includes(".uploads")).length;
  let session = null;
  const requests = [];
  const upload = (bytes = FILE) => target.client.uploadMemoResourceParts(memo.id, {
    filename: "video.bin", mimeType: "application/octet-stream", byteSize: bytes.byteLength,
    readPart: async (start, end) => bytes.slice(start, end),
    resume: { session, onCreated: (created) => { session = created; }, onDiscarded: () => { session = null; } },
  });
  /** `answer` may replace a response; the request itself is recorded either way. */
  const watch = (answer = () => undefined) => {
    requests.length = 0;
    target.intercept((url, init) => {
      const call = `${init?.method ?? "GET"} ${new URL(url).pathname.replace("/api/v1", "")}`;
      requests.push(call);
      return answer(call, () => fetch(url, init));
    });
  };
  const interrupt = async () => {
    watch((call) => call.endsWith("/parts/2") ? Promise.reject(new TypeError("network dropped")) : undefined);
    await expect(upload()).rejects.toThrow("network dropped");
    watch();
  };
  const download = async (resource) => new Uint8Array(await (await target.client.getResourceBlob(resource.url)).arrayBuffer());
  return { ...target, memo, upload, watch, interrupt, download, requests, storedParts, objects, get session() { return session; } };
};
const parts = (requests) => requests.filter((call) => call.startsWith("PUT")).map((call) => call.at(-1));
const count = (db, table) => db.query(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test("continues an interrupted upload and stores the exact file", async () => {
  const t = await setup();
  await t.interrupt();
  expect(await t.storedParts()).toBe(1);
  const { resource } = await t.upload();
  expect(parts(t.requests)).toEqual(["2", "3"]);
  expect(Buffer.compare(await t.download(resource), FILE)).toBe(0);
  expect(count(t.db, "resource_uploads")).toBe(0);
  expect(await t.storedParts()).toBe(0);
});

test("a different file of the same size replaces the parts already sent", async () => {
  const t = await setup();
  await t.interrupt();
  const other = FILE.slice().fill(7);
  const { resource } = await t.upload(other);
  expect(parts(t.requests)).toEqual(["1", "2", "3"]);
  expect(Buffer.compare(await t.download(resource), other)).toBe(0);
});

test("only the user or token that started an upload can see, continue or remove it", async () => {
  const t = await setup();
  await t.interrupt();
  const path = `/api/v1/resource-uploads/${t.session.uploadId}`;
  const owner = t.db.query("SELECT created_by_type, created_by_id FROM resource_uploads").get();
  expect(owner.created_by_type).toBe("user");
  t.db.query("UPDATE resource_uploads SET created_by_type = 'user', created_by_id = 'user_other'").run();
  await expect(t.client.getResourceUploadStatus(t.session.uploadId)).rejects.toMatchObject({ status: 404 });
  const base = t.baseUrl;
  for (const [method, suffix, body] of [["PUT", "/parts/2", FILE.slice(PART, 2 * PART)], ["POST", "/complete", "{}"]]) {
    const response = await fetch(new URL(path + suffix, base), { method, body });
    expect(response.status).toBe(404);
    await response.body?.cancel();
  }
  await fetch(new URL(path, base), { method: "DELETE" });
  expect(count(t.db, "resource_uploads")).toBe(1);
  expect(await t.storedParts()).toBe(1);
});

test("a session from an older server still completes but cannot be resumed", async () => {
  const t = await setup();
  await t.interrupt();
  t.db.query("UPDATE resource_uploads SET created_by_type = NULL, created_by_id = NULL").run();
  const { uploadId } = t.session;
  await expect(t.client.getResourceUploadStatus(uploadId)).rejects.toMatchObject({ status: 404 });
  const path = `/api/v1/resource-uploads/${uploadId}`;
  for (const [suffix, bytes] of [["2", FILE.slice(PART, 2 * PART)], ["3", FILE.slice(2 * PART)]]) {
    expect((await fetch(new URL(`${path}/parts/${suffix}`, t.baseUrl), { method: "PUT", body: bytes })).status).toBe(200);
  }
  expect((await fetch(new URL(`${path}/complete`, t.baseUrl), { method: "POST", body: "{}" })).status).toBe(201);
});

test("two completions at once store the file once and keep it", async () => {
  const t = await setup();
  await t.interrupt();
  // The first answer is lost while the client asks a second time.
  let raced = null;
  t.watch((call, send) => {
    if (!call.endsWith("/complete") || raced) return undefined;
    raced = Promise.all([send(), send()]);
    return raced.then(([first]) => first);
  });
  const { resource } = await t.upload().catch(async () => (await t.client.listResources()).resources.map((item) => ({ resource: item }))[0]);
  const statuses = (await raced).map((response) => response.status).sort();
  expect(statuses[0]).toBe(201);
  expect(statuses[1]).toBeGreaterThanOrEqual(400);
  expect(statuses[1]).toBeLessThan(500);
  expect(Buffer.compare(await t.download(resource), FILE)).toBe(0);
});

test("a commit the database refuses ends the session, and cleanup removes its object later", async () => {
  const t = await setup();
  const objects = await t.objects();
  t.db.exec("CREATE TRIGGER refuse BEFORE INSERT ON resources BEGIN SELECT RAISE(ABORT, 'refused'); END");
  await expect(t.upload()).rejects.toMatchObject({ status: 500 });
  // The object is kept for now: the commit could still arrive late.
  expect(await t.objects()).toBe(objects + 1);
  const { id } = t.db.query("SELECT id FROM resource_uploads").get();
  await expect(t.client.getResourceUploadStatus(id)).rejects.toMatchObject({ status: 410 });
  t.db.exec("DROP TRIGGER refuse");
  t.db.query("UPDATE resource_uploads SET expires_at = ?").run(new Date(Date.now() - 61 * 60 * 1000).toISOString());
  const { resource } = await t.upload();
  expect(count(t.db, "resource_uploads")).toBe(0);
  expect(await t.objects()).toBe(objects + 1);
  expect(Buffer.compare(await t.download(resource), FILE)).toBe(0);
});

test("expired sessions and deleted notes give their storage back", async () => {
  const t = await setup();
  await t.interrupt();
  t.db.query("UPDATE resource_uploads SET expires_at = ?").run(new Date(Date.now() - 61 * 60 * 1000).toISOString());
  const { resource } = await t.upload();
  expect(parts(t.requests)).toEqual(["1", "2", "3"]);
  expect(await t.storedParts()).toBe(0);
  expect(resource.byteSize).toBe(FILE.byteLength);

  const second = await setup();
  await second.interrupt();
  await second.client.deleteMemo(second.memo.id);
  await second.client.emptyTrash();
  expect(count(second.db, "resource_uploads")).toBe(0);
  expect(await second.storedParts()).toBe(0);
});
