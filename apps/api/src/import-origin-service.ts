import type { ImportFormat, ImportOriginMatch } from "@rtnote/shared/note-import/types";
import type { DatabaseAdapter } from "./storage-contract";
import { isoNow } from "./entity-utils";

// These rows share memo_import_sources with the per-task rows. Task sources end
// in a UUID, so the two can never collide. Deleting a note for good removes them.
const originSource = (format: ImportFormat) => `third-party-${format}-origin`;

type OriginRow = {
  external_id: string;
  id: string;
  notebook_id: string;
  revision: number;
  content_hash: string;
  created_at: string;
  updated_at: string;
};

/** Primary-key lookups only. A note in the trash does not count as imported. */
export const findImportOrigins = async (
  db: DatabaseAdapter,
  workspaceId: string,
  format: ImportFormat,
  keys: string[],
): Promise<ImportOriginMatch[]> => {
  const { results } = await db.prepare(
    `SELECT s.external_id, m.id, m.notebook_id, c.revision, c.content_hash, m.created_at, m.updated_at
     FROM memo_import_sources s
     JOIN memos m ON m.id = s.memo_id AND m.workspace_id = s.workspace_id AND m.is_deleted = 0
     JOIN memo_contents c ON c.memo_id = m.id
     WHERE s.workspace_id = ? AND s.source = ? AND s.external_id IN (${keys.map(() => "?").join(", ")})`,
  ).bind(workspaceId, originSource(format), ...keys).all<OriginRow>();
  return results.map((row) => ({
    key: row.external_id,
    memo: {
      id: row.id,
      notebookId: row.notebook_id,
      revision: row.revision,
      contentHash: row.content_hash,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
  }));
};

/** Remember completed notes. The latest copy wins when a file is imported again on purpose. */
export const recordImportOrigins = async (
  db: DatabaseAdapter,
  workspaceId: string,
  format: ImportFormat,
  items: Array<{ key: string; memoId: string }>,
) => {
  const now = isoNow();
  await db.batch(items.map(({ key, memoId }) => db.prepare(
    `INSERT INTO memo_import_sources (workspace_id, source, external_id, memo_id, created_at, updated_at)
     SELECT ?, ?, ?, id, ?, ? FROM memos WHERE id = ? AND workspace_id = ?
     ON CONFLICT(workspace_id, source, external_id) DO UPDATE SET memo_id = excluded.memo_id, updated_at = excluded.updated_at`,
  ).bind(workspaceId, originSource(format), key, now, now, memoId, workspaceId)));
};
