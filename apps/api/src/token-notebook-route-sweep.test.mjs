import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "./hash-utils.ts";
import { fetchRTNoteApp, getRegisteredRoutes } from "./index.ts";
import { MCP_TOOLS } from "./mcp-tools.ts";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter.ts";

// Calls every registered route and MCP tool with a token that may write to one
// notebook, always pointing at content in another one. New routes are covered
// as soon as they are registered. The same calls with an unlimited token must
// reach that content, which shows the calls are meaningful.

const SECRET = "HIDDENMARKER";
const cleanups = [];
// Mismatched bodies make some routes log an error, which is noise here.
let consoleError;
beforeAll(() => { consoleError = spyOn(console, "error").mockImplementation(() => undefined); });
afterAll(() => consoleError.mockRestore());
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const migrationDirectory = new URL("../../../migrations/", import.meta.url);
const migrations = readdirSync(migrationDirectory).filter((name) => name.endsWith(".sql")).sort()
  .map((name) => readFileSync(new URL(name, migrationDirectory), "utf8"));

const createInstance = async (limited) => {
  const directory = mkdtempSync(join(tmpdir(), "rtnote-route-sweep-"));
  const db = new Database(":memory:");
  cleanups.push(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of migrations) db.exec(migration);
  db.exec(`
    INSERT INTO workspaces (id, name, is_personal) VALUES ('ws_sweep', 'Personal', 1);
    INSERT INTO notebooks (id, workspace_id, name) VALUES ('nb_open', 'ws_sweep', 'Open'), ('nb_secret', 'ws_sweep', '${SECRET} notebook');
    INSERT INTO notebooks (id, workspace_id, name, parent_id) VALUES ('nb_secret_child', 'ws_sweep', '${SECRET} child', 'nb_secret');
  `);
  const insertToken = async (value, ids) => db.query(
    `INSERT INTO api_tokens (id, workspace_id, name, token_hash, scopes_json, notebook_ids_json, notebook_access_level)
     VALUES (?, 'ws_sweep', 'Sweep', ?, ?, ?, 'write')`,
  ).run(`tok_${value}`, await sha256(value), JSON.stringify(
    ["notebooks", "memos", "resources", "tags"].flatMap((name) => [`read:${name}`, `write:${name}`]),
  ), ids && JSON.stringify(ids));
  await insertToken("eev_setup", null);
  await insertToken("eev_sweep", limited ? ["nb_open"] : null);

  const environment = {
    storage: createSelfHostedStorageAdapter(db, directory),
    RTNOTE_AUTH_PASSWORD: "sweep-password",
    RTNOTE_RUNTIME: "self-hosted-bun",
    publicNetworkFetch: async () => { throw new Error("No network in this test"); },
  };
  const request = (path, init = {}, token = "eev_sweep") => fetchRTNoteApp(
    new Request(`http://rtnote.test${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } }),
    environment,
    { waitUntil: () => undefined, passThroughOnException: () => undefined },
  );
  const json = (method, body) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const createMemo = async (notebookId, text) => {
    const response = await request("/api/v1/memos", json("POST", {
      notebookId, title: `${text} title`, contentMarkdown: `${text} body`, tags: [`${text}tag`],
    }), "eev_setup");
    expect(response.status).toBe(201);
    return (await response.json()).memo;
  };
  const memo = await createMemo("nb_secret", SECRET);
  const open = await createMemo("nb_open", "Visible");
  const trashed = await createMemo("nb_secret", SECRET);
  await request(`/api/v1/memos/${trashed.id}`, { method: "DELETE" }, "eev_setup");
  const form = new FormData();
  form.append("file", new File([`${SECRET} file`], `${SECRET}.txt`, { type: "text/plain" }));
  const uploaded = await request(`/api/v1/memos/${memo.id}/resources`, { method: "POST", body: form }, "eev_setup");
  expect(uploaded.status).toBe(201);
  const { resource } = await uploaded.json();
  const started = await request(`/api/v1/memos/${memo.id}/resource-uploads`, json("POST", {
    filename: `${SECRET}.bin`, mimeType: "application/octet-stream", byteSize: 4,
  }), "eev_setup");
  const uploadId = started.status === 201 ? (await started.json()).upload.id : "upl_secret";
  await request(`/api/v1/memos/${memo.id}`, json("PATCH", { title: `${SECRET} title 2` }), "eev_setup");
  const revisionId = db.query("SELECT id FROM memo_revisions WHERE memo_id = ? LIMIT 1").get(memo.id)?.id ?? "rev_secret";

  const hidden = `(SELECT id FROM notebooks WHERE name LIKE '${SECRET}%')`;
  const snapshot = () => JSON.stringify([
    db.query(`SELECT * FROM notebooks WHERE name LIKE '${SECRET}%' OR id LIKE 'nb_secret%' ORDER BY id`).all(),
    db.query(`SELECT * FROM memos WHERE notebook_id IN ${hidden} OR title LIKE '%${SECRET}%' ORDER BY id`).all(),
    db.query(`SELECT c.* FROM memo_contents c JOIN memos m ON m.id = c.memo_id WHERE m.notebook_id IN ${hidden} ORDER BY c.memo_id`).all(),
    db.query(`SELECT * FROM resources WHERE filename LIKE '%${SECRET}%' OR memo_id = ? ORDER BY id`).all(memo.id),
    db.query("SELECT * FROM resource_uploads WHERE memo_id = ? ORDER BY id").all(memo.id),
    db.query("SELECT * FROM memo_revisions WHERE memo_id = ? ORDER BY id").all(memo.id),
    db.query("SELECT * FROM memo_tags WHERE memo_id = ? ORDER BY name").all(memo.id),
    db.query("SELECT memo_id FROM memo_edit_sessions WHERE memo_id = ?").all(memo.id),
    ["memo_shares", "notebook_shares", "table_forms", "memo_templates", "poster_render_jobs"]
      .map((table) => db.query(`SELECT COUNT(*) AS count FROM ${table}`).get().count),
  ]);
  return { request, json, memo, trashed, open, resource, uploadId, revisionId, snapshot };
};

const createArguments = ({ memo, trashed, resource, uploadId, revisionId }) => ({
  id: memo.id, memoId: memo.id, memoIds: [memo.id], ids: [memo.id], notebookId: "nb_secret", parentId: "nb_secret",
  resourceId: resource.id, resourceIds: [resource.id], uploadId, revisionId, trashedId: trashed.id,
  name: "Renamed", title: "Changed", contentMarkdown: "Changed", tags: ["changed"], tag: `${SECRET}tag`,
  from: `${SECRET}tag`, to: "changed", query: SECRET.slice(0, 6), path: `${SECRET} notebook/${SECRET} child`, filename: "changed.txt", mimeType: "text/plain",
  byteSize: 4, dataBase64: "AAAA", source: "sweep", format: "all", importId: "sweep", limit: 100,
});

const routeRequests = (route, instance) => {
  const { memo, trashed, open, resource, uploadId, revisionId, json } = instance;
  const ids = route.path.includes("/notebooks/") ? ["nb_secret"]
    : route.path.includes("/resources/:id") ? [resource.id]
    : route.path.includes("/resource-uploads/") ? [uploadId]
    // The visible note checks that it cannot be moved into a hidden notebook.
    : [memo.id, trashed.id, open.id];
  return ids.flatMap((id) => {
    const path = route.path
      .replace(":id", id).replace(":memoId", memo.id).replace(":resourceId", resource.id)
      .replace(":revisionId", revisionId).replace(":partNumber", "1").replace(":tag", `${SECRET}tag`)
      .replace(/:[a-zA-Z]+/g, "x").replace(/\*$/, "");
    if (route.method === "GET") {
      return ["", `?q=${SECRET}`, `?notebookId=nb_secret&includeDescendants=1`, "?trash=1", "?includeDeleted=1", `?tag=${SECRET}tag`, "?cursor=0"]
        .map((search) => () => instance.request(path + search));
    }
    const { format, tags, ...body } = createArguments(instance);
    const form = () => {
      const data = new FormData();
      data.append("file", new File(["changed"], "changed.png", { type: "image/png" }));
      data.append("notebookId", "nb_secret");
      data.append("contentMarkdown", "EDGEVERRESOURCEID");
      data.append("expectedContentHash", resource.sha256 ?? "x");
      return data;
    };
    return [
      () => instance.request(path, json(route.method, { ...body, tags })),
      () => instance.request(path, json(route.method, { name: "Renamed" })),
      () => instance.request(path, { method: route.method, body: form() }),
      () => instance.request(path, { method: route.method }),
    ];
  });
};

const sweep = async (limited) => {
  const instance = await createInstance(limited);
  let last = instance.snapshot();
  const leaks = [];
  const changes = [];
  const inspect = async (label, response) => {
    if ((await response.text()).includes(SECRET)) leaks.push(label);
    const next = instance.snapshot();
    if (next !== last) changes.push(label);
    last = next;
  };

  // Middleware shows up as ALL; the MCP endpoint is covered tool by tool below.
  const routes = getRegisteredRoutes().filter(({ method, path }) =>
    method !== "ALL" && path.startsWith("/api/v1/") && !path.startsWith("/api/v1/auth/"));
  // Reads first, deletes last, so the unlimited control still has content to reach.
  const order = { GET: 0, POST: 1, PUT: 2, PATCH: 3, DELETE: 4 };
  for (const route of routes.sort((left, right) => order[left.method] - order[right.method])) {
    for (const send of routeRequests(route, instance)) await inspect(`${route.method} ${route.path}`, await send());
  }
  return { routes, leaks, changes };
};

test("a limited token cannot read or change anything in other notebooks through any route", async () => {
  const { routes, leaks, changes } = await sweep(true);
  expect(routes.length).toBeGreaterThan(100);
  expect(leaks).toEqual([]);
  expect(changes).toEqual([]);
}, 120_000);

test("the same calls reach that content with an unlimited token", async () => {
  const { leaks, changes } = await sweep(false);
  for (const label of ["GET /api/v1/memos", "GET /api/v1/memos/:id", "GET /api/v1/notebooks", "GET /api/v1/tags", "GET /api/v1/resources",
    "GET /api/v1/resources/:id/blob", "GET /api/v1/sync/bootstrap", "GET /api/v1/memos/:id/revisions"]) expect(leaks).toContain(label);
  expect(new Set(changes).size).toBeGreaterThan(8);
}, 120_000);

// These routes reject the sweep's generic bodies, so they get valid ones here.
test("attachment usage and import records stay inside a limited token's notebooks", async () => {
  const key = "a".repeat(32);
  for (const limited of [true, false]) {
    const { request, json, memo, open, resource } = await createInstance(limited);
    const post = async (path, body, token) => {
      const response = await request(path, json("POST", body), token);
      expect(response.status).toBe(200);
      return response.json();
    };
    const lookup = async (token) => (await post("/api/v1/imports/origins/lookup", { format: "markdown", keys: [key] }, token)).matches.map((match) => match.memo.id);
    const record = (memoId, token) => post("/api/v1/imports/origins", { format: "markdown", items: [{ key, memoId }] }, token);

    const { usage } = await post("/api/v1/resources/usage", { ids: [resource.id] });
    expect(usage.map(({ id }) => id)).toEqual(limited ? [] : [resource.id]);

    await record(memo.id);
    expect(await lookup("eev_setup")).toEqual(limited ? [] : [memo.id]);
    await record(memo.id, "eev_setup");
    expect(await lookup()).toEqual(limited ? [] : [memo.id]);
    // Replacing the record of a hidden note is refused too.
    await record(open.id);
    expect(await lookup("eev_setup")).toEqual([limited ? memo.id : open.id]);
    await record(open.id, "eev_setup");
    expect(await lookup()).toEqual([open.id]);
  }
});

const sweepTools = async (limited) => {
  const instance = await createInstance(limited);
  const leaks = [];
  const changes = [];
  let last = instance.snapshot();
  const writes = /^(create|add|update|import|upload|move|rename|remove|restore|merge|trash|delete|use|request)/;
  const tools = [...MCP_TOOLS].sort((left, right) => Number(writes.test(left.name)) - Number(writes.test(right.name)));
  for (const { name } of tools) {
    const args = createArguments(instance);
    for (const variant of [
      args,
      { ...args, includeDeleted: true, includeContent: true, notebookId: undefined },
      { ...args, memoId: instance.trashed.id, memoIds: [instance.trashed.id], includeDeleted: true },
      { memoId: instance.open.id, notebookId: "nb_secret", memoIds: [instance.open.id, args.memoId] },
      { memoId: instance.open.id, notebookId: "nb_secret", memoIds: [instance.open.id] },
      { memoId: args.memoId, notebookId: args.notebookId, memoIds: args.memoIds, tags: args.tags, name: args.name, dryRun: true },
      { memoId: args.memoId, notebookId: args.notebookId, memoIds: args.memoIds, tags: args.tags, name: args.name },
    ]) {
      const response = await instance.request("/mcp", {
        ...instance.json("POST", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: variant } }),
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      });
      expect(response.status).toBe(200);
      // Tools may repeat the request's own arguments, such as a path that was not found.
      const text = Object.values(variant).flatMap((value) => String(value).split("/")).filter((value) => value.includes(SECRET))
        .reduce((result, value) => result.replaceAll(value, ""), await response.text());
      if (text.includes(SECRET)) leaks.push(name);
      const next = instance.snapshot();
      if (next !== last) changes.push(name);
      last = next;
    }
  }
  return { leaks, changes };
};

test("a limited token cannot read or change anything in other notebooks through any MCP tool", async () => {
  expect(await sweepTools(true)).toEqual({ leaks: [], changes: [] });
}, 120_000);

test("the same MCP calls reach that content with an unlimited token", async () => {
  const { leaks, changes } = await sweepTools(false);
  expect(leaks).toEqual(expect.arrayContaining(["search_memos", "list_memos", "get_memo", "list_notebooks", "list_tags", "list_resources"]));
  expect(new Set(changes).size).toBeGreaterThan(6);
}, 120_000);
