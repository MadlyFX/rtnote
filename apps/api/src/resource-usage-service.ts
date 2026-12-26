import type { ResourceUsage } from "@rtnote/shared";
import type { DatabaseAdapter } from "./storage-contract";

export const RESOURCE_USAGE_MAX_IDS = 500;

/**
 * Where notes still show these attachments. It runs when someone is about to
 * delete attachments, never for a list page or a poll: it reads each note of the
 * workspace once, whatever the number of attachments. Older versions are only
 * looked up in the note that owns the attachment.
 */
export const findResourceUsage = async (
  db: DatabaseAdapter,
  workspaceId: string,
  resourceIds: string[],
): Promise<ResourceUsage[]> => {
  const owned = await db.prepare(
    `SELECT r.id FROM json_each(?) j
     CROSS JOIN resources r ON r.id = j.value
     JOIN memos m ON m.id = r.memo_id
     WHERE m.workspace_id = ? AND r.is_deleted = 0`,
  ).bind(JSON.stringify([...new Set(resourceIds)]), workspaceId).all<{ id: string }>();
  const ids = owned.results.map((row) => row.id);
  if (!ids.length) return [];

  const current = await db.prepare(
    `SELECT j.value AS id, COUNT(*) AS note_count
     FROM memos m
     CROSS JOIN memo_contents c ON c.memo_id = m.id
     CROSS JOIN json_each(?) j
     WHERE m.workspace_id = ? AND instr(c.content_json, 'resource') > 0 AND instr(c.content_json, j.value) > 0
     GROUP BY j.value`,
  ).bind(JSON.stringify(ids), workspaceId).all<{ id: string; note_count: number }>();
  const noteCounts = new Map(current.results.map((row) => [row.id, Number(row.note_count)]));

  const unused = ids.filter((id) => !noteCounts.has(id));
  const older = unused.length
    ? await db.prepare(
      `SELECT DISTINCT r.id
       FROM json_each(?) j
       CROSS JOIN resources r ON r.id = j.value
       CROSS JOIN memo_revisions v ON v.memo_id = r.memo_id
       WHERE instr(v.content_json, r.id) > 0`,
    ).bind(JSON.stringify(unused)).all<{ id: string }>()
    : { results: [] };
  const inOlderVersions = new Set(older.results.map((row) => row.id));
  return ids.map((id) => ({ id, noteCount: noteCounts.get(id) ?? 0, inOlderVersions: inOlderVersions.has(id) }));
};
