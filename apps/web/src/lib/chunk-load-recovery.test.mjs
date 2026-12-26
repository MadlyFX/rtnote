import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  APP_SHELL_CACHE_NAME,
  CHUNK_LOAD_RECOVERY_STORAGE_KEY,
  extractFailedChunkUrl,
  installChunkLoadRecovery,
  prepareFreshShell,
  waitForChunkLoadRecovery,
} from "./chunk-load-recovery";

const createStorage = (initial = {}) => {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, String(value)); },
  };
};

const chunkError = (name) =>
  new Error(`Failed to fetch dynamically imported module: https://note.example/assets/${name}.js`);

const uninstallers = [];
afterEach(async () => {
  await waitForChunkLoadRecovery();
  while (uninstallers.length) uninstallers.pop()();
});

/** Each call is one page load; pass the same storage to model a reload. */
const openPage = (options = {}) => {
  const target = new EventTarget();
  const page = {
    reloads: 0,
    checks: 0,
    storage: createStorage(),
    clock: 1_000_000,
    ...options,
  };
  uninstallers.push(installChunkLoadRecovery({
    target,
    storage: page.storage,
    reload: () => { page.reloads += 1; },
    desktop: page.desktop,
    isOnline: () => page.online !== false,
    prepareReload: async () => { page.checks += 1; return page.serverReachable !== false; },
    now: () => page.clock,
    reloadGraceMs: 0,
  }));
  page.fail = async (error) => {
    const event = new Event("vite:preloadError", { cancelable: true });
    event.payload = error;
    target.dispatchEvent(event);
    await waitForChunkLoadRecovery();
    return event;
  };
  return page;
};

describe("chunk load recovery", () => {
  test("reloads once for a stale lazy chunk and leaves the import error intact", async () => {
    const page = openPage();
    const event = await page.fail(chunkError("SettingsPane-stale"));

    // Cancelling makes Vite resolve the import with undefined.
    expect(event.defaultPrevented).toBe(false);
    expect(page.reloads).toBe(1);
    expect(page.storage.values.has(CHUNK_LOAD_RECOVERY_STORAGE_KEY)).toBe(true);
  });

  test("does not reload for the same chunk after the reload, but recovers from a later one", async () => {
    const before = openPage();
    await before.fail(chunkError("SettingsPane-stale"));
    const after = openPage({ storage: before.storage, clock: before.clock + 3_600_000 });

    await after.fail(chunkError("SettingsPane-stale"));
    expect(after.reloads).toBe(0);
    await after.fail(chunkError("SettingsPane-newer"));
    expect(after.reloads).toBe(1);
  });

  test("many missing chunks cannot chain reloads", async () => {
    const storage = createStorage();
    let reloads = 0;
    for (let load = 0; load < 10; load += 1) {
      const page = openPage({ storage, clock: 1_000_000 + load * 1_000 });
      for (let chunk = 0; chunk < 5; chunk += 1) await page.fail(chunkError(`Chunk-${load}-${chunk}`));
      reloads += page.reloads;
    }
    expect(reloads).toBe(1);

    for (let load = 0; load < 60; load += 1) {
      const page = openPage({ storage, clock: 2_000_000 + load * 60_000 });
      await page.fail(chunkError(`Later-${load}`));
      reloads += page.reloads;
    }
    expect(reloads).toBe(20);
  });

  test("simultaneous failures share one reload", async () => {
    const page = openPage();
    await Promise.all([page.fail(chunkError("A")), page.fail(chunkError("B"))]);
    expect(page.reloads).toBe(1);
  });

  test("never reloads when session storage is missing, blocked, corrupt, or forgets writes", async () => {
    const blocked = () => { throw new Error("storage blocked"); };
    for (const storage of [
      null,
      { getItem: blocked, setItem: blocked },
      { getItem: () => null, setItem: blocked },
      { getItem: () => null, setItem: () => undefined },
      createStorage({ [CHUNK_LOAD_RECOVERY_STORAGE_KEY]: "not json" }),
    ]) {
      const page = openPage({ storage });
      await page.fail(chunkError("SettingsPane-stale"));
      expect(page.reloads).toBe(0);
    }
  });

  test("does not reload while offline, without a reachable server, or in the desktop app", async () => {
    for (const [options, checks] of [[{ online: false }, 0], [{ desktop: true }, 0], [{ serverReachable: false }, 1]]) {
      const page = openPage(options);
      await page.fail(chunkError("SettingsPane-stale"));
      expect(page.reloads).toBe(0);
      expect(page.checks).toBe(checks);
      // Nothing was spent, so recovery still works once the server is back.
      expect(page.storage.values.size).toBe(0);
    }
  });

  test("extracts stale chunk URLs from browser module errors", () => {
    expect(extractFailedChunkUrl(chunkError("SettingsPane-stale"))).toBe(
      "https://note.example/assets/SettingsPane-stale.js",
    );
    expect(extractFailedChunkUrl(new Error("Unable to preload CSS for /assets/PdfViewer-a.css"))).toBe("/assets/PdfViewer-a.css");
    expect(extractFailedChunkUrl(new Error("Importing a module script failed."))).toBeNull();
  });

  test("the web entry installs recovery before bootstrapping", () => {
    const source = readFileSync(new URL("../main.tsx", import.meta.url), "utf8");
    const installIndex = source.indexOf("installChunkLoadRecovery({ desktop: isDesktopRenderer })");
    const bootstrapIndex = source.indexOf("void bootstrap()");

    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(bootstrapIndex).toBeGreaterThan(installIndex);
  });
});

describe("service worker shell refresh", () => {
  const createCaches = (entries) => {
    const stores = new Map(Object.entries(entries).map(([name, urls]) => [name, new Set(urls)]));
    return {
      stores,
      keys: async () => [...stores.keys()],
      delete: async (name) => stores.delete(name),
      open: async (name) => ({ delete: async (url) => stores.get(name).delete(url) }),
    };
  };
  const html = () => new Response("<!doctype html>", { headers: { "content-type": "text/html; charset=utf-8" } });
  const chunk = "https://note.example/assets/vendor-x6-a.js";

  test("drops the stale shell and the failed chunk once the server answers", async () => {
    const cacheStorage = createCaches({
      [APP_SHELL_CACHE_NAME]: ["/"],
      "rtnote-optional-diagrams": [chunk, "other"],
      "rtnote-resource-blobs": ["blob"],
    });
    let request;
    const fetchShell = async (url, init) => { request = [url, init.cache]; return html(); };

    expect(await prepareFreshShell(chunk, { fetchShell, cacheStorage })).toBe(true);
    expect(request).toEqual(["/", "no-store"]);
    expect(cacheStorage.stores.has(APP_SHELL_CACHE_NAME)).toBe(false);
    expect([...cacheStorage.stores.get("rtnote-optional-diagrams")]).toEqual(["other"]);
    expect([...cacheStorage.stores.get("rtnote-resource-blobs")]).toEqual(["blob"]);
  });

  test("keeps the offline shell when the server cannot provide a new one", async () => {
    for (const fetchShell of [
      async () => { throw new TypeError("Failed to fetch"); },
      async () => new Response("down", { status: 503, headers: { "content-type": "text/html" } }),
      async () => Response.json({}),
    ]) {
      const cacheStorage = createCaches({ [APP_SHELL_CACHE_NAME]: ["/"] });
      expect(await prepareFreshShell(chunk, { fetchShell, cacheStorage })).toBe(false);
      expect(cacheStorage.stores.has(APP_SHELL_CACHE_NAME)).toBe(true);
    }
  });

  test("uses the cache name the service worker is built with", () => {
    const config = readFileSync(new URL("../../vite.config.ts", import.meta.url), "utf8");
    expect(config).toContain(`cacheName: "${APP_SHELL_CACHE_NAME}"`);
  });
});
