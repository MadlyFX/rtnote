import { afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchRTNoteApp } from "../../apps/api/src/index.ts";
import { createSelfHostedStorageAdapter } from "../../apps/api/src/self-hosted-storage-adapter.ts";
import { createRTNoteClient } from "../../packages/client/src/index.ts";

const directories = [];
const servers = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

/** A real self-hosted API over HTTP with its own temporary database and files. */
export const startImportTarget = async () => {
  const dir = await mkdtemp(join(tmpdir(), "rtnote-note-import-"));
  directories.push(dir);
  const db = new Database(join(dir, "db.sqlite"), { create: true });
  // Match the real self-hosted server: rollback-journal FULL sync makes this
  // query-budget regression depend on hundreds of unrelated disk flushes.
  db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  const migrations = new URL("../../migrations/", import.meta.url);
  for (const name of (await readdir(migrations)).filter(x => x.endsWith(".sql")).sort()) db.exec(await readFile(new URL(name, migrations), "utf8"));
  db.exec("INSERT OR IGNORE INTO workspaces (id, name, is_personal) VALUES ('ws_default', 'Personal', 1)");
  const env = { storage: createSelfHostedStorageAdapter(db, join(dir, "resources")), RTNOTE_ALLOW_UNAUTHENTICATED: "true", RTNOTE_RUNTIME: "self-hosted-bun" };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => fetchRTNoteApp(request, env, { waitUntil() {}, passThroughOnException() {} }) });
  servers.push(server);
  let intercept = null;
  const client = createRTNoteClient({ baseUrl: server.url.toString(), fetch: (url, init) => intercept?.(url, init) ?? fetch(url, init) });
  await client.getSession();
  await client.getImportCapabilities();
  return { client, db, env, baseUrl: server.url, intercept: (fn) => { intercept = fn; } };
};
