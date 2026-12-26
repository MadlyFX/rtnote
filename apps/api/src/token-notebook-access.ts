import type { TokenNotebookAccessLevel } from "@rtnote/shared";
import { AppError } from "./app-error";
import type { AppContext } from "./api-context";
import type { DatabaseAdapter } from "./storage-contract";

/**
 * What one authenticated request may reach.
 *
 * - `restricted: false`: signed-in users and tokens without a notebook limit.
 * - `restricted: true`: only the listed notebooks and everything inside them.
 *   Any other notebook, including one created later, is invisible.
 */
export type NotebookAccess = {
  restricted: boolean;
  readableNotebookIds: string[];
  writableNotebookIds: string[];
};

export const UNRESTRICTED_NOTEBOOK_ACCESS: NotebookAccess = {
  restricted: false,
  readableNotebookIds: [],
  writableNotebookIds: [],
};

/**
 * Parses the stored `notebook_ids_json` column. NULL means no limit. Anything
 * unreadable, or any invalid id, means no access: a damaged limit must never
 * widen what the token can reach.
 */
export const parseNotebookIdsJson = (value: string | null | undefined): string[] | null => {
  if (value == null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.every((id): id is string => typeof id === "string" && id.trim() !== "") ? parsed : [];
  } catch {
    return [];
  }
};

/** Parses the stored `notebook_access_level` column. Unknown/null means "read". */
export const parseNotebookAccessLevel = (value: string | null | undefined): TokenNotebookAccessLevel =>
  value === "write" ? "write" : "read";

/**
 * Cloudflare D1 counts bound parameters per whole statement, so passing
 * hundreds of ids as individual binds fails there even when each IN clause
 * is small. Notebook id lists are therefore passed as one JSON array bound
 * through json_each: every generated statement binds only a handful of
 * values, regardless of how many notebooks are granted.
 */
export const notebookIdsBind = (notebookIds: string[]): string => JSON.stringify(notebookIds);

/** SQL fragment: true when the column holds one of the listed notebook ids. */
export const notebookInListSql = (notebookIdColumn: string, notebookIds: string[]) =>
  notebookIds.length === 0
    ? "0 = 1"
    : `${notebookIdColumn} IN (SELECT value FROM json_each(?))`;

/**
 * Resolves the notebooks a request may reach. Null ids mean no limit; an empty
 * list means no access.
 *
 * Read budget & consistency: the list is expanded with a single scoped
 * recursive CTE that reads ONLY the granted subtrees, never the whole notebook
 * table. There is no cache: every request reads the current hierarchy straight
 * from the database, so a move/narrow performed on any worker/isolate takes
 * effect immediately on every other one, and paged listings never reload
 * unrelated notebooks. The rows read scale with the authorized subtree size,
 * not the workspace's total notebook count.
 *
 * Both steps are pinned with INDEXED BY. On a freshly migrated database (no
 * ANALYZE statistics) the planner otherwise picks idx_notebooks_deleted for
 * both the seed and the recursion, which scans every live notebook and makes
 * the VM cost grow with the workspace's total notebook count even though only
 * a few rows are returned. Pinning the primary key (seed) and
 * idx_notebooks_parent (recursion) guarantees directed expansion regardless of
 * statistics state; the access-path and VM-cost regressions assert this.
 */
export const resolveNotebookAccess = async (
  db: DatabaseAdapter,
  workspaceId: string,
  notebookIds: string[] | null | undefined,
  level: TokenNotebookAccessLevel = "read",
): Promise<NotebookAccess> => {
  if (notebookIds == null) {
    return UNRESTRICTED_NOTEBOOK_ACCESS;
  }

  if (notebookIds.length === 0) {
    // Fail closed without touching the database.
    return {
      restricted: true,
      readableNotebookIds: [],
      writableNotebookIds: [],
    };
  }

  // Expand only the listed subtrees. UNION deduplicates a child listed
  // alongside its parent; is_deleted = 0 on both the seed and the recursion
  // keeps deleted notebooks (and anything moved out of a granted subtree)
  // invisible immediately.
  //
  // INDEXED BY pins the access path (see the read-budget note above): the seed
  // seeks each listed id by primary key, and the recursion drives from the
  // (small) accessible set and seeks children via idx_notebooks_parent
  // (parent_id = ? AND is_deleted = ?). Without the hints a fresh database's
  // planner scans idx_notebooks_deleted instead, reading every live notebook.
  const rows = await db.prepare(
    `WITH RECURSIVE accessible(id) AS (
       SELECT id
       FROM notebooks INDEXED BY sqlite_autoindex_notebooks_1
       WHERE workspace_id = ? AND is_deleted = 0 AND id IN (SELECT value FROM json_each(?))

       UNION

       SELECT n.id
       FROM accessible a
       JOIN notebooks n INDEXED BY idx_notebooks_parent ON n.parent_id = a.id
       WHERE n.workspace_id = ? AND n.is_deleted = 0
     )
     SELECT id FROM accessible`,
  ).bind(workspaceId, notebookIdsBind(notebookIds), workspaceId).all<{ id: string }>();

  const readable = rows.results.map((row) => row.id);
  return {
    restricted: true,
    readableNotebookIds: readable,
    writableNotebookIds: level === "write" ? [...readable] : [],
  };
};

/** SQL fragment for memo rows: true when the memo's notebook is accessible. */
export const memoNotebookAccessSql = (
  memoNotebookColumn: string,
  access: NotebookAccess,
  kind: "read" | "write",
) => {
  if (!access.restricted) return "1 = 1";
  const notebookIds = kind === "read" ? access.readableNotebookIds : access.writableNotebookIds;
  return notebookInListSql(memoNotebookColumn, notebookIds);
};

/** Bind values for the readable/writable SQL fragments, in fragment order. */
export const notebookAccessBinds = (access: NotebookAccess, kind: "read" | "write"): string[] => {
  if (!access.restricted) return [];
  const notebookIds = kind === "read" ? access.readableNotebookIds : access.writableNotebookIds;
  return notebookIds.length === 0 ? [] : [notebookIdsBind(notebookIds)];
};

/**
 * Throws unless the notebook is accessible with the requested mode.
 */
export const assertNotebookAccess = (
  access: NotebookAccess,
  kind: "read" | "write",
  notebookId: string,
  action: string,
) => {
  if (!hasNotebook(access, kind, notebookId)) {
    throw new AppError(
      "notebook_access_denied",
      `This API token does not have ${kind} access to the notebook needed to ${action}. Update the token's notebook access in RTNote settings.`,
      403,
    );
  }
};

const hasNotebook = (access: NotebookAccess, kind: "read" | "write", notebookId: string) => {
  if (!access.restricted) return true;
  const ids = kind === "read" ? access.readableNotebookIds : access.writableNotebookIds;
  return ids.includes(notebookId);
};

/**
 * Resolves the effective per-notebook access for the current request.
 * Interactive sessions and unrestricted tokens resolve without touching the
 * database, so unrestricted usage keeps its exact previous cost.
 */
export const resolveRequestNotebookAccess = async (c: AppContext): Promise<NotebookAccess> => {
  const auth = c.get("auth");
  if (!auth || auth.kind !== "agent" || auth.notebookIds == null) {
    return UNRESTRICTED_NOTEBOOK_ACCESS;
  }
  return resolveNotebookAccess(c.env.storage.db, auth.workspaceId, auth.notebookIds, auth.notebookAccessLevel);
};
