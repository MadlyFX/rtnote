import { beforeEach, expect, mock, test } from "bun:test";
import { ApiRequestError } from "@rtnote/client";
import { docToMarkdown, type MemoDetail, type TiptapDoc } from "@rtnote/shared";
import type { MobileNewMemoSnapshot } from "./mobile-memo-save";

const storage = new Map<string, string>();
let failWrites = false;

mock.module("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => storage.get(key) ?? null,
    removeItem: async (key: string) => {
      storage.delete(key);
    },
    setItem: async (key: string, value: string) => {
      if (failWrites) throw new Error("disk full");
      storage.set(key, value);
    },
  },
}));

const { createLocalMobileMemo, createMobileNewMemoSession, saveMobileMemo } = await import("./mobile-memo-save");
const { listMobileSyncQueueItems, syncMobileQueuedChanges } = await import("./sync-queue");

const scope = "https://notes.example";

/** Bold text and a voice memo: neither survives a Markdown round-trip unchanged. */
const richDoc = (text: string): TiptapDoc => ({
  type: "doc",
  content: [
    { type: "paragraph", attrs: { textAlign: "center" }, content: [{ type: "text", text, marks: [{ type: "textStyle", attrs: { color: "#f26b1d" } }] }] },
    { type: "rtnoteVoiceMemo", attrs: { clientId: "vm-1", url: null } },
  ],
});
const snapshot = (text: string, overrides: Partial<MobileNewMemoSnapshot> = {}): MobileNewMemoSnapshot => ({
  title: "Trip",
  contentJson: richDoc(text),
  contentMarkdown: docToMarkdown(richDoc(text)),
  notebookId: "notebook-1",
  tags: ["travel"],
  ...overrides,
});
const blank: MobileNewMemoSnapshot = {
  title: "",
  contentJson: { type: "doc", content: [{ type: "paragraph" }] },
  contentMarkdown: "",
  notebookId: "notebook-1",
  tags: [],
};

const deferred = () => {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

/** A device (local notes plus sync queue) and a server that checks revisions like the real one. */
const createWorld = () => {
  const local = new Map<string, MemoDetail>();
  const idMappings = new Map<string, string>();
  const server = new Map<string, MemoDetail>();
  const hooks: { beforeResponse?: () => Promise<void>; offline?: boolean } = {};
  const respond = async () => {
    await hooks.beforeResponse?.();
  };
  const requireOnline = () => {
    if (hooks.offline) throw new TypeError("Network request failed");
  };
  const store = (memo: MemoDetail) => {
    server.set(memo.id, memo);
    return memo;
  };
  const client = {
    createMemo: async (payload: Partial<MemoDetail>) => {
      requireOnline();
      const id = `server-${server.size + 1}`;
      const memo = store({ ...local.values().next().value!, ...payload, id, revision: 1, contentHash: `${id}@1` });
      await respond();
      return { memo };
    },
    createMemoEditSession: async (id: string) => {
      requireOnline();
      const memo = server.get(id)!;
      return { editSession: { id: "edit", baseRevision: memo.revision, baseContentHash: memo.contentHash } };
    },
    updateMemo: async (id: string, { expectedRevision, expectedContentHash: _hash, editSessionId: _session, ...payload }: Record<string, unknown>) => {
      requireOnline();
      const current = server.get(id)!;
      if (current.revision !== expectedRevision) throw new ApiRequestError("Conflict", 409, "revision_conflict");
      const revision = current.revision + 1;
      const memo = store({ ...current, ...payload, revision, contentHash: `${id}@${revision}` } as MemoDetail);
      await respond();
      return { memo };
    },
  } as never;
  const mirror = {
    resolve: async (id: string) => local.get(id) ?? local.get(idMappings.get(id) ?? "") ?? null,
    upsert: async (memo: MemoDetail) => {
      local.set(memo.id, memo);
    },
  };
  const sync = () => syncMobileQueuedChanges(client, scope, {
    force: true,
    onSynced: (memo, item) => {
      local.set(memo.id, memo);
      if (item.kind === "memo.create") {
        local.delete(item.memoId);
        idMappings.set(item.memoId, memo.id);
      }
    },
  });
  const newMemoSession = () => createMobileNewMemoSession({
    create: (next) => createLocalMobileMemo({ mirror, snapshot: next, syncQueueScope: scope }),
    update: (memo, next) => saveMobileMemo({ client: null, localOnly: true, memo, mirror, payload: next, syncQueueScope: scope }),
  });
  const save = (memo: MemoDetail, next: MobileNewMemoSnapshot, localOnly = false) =>
    saveMobileMemo({ client, localOnly, memo, mirror, payload: next, syncQueueScope: scope });
  return { client, hooks, idMappings, local, mirror, newMemoSession, save, server, sync };
};

const existingNote = async (world: ReturnType<typeof createWorld>) => {
  await world.newMemoSession().save(() => snapshot("original"));
  await world.sync();
  return [...world.local.values()][0]!;
};

beforeEach(() => {
  storage.clear();
  failWrites = false;
});

test("creating a note and going to the background twice keeps one note", async () => {
  const world = createWorld();
  const session = world.newMemoSession();
  let text = "one";
  const read = () => snapshot(text);

  // Autosave, the immediate background save and the one after the flush overlap.
  const saves = [session.save(read), session.save(read)];
  text = "two";
  saves.push(session.save(read));
  await Promise.all(saves);

  expect(world.local.size).toBe(1);
  expect([...world.local.values()][0]?.contentJson).toEqual(richDoc("two"));
  const queue = await listMobileSyncQueueItems(scope);
  expect(queue.map((item) => item.kind)).toEqual(["memo.create"]);
  expect(queue[0]?.payload.contentJson).toEqual(richDoc("two"));

  await world.sync();
  expect([...world.server.values()].map((memo) => memo.contentJson)).toEqual([richDoc("two")]);
});

test("going to the background while the create request is in flight keeps one note with the newest text", async () => {
  const world = createWorld();
  const session = world.newMemoSession();
  await session.save(() => snapshot("first"));

  const reached = deferred();
  const release = deferred();
  world.hooks.beforeResponse = () => {
    reached.resolve();
    return release.promise;
  };
  const firstSync = world.sync();
  await reached.promise;
  await session.save(() => snapshot("typed during the request"));
  release.resolve();
  await firstSync;
  world.hooks.beforeResponse = undefined;

  // The local note must not fall back to the first version before the next sync.
  expect([...world.local.values()].map((memo) => [memo.id, memo.revision, memo.contentJson])).toEqual([
    ["server-1", 1, richDoc("typed during the request")],
  ]);

  // The editor still knows the note by its temporary id.
  await session.save(() => snapshot("final"));
  const result = await world.sync();
  expect(result.conflicted).toBe(0);
  expect([...world.server.values()].map((memo) => memo.contentJson)).toEqual([richDoc("final")]);
  expect(await listMobileSyncQueueItems(scope)).toEqual([]);
});

test("a blank new note is never stored on its own, only when asked", async () => {
  const world = createWorld();
  const session = world.newMemoSession();
  expect(await session.save(() => blank)).toBeNull();
  expect(world.local.size).toBe(0);
  expect(await listMobileSyncQueueItems(scope)).toEqual([]);

  expect(await session.save(() => blank, { force: true })).not.toBeNull();
  expect(world.local.size).toBe(1);
});

test("a pending voice memo alone is worth storing", async () => {
  const world = createWorld();
  const contentJson: TiptapDoc = { type: "doc", content: [{ type: "rtnoteVoiceMemo", attrs: { clientId: "vm-1" } }] };
  await world.newMemoSession().save(() => ({ ...blank, contentJson }));
  expect([...world.local.values()][0]?.contentJson).toEqual(contentJson);
});

test("notes made and edited offline sync as one note after the app restarts", async () => {
  const world = createWorld();
  world.hooks.offline = true;
  const session = world.newMemoSession();
  await session.save(() => snapshot("one"));
  expect((await world.sync()).failed).toBe(1);
  await session.save(() => snapshot("two"));

  // The app is killed here: only the stored queue and notes remain.
  world.hooks.offline = false;
  await world.sync();
  expect([...world.server.values()].map((memo) => memo.contentJson)).toEqual([richDoc("two")]);
  expect(world.local.size).toBe(1);
});

test("an app killed between queueing and storing a new note still syncs it", async () => {
  const world = createWorld();
  const template = await existingNote(world);
  world.local.clear();
  world.local.set("template", template);
  await createLocalMobileMemo({
    mirror: { ...world.mirror, upsert: () => Promise.reject(new Error("killed")) },
    snapshot: snapshot("kept"),
    syncQueueScope: scope,
  }).catch(() => undefined);
  await world.sync();
  expect(world.server.get("server-2")?.contentJson).toEqual(richDoc("kept"));
  expect(world.local.get("server-2")?.contentJson).toEqual(richDoc("kept"));
});

test("a failed local save is reported and can be retried", async () => {
  const world = createWorld();
  const session = world.newMemoSession();
  failWrites = true;
  await expect(session.save(() => snapshot("one"))).rejects.toThrow("disk full");
  expect(session.memo).toBeNull();
  failWrites = false;
  await session.save(() => snapshot("one"));
  expect(world.local.size).toBe(1);
});

test("an edit stored while an online save is in flight wins without a conflict", async () => {
  const world = createWorld();
  const memo = await existingNote(world);
  const reached = deferred();
  const release = deferred();
  world.hooks.beforeResponse = () => {
    reached.resolve();
    return release.promise;
  };
  const online = world.save(memo, snapshot("older"));
  await reached.promise;
  await world.save(memo, snapshot("newer", { title: "Renamed" }), true);
  // The background save starts a sync right away; it must wait for the request.
  const backgroundSync = world.sync();
  await tick();
  world.hooks.beforeResponse = undefined;
  release.resolve();

  expect((await online).title).toBe("Renamed");
  expect((await backgroundSync).conflicted).toBe(0);
  expect(world.server.get(memo.id)).toMatchObject({ title: "Renamed", contentJson: richDoc("newer"), revision: 3 });
  expect(world.local.get(memo.id)).toMatchObject({ title: "Renamed", contentJson: richDoc("newer"), revision: 3 });
  expect(await listMobileSyncQueueItems(scope)).toEqual([]);
});

test("an edit stored just as the server answers is not paired with the old revision", async () => {
  const world = createWorld();
  const memo = await existingNote(world);
  const reached = deferred();
  const release = deferred();
  world.hooks.beforeResponse = () => {
    reached.resolve();
    return release.promise;
  };
  const online = world.save(memo, snapshot("older"));
  await reached.promise;
  world.hooks.beforeResponse = undefined;
  // SQLite answers slowly: the note is read before the response is stored.
  const slowMirror = {
    ...world.mirror,
    resolve: async (id: string) => {
      const stored = await world.mirror.resolve(id);
      await tick(10);
      return stored;
    },
  };
  const background = saveMobileMemo({ client: world.client, localOnly: true, memo, mirror: slowMirror, payload: snapshot("newer"), syncQueueScope: scope });
  await tick(2);
  release.resolve();
  await Promise.all([online, background]);

  expect((await world.sync()).conflicted).toBe(0);
  expect(world.server.get(memo.id)).toMatchObject({ revision: 3, contentJson: richDoc("newer") });
});

test("a background copy of what the online save already sent is not sent again", async () => {
  const world = createWorld();
  const memo = await existingNote(world);
  const reached = deferred();
  const release = deferred();
  world.hooks.beforeResponse = () => {
    reached.resolve();
    return release.promise;
  };
  const online = world.save(memo, snapshot("same"));
  await reached.promise;
  await world.save(memo, snapshot("same"), true);
  release.resolve();
  await online;
  expect(await listMobileSyncQueueItems(scope)).toEqual([]);
  expect(world.server.get(memo.id)?.revision).toBe(2);
});

test("an online save that fails late does not replace a newer stored edit", async () => {
  const world = createWorld();
  const memo = await existingNote(world);
  const reached = deferred();
  const release = deferred();
  const failingClient = {
    ...(world.client as object),
    updateMemo: async () => {
      reached.resolve();
      await release.promise;
      throw new TypeError("Network request failed");
    },
  } as never;
  const online = saveMobileMemo({ client: failingClient, memo, mirror: world.mirror, payload: snapshot("older"), syncQueueScope: scope });
  await reached.promise;
  await world.save(memo, snapshot("newer"), true);
  release.resolve();
  await online;

  expect((await listMobileSyncQueueItems(scope)).map((item) => item.payload.contentJson)).toEqual([richDoc("newer")]);
  expect(world.local.get(memo.id)?.contentJson).toEqual(richDoc("newer"));
});

test("editing during a queued update keeps the new text and revision for the next save", async () => {
  const world = createWorld();
  const memo = await existingNote(world);
  await world.save(memo, snapshot("queued"), true);
  const reached = deferred();
  const release = deferred();
  world.hooks.beforeResponse = () => {
    reached.resolve();
    return release.promise;
  };
  const running = world.sync();
  await reached.promise;
  await world.save(memo, snapshot("typed later"), true);
  release.resolve();
  await running;
  world.hooks.beforeResponse = undefined;

  expect(world.local.get(memo.id)).toMatchObject({ revision: 2, contentJson: richDoc("typed later") });
  await world.save(memo, snapshot("online again"));
  expect(world.server.get(memo.id)).toMatchObject({ revision: 3, contentJson: richDoc("online again") });
  expect(await listMobileSyncQueueItems(scope)).toEqual([]);
});

test("changing tags online keeps content that is still queued", async () => {
  const world = createWorld();
  const memo = await existingNote(world);
  await world.save(memo, snapshot("still queued"), true);
  await saveMobileMemo({ client: world.client, memo, mirror: world.mirror, payload: { tags: ["new"] }, syncQueueScope: scope });
  expect(world.server.get(memo.id)).toMatchObject({ tags: ["new"], contentJson: richDoc("still queued") });
});

test("a real conflict keeps the edit on the device", async () => {
  const world = createWorld();
  const memo = await existingNote(world);
  world.server.set(memo.id, { ...memo, revision: 9, contentHash: "elsewhere" });
  const saved = await world.save(memo, snapshot("mine"));
  expect(saved.contentJson).toEqual(richDoc("mine"));
  expect(world.local.get(memo.id)?.contentJson).toEqual(richDoc("mine"));
  expect((await listMobileSyncQueueItems(scope))[0]).toMatchObject({ status: "conflict", payload: { contentJson: richDoc("mine") } });
});
