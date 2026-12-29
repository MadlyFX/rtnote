import type { TFunction } from "i18next";
import type { Notebook, TokenNotebookAccessLevel } from "@rtnote/shared";
import { getConfiguredDesktopApiBaseUrl } from "@/lib/api";
export { copyTextToClipboard } from "@/lib/clipboard";

export const ALL_TOKEN_SCOPES = [
  "read:notebooks",
  "write:notebooks",
  "read:memos",
  "write:memos",
  "read:resources",
  "write:resources",
  "read:tags",
  "write:tags",
];

// Scopes of removed features. Tokens that hold them are summarized without them.
const RETIRED_TOKEN_SCOPES = new Set(["ai:generate"]);

export type TokenAccessLevel = "full" | "read-only" | "custom";
export type StoredTokenAccessLevel = TokenAccessLevel | "legacy-custom";
export const DEFAULT_TOKEN_ACCESS_LEVEL: TokenAccessLevel = "full";

const padDatePart = (value: number) => String(value).padStart(2, "0");

const createFourDigitSuffix = () => {
  const values = new Uint16Array(1);
  crypto.getRandomValues(values);
  return 1000 + (values[0] % 9000);
};

export const createDefaultTokenName = (
  date: Date = new Date(),
  randomSuffix: number = createFourDigitSuffix(),
) => {
  const timestamp = [
    date.getFullYear(),
    padDatePart(date.getMonth() + 1),
    padDatePart(date.getDate()),
    padDatePart(date.getHours()),
    padDatePart(date.getMinutes()),
    padDatePart(date.getSeconds()),
  ].join("");

  return `Token-${timestamp}-${String(randomSuffix).padStart(4, "0")}`;
};

const sameScopes = (left: string[], right: string[]) => {
  const leftScopes = new Set(left);
  const rightScopes = new Set(right);
  return leftScopes.size === rightScopes.size && [...leftScopes].every((scope) => rightScopes.has(scope));
};

export const getTokenScopesForAccessLevel = (
  accessLevel: TokenAccessLevel,
  availableScopes: string[] = ALL_TOKEN_SCOPES,
) => accessLevel === "read-only"
  ? availableScopes.filter((scope) => scope.startsWith("read:"))
  : [...availableScopes];

export const getStoredTokenAccessLevel = (
  scopes: string[],
  availableScopes: string[] = ALL_TOKEN_SCOPES,
  notebookIds?: string[] | null,
): StoredTokenAccessLevel => {
  const current = scopes.filter((scope) => !RETIRED_TOKEN_SCOPES.has(scope));
  // An empty list still limits the token (to nothing), so it counts too.
  if (notebookIds != null) {
    return "custom";
  }

  if (sameScopes(current, getTokenScopesForAccessLevel("full", availableScopes))) {
    return "full";
  }

  if (sameScopes(current, getTokenScopesForAccessLevel("read-only", availableScopes))) {
    return "read-only";
  }

  return "legacy-custom";
};

/** What the notebook picker edits: the chosen notebooks and one level for all of them. */
export type NotebookGrantDraft = {
  notebookIds: string[];
  level: TokenNotebookAccessLevel;
};

export const createNotebookGrantDraft = (
  notebookIds?: string[] | null,
  level?: TokenNotebookAccessLevel,
): NotebookGrantDraft => ({ notebookIds: [...(notebookIds ?? [])], level: level ?? "read" });

/**
 * The limit fields an edit really changes. An edit that only renames the token
 * must send neither, or it could restore access another window just removed.
 * Ids of deleted notebooks are dropped, because the server rejects them.
 */
export const notebookGrantChanges = (
  storedIds: string[] | null | undefined,
  storedLevel: TokenNotebookAccessLevel | undefined,
  draft: NotebookGrantDraft,
  liveNotebookIds: ReadonlySet<string>,
): { notebookIds?: string[]; notebookAccessLevel?: TokenNotebookAccessLevel } => {
  const stored = new Set(storedIds ?? []);
  const idsChanged = storedIds == null
    || stored.size !== draft.notebookIds.length
    || draft.notebookIds.some((id) => !stored.has(id));
  return {
    ...(idsChanged ? { notebookIds: draft.notebookIds.filter((id) => liveNotebookIds.has(id)) } : {}),
    ...(storedIds == null || draft.level !== (storedLevel ?? "read") ? { notebookAccessLevel: draft.level } : {}),
  };
};

/** Flattened notebook tree rows (parent before children) for the grant picker. */
export type NotebookTreeRow = {
  notebook: Notebook;
  depth: number;
};

export const buildNotebookTreeRows = (notebooks: Notebook[]): NotebookTreeRow[] => {
  const byId = new Map(notebooks.map((notebook) => [notebook.id, notebook]));
  const childrenByParent = new Map<string | null, Notebook[]>();
  for (const notebook of notebooks) {
    const parentId = notebook.parentId && byId.has(notebook.parentId) ? notebook.parentId : null;
    const siblings = childrenByParent.get(parentId) ?? [];
    siblings.push(notebook);
    childrenByParent.set(parentId, siblings);
  }

  const rows: NotebookTreeRow[] = [];
  const visit = (parentId: string | null, depth: number) => {
    for (const notebook of childrenByParent.get(parentId) ?? []) {
      rows.push({ notebook, depth });
      visit(notebook.id, depth + 1);
    }
  };
  visit(null, 0);
  return rows;
};

/** Names of the live notebooks a token is limited to. */
export const getTokenNotebookNames = (
  notebookIds: string[] | null | undefined,
  notebooksById: ReadonlyMap<string, Notebook>,
): string[] => (notebookIds ?? []).flatMap((id) => notebooksById.get(id)?.name ?? []);

export const getTokenScopeLabel = (scope: string, t: TFunction) => t(`mcp.scopes.${scope}`, { defaultValue: scope });

export const RTNOTE_SERVER_URL_PLACEHOLDER = "https://your-rtnote-server";

// MCP clients connect to the RTNote server, not to the page that shows the
// settings. In the browser that is the page origin; the desktop renderer runs
// on its own app origin (`rtnote-app://app`), so it uses the configured
// instance URL and shows a placeholder until one is set.
export const getRTNoteBaseUrl = () => {
  if (typeof window === "undefined") {
    return RTNOTE_SERVER_URL_PLACEHOLDER;
  }

  if (window.rtnoteDesktop?.isAvailable) {
    return getConfiguredDesktopApiBaseUrl().replace(/\/+$/, "") || RTNOTE_SERVER_URL_PLACEHOLDER;
  }

  return window.location.origin;
};

export const getMcpRemoteServerUrl = () => `${getRTNoteBaseUrl()}/mcp`;

export const buildMcpRemoteConfig = (token: string) =>
  JSON.stringify(
    {
      mcpServers: {
        rtnote: {
          url: getMcpRemoteServerUrl(),
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    },
    null,
    2
  );
