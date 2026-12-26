/**
 * After a deployment, a page that is still open asks for hashed chunks the
 * server no longer has. Reloading fetches the new shell. The guards below keep
 * that from ever becoming a reload loop:
 *
 * - every reload must first be recorded in sessionStorage, so with storage
 *   unavailable nothing reloads;
 * - the same failure reloads once per tab, at most one reload happens per
 *   interval, and a tab has a fixed reload allowance;
 * - the server must return a fresh app shell first, so an unreachable server
 *   leaves the running page (and the service worker's offline shell) alone.
 */
export const CHUNK_LOAD_RECOVERY_STORAGE_KEY = "rtnote.chunk-load-recovery:v1";
/** Must match the navigation cacheName in vite.config.ts. */
export const APP_SHELL_CACHE_NAME = "rtnote-app-shell";

const MAX_RELOADS_PER_TAB = 20;
const MIN_RELOAD_INTERVAL_MS = 30_000;
const SHELL_CHECK_TIMEOUT_MS = 8_000;
/** How long lazy panes keep waiting for a requested reload before showing the error. */
const RELOAD_GRACE_MS = 10_000;

type RecoveryStorage = Pick<Storage, "getItem" | "setItem">;
type RecoveryTarget = Pick<Window, "addEventListener" | "removeEventListener">;
type RecoveryRecord = { failures: string[]; lastReloadAt: number | null };

export type ChunkLoadRecoveryOptions = {
  target?: RecoveryTarget | null;
  storage?: RecoveryStorage | null;
  reload?: () => void;
  desktop?: boolean;
  isOnline?: () => boolean;
  /** Resolves true once a fresh shell is known to be available for the reload. */
  prepareReload?: (failedUrl: string | null) => Promise<boolean>;
  now?: () => number;
  reloadGraceMs?: number;
};

const readErrorMessage = (error: unknown) => {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return "";
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" ? message : "";
};

export const extractFailedChunkUrl = (error: unknown) => {
  const message = readErrorMessage(error);
  const absolute = message.match(/https?:\/\/[^\s"'<>]+/i)?.[0];
  if (absolute) return absolute.replace(/[),.;]+$/, "");

  const relative = message.match(/(?:^|[\s:("'])((?:\/|\.{1,2}\/)?assets\/[^\s"'<>]+)/i)?.[1];
  return relative ?? null;
};

// The extension also type-checks this file and does not define a build id.
declare const __RTNOTE_BUILD_ID__: string | undefined;

const recoveryKeyFor = (error: unknown) => {
  const url = extractFailedChunkUrl(error);
  if (url) return `url:${url}`;
  // Safari names no URL. Add the build so a later deployment can still recover.
  const build = typeof __RTNOTE_BUILD_ID__ === "undefined" ? "" : __RTNOTE_BUILD_ID__;
  return `error:${build}:${readErrorMessage(error).trim() || "unknown"}`;
};

const getSessionStorage = (): RecoveryStorage | null => {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
};

const isNavigatorOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;

const readRecord = (storage: RecoveryStorage | null): RecoveryRecord | null => {
  if (!storage) return null;
  try {
    const raw = storage.getItem(CHUNK_LOAD_RECOVERY_STORAGE_KEY);
    if (!raw) return { failures: [], lastReloadAt: null };
    const parsed = JSON.parse(raw) as Partial<RecoveryRecord> | null;
    if (!parsed || !Array.isArray(parsed.failures) || typeof parsed.lastReloadAt !== "number") return null;
    return { failures: parsed.failures, lastReloadAt: parsed.lastReloadAt };
  } catch {
    return null;
  }
};

const canReloadFor = (record: RecoveryRecord | null, key: string, now: number): record is RecoveryRecord =>
  record !== null
  && !record.failures.includes(key)
  && record.failures.length < MAX_RELOADS_PER_TAB
  && (record.lastReloadAt === null || Math.abs(now - record.lastReloadAt) >= MIN_RELOAD_INTERVAL_MS);

const recordReload = (storage: RecoveryStorage | null, key: string, now: number) => {
  const record = readRecord(storage);
  if (!storage || !canReloadFor(record, key, now)) return false;
  const value = JSON.stringify({ failures: [...record.failures, key], lastReloadAt: now });
  try {
    storage.setItem(CHUNK_LOAD_RECOVERY_STORAGE_KEY, value);
    // Some private modes accept writes without keeping them.
    return storage.getItem(CHUNK_LOAD_RECOVERY_STORAGE_KEY) === value;
  } catch {
    return false;
  }
};

/**
 * The service worker answers navigations network-first, but falls back to its
 * cached shell when the network is slow. That shell can be the stale one, so
 * confirm the server has a shell to give and then drop the cached copy. The
 * reload stores the new shell again.
 */
export const prepareFreshShell = async (
  failedUrl: string | null,
  { fetchShell = fetch, cacheStorage = typeof caches === "undefined" ? null : caches }: {
    fetchShell?: (input: string, init: RequestInit) => Promise<Response>;
    cacheStorage?: Pick<CacheStorage, "keys" | "open" | "delete"> | null;
  } = {},
): Promise<boolean> => {
  try {
    const response = await fetchShell("/", {
      cache: "no-store",
      signal: AbortSignal.timeout(SHELL_CHECK_TIMEOUT_MS),
    });
    if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) return false;
  } catch {
    return false;
  }

  try {
    if (cacheStorage) {
      await cacheStorage.delete(APP_SHELL_CACHE_NAME);
      // An HTML fallback cached under the chunk's URL would keep failing.
      if (failedUrl) {
        for (const name of await cacheStorage.keys()) await (await cacheStorage.open(name)).delete(failedUrl);
      }
    }
  } catch {
    // Without cache access the network-first reload still normally gets the new shell.
  }
  return true;
};

let pendingRecovery: Promise<void> | null = null;

/**
 * Settles when no automatic reload is under way. Loaders await it before
 * retrying or reporting a chunk failure, so the error screen does not flash
 * just before the page reloads.
 */
export const waitForChunkLoadRecovery = (): Promise<void> => pendingRecovery ?? Promise.resolve();

export const installChunkLoadRecovery = ({
  target = typeof window === "undefined" ? null : window,
  storage = getSessionStorage(),
  reload = () => window.location.reload(),
  desktop = false,
  isOnline = isNavigatorOnline,
  prepareReload = prepareFreshShell,
  now = Date.now,
  reloadGraceMs = RELOAD_GRACE_MS,
}: ChunkLoadRecoveryOptions = {}) => {
  // The packaged desktop app loads its chunks from disk; a reload cannot help.
  if (!target || desktop) return () => {};

  const recover = async (key: string, failedUrl: string | null) => {
    if (!await prepareReload(failedUrl)) return;
    if (!recordReload(storage, key, now())) return;
    try {
      reload();
    } catch {
      return;
    }
    // The page normally unloads here. It stays when the user keeps unsaved work.
    await new Promise((resolve) => setTimeout(resolve, reloadGraceMs));
  };

  // The event is not cancelled: Vite would then resolve the import with
  // undefined, and callers would fail with an unrelated TypeError.
  const handlePreloadError = (event: VitePreloadErrorEvent) => {
    if (pendingRecovery || !isOnline()) return;
    const key = recoveryKeyFor(event.payload);
    if (!canReloadFor(readRecord(storage), key, now())) return;
    pendingRecovery = recover(key, extractFailedChunkUrl(event.payload))
      .catch(() => undefined)
      .finally(() => { pendingRecovery = null; });
  };

  target.addEventListener("vite:preloadError", handlePreloadError);
  return () => target.removeEventListener("vite:preloadError", handlePreloadError);
};
