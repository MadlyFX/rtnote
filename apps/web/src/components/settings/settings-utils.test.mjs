import { afterEach, describe, expect, test } from "bun:test";
import {
  ALL_TOKEN_SCOPES,
  buildMcpRemoteConfig,
  buildNotebookTreeRows,
  RTNOTE_SERVER_URL_PLACEHOLDER,
  getRTNoteBaseUrl,
  getMcpRemoteServerUrl,
  createDefaultTokenName,
  createNotebookGrantDraft,
  DEFAULT_TOKEN_ACCESS_LEVEL,
  getStoredTokenAccessLevel,
  getTokenNotebookNames,
  getTokenScopesForAccessLevel,
  notebookGrantChanges,
} from "./settings-utils.ts";

const READ_ONLY_SCOPES = [
  "read:notebooks",
  "read:memos",
  "read:resources",
  "read:tags",
];

describe("API token access levels", () => {
  test("creates timestamped default token names with a four-digit suffix", () => {
    const date = new Date(2026, 7, 11, 9, 8, 7);
    expect(createDefaultTokenName(date, 4827)).toBe("Token-20260811090807-4827");
  });

  test("defaults new tokens to full access", () => {
    expect(DEFAULT_TOKEN_ACCESS_LEVEL).toBe("full");
    expect(getTokenScopesForAccessLevel(DEFAULT_TOKEN_ACCESS_LEVEL)).toEqual(ALL_TOKEN_SCOPES);
  });

  test("maps read-only access to every readable workspace resource", () => {
    expect(getTokenScopesForAccessLevel("read-only")).toEqual(READ_ONLY_SCOPES);
  });

  test("summarizes standard and legacy scope sets without broadening old tokens", () => {
    expect(getStoredTokenAccessLevel([...ALL_TOKEN_SCOPES].reverse())).toBe("full");
    expect(getStoredTokenAccessLevel([...READ_ONLY_SCOPES].reverse())).toBe("read-only");
    expect(getStoredTokenAccessLevel(["read:memos", "write:memos"])).toBe("legacy-custom");
    expect(getTokenScopesForAccessLevel("full")).not.toContain("ai:generate");
    expect(getStoredTokenAccessLevel([...ALL_TOKEN_SCOPES, "ai:generate"])).toBe("full");
    expect(getStoredTokenAccessLevel([
      "read:notebooks",
      "write:notebooks",
      "read:memos",
      "write:memos",
      "read:resources",
      "write:resources",
      "read:tags",
      "write:tags",
    ])).toBe("full");
  });
});

describe("tokens limited to notebooks", () => {
  const live = new Set(["nb_a", "nb_b", "nb_c"]);
  const changes = (ids, level, draft) => notebookGrantChanges(ids, level, draft, live);

  test("a limited token is shown as limited, whatever its scopes", () => {
    expect(getStoredTokenAccessLevel(ALL_TOKEN_SCOPES, ALL_TOKEN_SCOPES, [])).toBe("custom");
    expect(getStoredTokenAccessLevel(READ_ONLY_SCOPES, ALL_TOKEN_SCOPES, ["nb_a"])).toBe("custom");
    expect(getStoredTokenAccessLevel(ALL_TOKEN_SCOPES, ALL_TOKEN_SCOPES, null)).toBe("full");
    expect(getStoredTokenAccessLevel(READ_ONLY_SCOPES, ALL_TOKEN_SCOPES, null)).toBe("read-only");
  });

  test("an untouched draft changes nothing, so a rename cannot restore removed access", () => {
    for (const [ids, level] of [[["nb_a", "nb_b"], "write"], [["nb_deleted"], "read"], [[], "read"]]) {
      expect(changes(ids, level, createNotebookGrantDraft(ids, level))).toEqual({});
    }
    expect(changes(["nb_a", "nb_b"], "read", { notebookIds: ["nb_b", "nb_a"], level: "read" })).toEqual({});
  });

  test("reports notebook and level changes separately", () => {
    expect(changes(["nb_a"], "write", { notebookIds: ["nb_a", "nb_b"], level: "write" })).toEqual({ notebookIds: ["nb_a", "nb_b"] });
    expect(changes(["nb_a", "nb_b"], "write", { notebookIds: ["nb_a", "nb_c"], level: "write" })).toEqual({ notebookIds: ["nb_a", "nb_c"] });
    expect(changes(["nb_a"], "write", { notebookIds: ["nb_a"], level: "read" })).toEqual({ notebookAccessLevel: "read" });
  });

  test("limiting an unlimited token sends both fields", () => {
    expect(changes(null, "read", { notebookIds: ["nb_a"], level: "read" })).toEqual({ notebookIds: ["nb_a"], notebookAccessLevel: "read" });
  });

  test("drops deleted notebooks when the list changes, because the server rejects them", () => {
    expect(changes(["nb_deleted"], "read", { notebookIds: ["nb_deleted", "nb_a"], level: "read" })).toEqual({ notebookIds: ["nb_a"] });
  });
});

describe("notebook tree rows and whitelist summary", () => {
  const notebook = (id, parentId = null) => ({ id, parentId, name: `Name-${id}` });

  test("flattens parents before children with correct depth", () => {
    const rows = buildNotebookTreeRows([
      notebook("child", "root"),
      notebook("root"),
      notebook("grandchild", "child"),
      notebook("other"),
    ]);
    expect(rows.map(({ notebook, depth }) => [notebook.id, depth])).toEqual([
      ["root", 0],
      ["child", 1],
      ["grandchild", 2],
      ["other", 0],
    ]);
  });

  test("treats a child whose parent is missing as a root", () => {
    const rows = buildNotebookTreeRows([notebook("orphan", "gone")]);
    expect(rows.map(({ notebook, depth }) => [notebook.id, depth])).toEqual([["orphan", 0]]);
  });

  test("names the live notebooks of a limited token", () => {
    const byId = new Map([["nb_a", notebook("nb_a")]]);
    expect(getTokenNotebookNames(["nb_a", "nb_deleted"], byId)).toEqual(["Name-nb_a"]);
    expect(getTokenNotebookNames([], byId)).toEqual([]);
    expect(getTokenNotebookNames(null, byId)).toEqual([]);
  });
});

describe("MCP server address", () => {
  const previousWindow = globalThis.window;
  afterEach(() => {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });

  const installWindow = ({ origin, desktop, savedUrl = "" }) => {
    const storage = new Map(savedUrl ? [["rtnote.desktop.api-base-url", savedUrl]] : []);
    globalThis.window = {
      location: { origin },
      localStorage: { getItem: (key) => storage.get(key) ?? null },
      rtnoteDesktop: desktop,
    };
  };

  test("uses the page origin in the browser", () => {
    installWindow({ origin: "https://notes.example" });
    expect(getRTNoteBaseUrl()).toBe("https://notes.example");
    expect(getMcpRemoteServerUrl()).toBe("https://notes.example/mcp");
  });

  test("uses the configured instance on desktop instead of the app origin", () => {
    installWindow({
      origin: "rtnote-app://app",
      desktop: { isAvailable: true, apiBaseUrl: "https://bridge.example" },
      savedUrl: "https://ever.example//",
    });
    expect(getMcpRemoteServerUrl()).toBe("https://ever.example/mcp");
    expect(JSON.parse(buildMcpRemoteConfig("eev_token"))).toEqual({
      mcpServers: {
        rtnote: {
          url: "https://ever.example/mcp",
          headers: { Authorization: "Bearer eev_token" },
        },
      },
    });
  });

  test("falls back to the desktop bridge URL when nothing is saved", () => {
    installWindow({ origin: "rtnote-app://app", desktop: { isAvailable: true, apiBaseUrl: "https://bridge.example/" } });
    expect(getMcpRemoteServerUrl()).toBe("https://bridge.example/mcp");
  });

  test("shows a placeholder on desktop without a configured server", () => {
    installWindow({ origin: "rtnote-app://app", desktop: { isAvailable: true, apiBaseUrl: "" } });
    expect(getMcpRemoteServerUrl()).toBe(`${RTNOTE_SERVER_URL_PLACEHOLDER}/mcp`);
    expect(getMcpRemoteServerUrl()).not.toContain("rtnote-app:");
  });

  test("shows a placeholder outside a browser", () => {
    delete globalThis.window;
    expect(getMcpRemoteServerUrl()).toBe(`${RTNOTE_SERVER_URL_PLACEHOLDER}/mcp`);
  });
});
