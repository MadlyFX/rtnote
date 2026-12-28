import {
  createExcerpt,
  DEFAULT_MEMO_TITLE,
  LEGACY_DEFAULT_MEMO_TITLES,
  normalizeLegacyMemoTitle,
  docToText,
  markdownToDoc,
  getDiagramSummary,
  getInfographicSummary,
  getPosterSummary,
  getTableSummary,
  resolveMemoListScope,
  type MemoSummary,
} from "@rtnote/shared";
import { isMemoTitleBackfillPending } from "./memo-title-backfill";
import { clampNumber, parseJsonArray } from "./entity-utils";
import {
  memoNotebookAccessSql,
  notebookAccessBinds,
  type NotebookAccess,
} from "./token-notebook-access";
import { allNotesHiddenIdsSql } from "./notebook-service";
import type { DatabaseAdapter } from "./storage-contract";

export type MemoSummaryRow = {
  id: string;
  notebook_id: string;
  title: string | null;
  excerpt: string;
  sort_key?: string;
  content_text?: string | null;
  is_poster?: number;
  content_markdown?: string | null;
  tags_json: string;
  is_pinned: number;
  is_archived: number;
  is_deleted: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  revision: number;
};

type MemoListSortMode = "updated-desc" | "created-desc" | "title-asc" | "title-desc";
type MemoListFilterMode = "all" | "tagged" | "untagged" | "pinned";

type MemoListCursor = {
  sort: MemoListSortMode;
  id: string;
  pinned?: number;
  updatedAt?: string;
  createdAt?: string;
  deletedAt?: string | null;
  /** Literal title order, used until every note has a natural-order key. */
  title?: string;
  /** Natural title order. */
  titleKey?: string;
};

export type ListMemosInput = {
  workspaceId: string;
  /** "all-notes" leaves out the notebooks this user hid from All notes. */
  scope?: string;
  userId?: string;
  includeTotal?: boolean;
  notebookId?: string;
  includeNotebookDescendants?: boolean;
  query?: string;
  tag?: string;
  includeTrash?: boolean;
  sort?: string;
  filter?: string;
  limit?: number;
  cursor?: string;
  notebookAccess?: NotebookAccess;
};

export type ListMemosResult = {
  memos: MemoSummary[];
  totalCount?: number;
  nextCursor: string | null;
};

const DEFAULT_MEMO_LIST_LIMIT = 100;
const MAX_MEMO_LIST_LIMIT = 200;

export const mapMemoSummary = (row: MemoSummaryRow): MemoSummary => ({
  id: row.id,
  notebookId: row.notebook_id,
  title: row.title,
  excerpt:
    row.excerpt ||
    createExcerpt(row.content_text ?? "") ||
    createExcerpt(docToText(markdownToDoc(row.content_markdown ?? ""))),
  ...getDiagramSummary(row.content_markdown),
  ...getInfographicSummary(row.content_markdown),
  ...getPosterSummary(row.content_markdown),
  ...(row.is_poster !== undefined ? { poster: Boolean(row.is_poster) } : {}),
  ...getTableSummary(row.content_markdown),
  tags: parseJsonArray(row.tags_json),
  isPinned: Boolean(row.is_pinned),
  isArchived: Boolean(row.is_archived),
  isDeleted: Boolean(row.is_deleted),
  revision: row.revision,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  deletedAt: row.deleted_at,
});

// The legacy default title is stored as RTNote's, so both read as untitled.
const normalizeMemoTitle = (value: string | null | undefined) => {
  const title = value?.trim();
  return title ? normalizeLegacyMemoTitle(title) : DEFAULT_MEMO_TITLE;
};

const sqlString = (value: string) => `'${value.replace(/'/g, "''")}'`;

// Sorts untitled notes, including those with RTNote's default title, as
// "Untitled note". The cursor title from normalizeMemoTitle must match it.
const TITLE_SORT_EXPRESSION = `LOWER(CASE WHEN m.title IS NULL OR m.title IN (${
  ["", ...LEGACY_DEFAULT_MEMO_TITLES].map(sqlString).join(", ")
}) THEN ${sqlString(DEFAULT_MEMO_TITLE)} ELSE m.title END)`;

const normalizeMemoListSort = (value: string | undefined): MemoListSortMode =>
  value === "created-desc" || value === "title-asc" || value === "title-desc" ? value : "updated-desc";

export const isTitleSort = (sort: string | undefined): sort is "title-asc" | "title-desc" =>
  sort === "title-asc" || sort === "title-desc";

const normalizeMemoListFilter = (value: string | undefined): MemoListFilterMode =>
  value === "tagged" || value === "untagged" || value === "pinned" ? value : "all";


const encodeMemoListCursor = (
  memo: MemoSummaryRow,
  sort: MemoListSortMode,
  includeTrash: boolean,
) => {
  const cursor: MemoListCursor = { sort, id: memo.id };
  if (includeTrash) cursor.deletedAt = memo.deleted_at;
  else cursor.pinned = memo.is_pinned;

  if (sort === "created-desc") cursor.createdAt = memo.created_at;
  else if (isTitleSort(sort)) {
    if (memo.sort_key !== undefined) {
      cursor.titleKey = memo.sort_key;
      cursor.createdAt = memo.created_at;
    } else {
      // SQLite's LOWER only folds ASCII letters.
      cursor.title = normalizeMemoTitle(memo.title).replace(/[A-Z]/g, (letter) => letter.toLowerCase());
      cursor.updatedAt = memo.updated_at;
    }
  } else cursor.updatedAt = memo.updated_at;

  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const decodeMemoListCursor = (
  value: string | undefined,
  sort: MemoListSortMode,
): MemoListCursor | null => {
  if (!value) return null;

  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
    const cursor = JSON.parse(new TextDecoder().decode(bytes)) as Partial<MemoListCursor>;
    return cursor.sort === sort && typeof cursor.id === "string"
      ? cursor as MemoListCursor
      : null;
  } catch {
    return null;
  }
};

export const toFtsQuery = (value: string) => {
  const tokens = value.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return tokens
    .slice(0, 8)
    .map((token) => `"${token.replace(/"/g, '""')}"`)
    .join(" ");
};

export const escapeLike = (value: string) =>
  value.replace(/[\\%_]/g, (character) => `\\${character}`);

export const listMemos = async (
  database: DatabaseAdapter,
  input: ListMemosInput,
): Promise<ListMemosResult> => {
  const notebookId = input.notebookId;
  const query = input.query?.trim();
  const tag = input.tag?.trim();
  const includeTrash = input.includeTrash === true;
  const sort = normalizeMemoListSort(input.sort);
  const filter = normalizeMemoListFilter(input.filter);
  const limit = clampNumber(input.limit ?? DEFAULT_MEMO_LIST_LIMIT, 1, MAX_MEMO_LIST_LIMIT);
  const cursor = decodeMemoListCursor(input.cursor, sort);
  const deletedClause = includeTrash ? "m.is_deleted = 1" : "m.is_deleted = 0";
  // A list keeps the order it started with: a literal cursor stays literal
  // even when the last missing title key arrives between two pages.
  const natural = !includeTrash && isTitleSort(sort) && (cursor
    ? cursor.titleKey !== undefined
    : !await isMemoTitleBackfillPending(database));
  const titleSortExpression = natural ? "f.sort_key" : TITLE_SORT_EXPRESSION;
  const titleJoin = natural
    ? "INNER JOIN memo_title_feed f ON f.id = m.id AND f.workspace_id = m.workspace_id AND f.notebook_id = m.notebook_id"
    : "";
  const titleSelect = natural ? "f.sort_key, " : "";
  const baseConditions = ["m.workspace_id = ?", deletedClause];
  const baseBinds: unknown[] = [input.workspaceId];

  if (input.userId && resolveMemoListScope({ scope: input.scope, notebookId, q: query, tag, trash: includeTrash })) {
    baseConditions.push(`m.notebook_id NOT IN (${allNotesHiddenIdsSql})`);
    baseBinds.push(input.userId);
  }

  if (notebookId) {
    if (input.includeNotebookDescendants) {
      baseConditions.push(
        `m.notebook_id IN (
           WITH RECURSIVE descendants(id) AS (
             SELECT id
             FROM notebooks
             WHERE workspace_id = ? AND id = ? AND is_deleted = 0

             UNION

             SELECT n.id
             FROM notebooks n
             INNER JOIN descendants d ON n.parent_id = d.id
             WHERE n.workspace_id = ? AND n.is_deleted = 0
           )
           SELECT id FROM descendants
         )`,
      );
      baseBinds.push(input.workspaceId, notebookId, input.workspaceId);
    } else {
      baseConditions.push("m.notebook_id = ?");
      baseBinds.push(notebookId);
    }
  }

  if (input.notebookAccess?.restricted) {
    baseConditions.push(memoNotebookAccessSql("m.notebook_id", input.notebookAccess, "read"));
    baseBinds.push(...notebookAccessBinds(input.notebookAccess, "read"));
  }

  if (tag) {
    baseConditions.push(
      "EXISTS (SELECT 1 FROM memo_tags mt WHERE mt.memo_id = m.id AND mt.workspace_id = ? AND mt.normalized_name = LOWER(?))",
    );
    baseBinds.push(input.workspaceId, tag);
  }

  if (filter === "tagged") baseConditions.push("m.tags_json <> '[]'");
  else if (filter === "untagged") baseConditions.push("m.tags_json = '[]'");
  else if (filter === "pinned") baseConditions.push("m.is_pinned = 1");

  const getOrderBy = () => {
    if (includeTrash) return "m.deleted_at DESC, m.id DESC";
    if (sort === "created-desc") return "m.is_pinned DESC, m.created_at DESC, m.id DESC";
    if (isTitleSort(sort)) {
      const direction = sort === "title-desc" ? "DESC" : "ASC";
      if (natural) return `f.is_pinned DESC, f.sort_key ${direction}, f.created_at DESC, f.id DESC`;
      return `m.is_pinned DESC, ${titleSortExpression} ${direction}, m.updated_at DESC, m.id DESC`;
    }
    return "m.is_pinned DESC, m.updated_at DESC, m.id DESC";
  };

  const cursorConditions = [...baseConditions];
  const cursorBinds = [...baseBinds];
  if (cursor) {
    if (includeTrash) {
      cursorConditions.push("(m.deleted_at < ? OR (m.deleted_at = ? AND m.id < ?))");
      cursorBinds.push(cursor.deletedAt ?? "", cursor.deletedAt ?? "", cursor.id);
    } else if (sort === "created-desc") {
      cursorConditions.push("(m.is_pinned < ? OR (m.is_pinned = ? AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))))");
      cursorBinds.push(cursor.pinned ?? 0, cursor.pinned ?? 0, cursor.createdAt ?? "", cursor.createdAt ?? "", cursor.id);
    } else if (isTitleSort(sort)) {
      const titleOperator = sort === "title-desc" ? "<" : ">";
      const tieColumn = natural ? "m.created_at" : "m.updated_at";
      const tieValue = (natural ? cursor.createdAt : cursor.updatedAt) ?? "";
      const title = (natural ? cursor.titleKey : cursor.title) ?? "";
      cursorConditions.push(
        `(m.is_pinned < ? OR (m.is_pinned = ? AND (${titleSortExpression} ${titleOperator} ? OR (${titleSortExpression} = ? AND (${tieColumn} < ? OR (${tieColumn} = ? AND m.id < ?))))))`,
      );
      cursorBinds.push(cursor.pinned ?? 0, cursor.pinned ?? 0, title, title, tieValue, tieValue, cursor.id);
    } else {
      cursorConditions.push("(m.is_pinned < ? OR (m.is_pinned = ? AND (m.updated_at < ? OR (m.updated_at = ? AND m.id < ?))))");
      cursorBinds.push(cursor.pinned ?? 0, cursor.pinned ?? 0, cursor.updatedAt ?? "", cursor.updatedAt ?? "", cursor.id);
    }
  }

  const pageLimit = limit + 1;
  const finish = (rows: MemoSummaryRow[], totalCount: number | undefined): ListMemosResult => {
    const page = rows.slice(0, limit);
    return {
      memos: page.map(mapMemoSummary),
      ...(input.includeTotal === false ? {} : { totalCount: totalCount ?? page.length }),
      nextCursor: rows.length > limit
        ? encodeMemoListCursor(page[page.length - 1], sort, includeTrash)
        : null,
    };
  };

  if (query) {
    const ftsQuery = toFtsQuery(query);
    const likeQuery = `%${escapeLike(query)}%`;
    if (ftsQuery) {
      const searchPrefix = [ftsQuery, likeQuery, likeQuery, likeQuery];
      const [rows, totalRow] = await Promise.all([
        database.prepare(
          `WITH raw_matches(memo_id, rank) AS (
             SELECT memo_id, bm25(memos_fts)
             FROM memos_fts
             WHERE memos_fts MATCH ?

             UNION ALL

             SELECT m.id, 100.0
             FROM memos m
             INNER JOIN memo_contents c ON c.memo_id = m.id
             WHERE m.title LIKE ? ESCAPE '\\'
                OR c.content_text LIKE ? ESCAPE '\\'
                OR m.tags_json LIKE ? ESCAPE '\\'
           ),
           search_matches AS (
             SELECT memo_id, MIN(rank) AS rank
             FROM raw_matches
             GROUP BY memo_id
           )
           SELECT m.id, ${titleSelect}m.notebook_id, m.title, m.excerpt, m.tags_json, m.is_pinned,
                  m.is_archived, m.is_deleted, m.created_at, m.updated_at, m.deleted_at, mc.revision,
                  mc.content_text, mc.content_markdown
           FROM search_matches s
           INNER JOIN memos m ON m.id = s.memo_id
           INNER JOIN memo_contents mc ON mc.memo_id = m.id
           ${titleJoin}
           WHERE ${cursorConditions.join(" AND ")}
           ORDER BY ${getOrderBy()}
           LIMIT ?`,
        ).bind(...searchPrefix, ...cursorBinds, pageLimit).all<MemoSummaryRow>(),
        input.includeTotal === false ? Promise.resolve(null) : database.prepare(
          `WITH raw_matches(memo_id) AS (
             SELECT memo_id
             FROM memos_fts
             WHERE memos_fts MATCH ?

             UNION ALL

             SELECT m.id
             FROM memos m
             INNER JOIN memo_contents c ON c.memo_id = m.id
             WHERE m.title LIKE ? ESCAPE '\\'
                OR c.content_text LIKE ? ESCAPE '\\'
                OR m.tags_json LIKE ? ESCAPE '\\'
           ),
           search_matches AS (
             SELECT memo_id
             FROM raw_matches
             GROUP BY memo_id
           )
           SELECT COUNT(*) AS count
           FROM search_matches s
           INNER JOIN memos m ON m.id = s.memo_id
           WHERE ${baseConditions.join(" AND ")}`,
        ).bind(...searchPrefix, ...baseBinds).first<{ count: number }>(),
      ]);
      return finish(rows.results, totalRow?.count);
    }

    const searchClause = "(m.title LIKE ? ESCAPE '\\' OR mc.content_text LIKE ? ESCAPE '\\' OR m.tags_json LIKE ? ESCAPE '\\')";
    const searchConditions = [...baseConditions, searchClause];
    const searchBinds = [...baseBinds, likeQuery, likeQuery, likeQuery];
    const searchCursorConditions = [...cursorConditions, searchClause];
    const searchCursorBinds = [...cursorBinds, likeQuery, likeQuery, likeQuery];
    const [rows, totalRow] = await Promise.all([
      database.prepare(
        `SELECT m.id, ${titleSelect}m.notebook_id, m.title, m.excerpt, m.tags_json, m.is_pinned,
                m.is_archived, m.is_deleted, m.created_at, m.updated_at, m.deleted_at, mc.revision,
                mc.content_text, mc.content_markdown
         FROM memos m
         INNER JOIN memo_contents mc ON mc.memo_id = m.id
         ${titleJoin}
         WHERE ${searchCursorConditions.join(" AND ")}
         ORDER BY ${getOrderBy()}
         LIMIT ?`,
      ).bind(...searchCursorBinds, pageLimit).all<MemoSummaryRow>(),
      input.includeTotal === false ? Promise.resolve(null) : database.prepare(
        `SELECT COUNT(*) AS count
         FROM memos m
         INNER JOIN memo_contents mc ON mc.memo_id = m.id
         WHERE ${searchConditions.join(" AND ")}`,
      ).bind(...searchBinds).first<{ count: number }>(),
    ]);
    return finish(rows.results, totalRow?.count);
  }

  const readPage = async (conditions: string[], binds: unknown[], rowLimit: number) => (await
    database.prepare(
      `SELECT m.id, ${titleSelect}m.notebook_id, m.title, m.excerpt, m.tags_json, m.is_pinned,
              m.is_archived, m.is_deleted, m.created_at, m.updated_at, m.deleted_at, mc.revision,
              mc.content_text, mc.content_markdown
       FROM memos m
       INNER JOIN memo_contents mc ON mc.memo_id = m.id
       ${titleJoin}
       WHERE ${conditions.join(" AND ")}
       ORDER BY ${getOrderBy()}
       LIMIT ?`,
    ).bind(...binds, rowLimit).all<MemoSummaryRow>()).results;

  const readRows = async () => {
    if (!natural || !cursor) return readPage(cursorConditions, cursorBinds, pageLimit);
    // One OR condition would make SQLite walk the index from its start on every
    // page. Each of these adjacent ranges starts right after the cursor.
    const pinned = cursor.pinned ?? 0;
    const ranges: Array<[string, unknown[]]> = [
      ["f.is_pinned = ? AND f.sort_key = ? AND (f.created_at, f.id) < (?, ?)", [pinned, cursor.titleKey, cursor.createdAt ?? "", cursor.id]],
      [`f.is_pinned = ? AND f.sort_key ${sort === "title-desc" ? "<" : ">"} ?`, [pinned, cursor.titleKey]],
      ...(pinned ? [["f.is_pinned = 0", []] as [string, unknown[]]] : []),
    ];
    const rows: MemoSummaryRow[] = [];
    for (const [condition, binds] of ranges) {
      rows.push(...await readPage([...baseConditions, condition], [...baseBinds, ...binds], pageLimit - rows.length));
      if (rows.length >= pageLimit) break;
    }
    return rows;
  };

  const [rows, totalRow] = await Promise.all([
    readRows(),
    input.includeTotal === false ? Promise.resolve(null) : database.prepare(
      `SELECT COUNT(*) AS count
       FROM memos m
       WHERE ${baseConditions.join(" AND ")}`,
    ).bind(...baseBinds).first<{ count: number }>(),
  ]);
  return finish(rows, totalRow?.count);
};
