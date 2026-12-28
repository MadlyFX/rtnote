import type { DatabaseAdapter } from "./storage-contract";

const BATCH_SIZE = 250;
const BATCHES_PER_RUN = 5;

/**
 * Copies the title keys of notes that existed before migration 0097 into
 * memo_title_feed. Each batch is one transaction that continues after the last
 * copied primary key, so every note is read once however often this runs, and
 * overlapping runs only repeat harmless work. Returns whether notes remain.
 */
export const backfillMemoTitleFeed = async (
  database: DatabaseAdapter,
  { batchSize = BATCH_SIZE, batches = BATCHES_PER_RUN } = {},
): Promise<boolean> => {
  const next = `SELECT id FROM memos
    WHERE id > (SELECT after_id FROM memo_title_backfill)
    ORDER BY id LIMIT ${batchSize}`;
  for (let batch = 0; batch < batches; batch += 1) {
    if (!await isMemoTitleBackfillPending(database)) return false;
    await database.batch([
      database.prepare(
        `INSERT OR IGNORE INTO memo_title_feed (id, workspace_id, notebook_id, is_pinned, sort_key, created_at)
         SELECT m.id, m.workspace_id, m.notebook_id, m.is_pinned, k.sort_key, m.created_at
         FROM (${next}) batch
         CROSS JOIN memos m ON m.id = batch.id
         CROSS JOIN memo_title_keys k ON k.id = m.id
         WHERE m.is_deleted = 0`,
      ),
      database.prepare(
        `UPDATE memo_title_backfill SET after_id = COALESCE((SELECT MAX(id) FROM (${next})), after_id)`,
      ),
      database.prepare(
        `DELETE FROM memo_title_backfill
         WHERE NOT EXISTS (SELECT 1 FROM memos WHERE id > memo_title_backfill.after_id LIMIT 1)`,
      ),
    ]);
  }
  return isMemoTitleBackfillPending(database);
};

export const isMemoTitleBackfillPending = async (database: DatabaseAdapter): Promise<boolean> =>
  Boolean(await database.prepare("SELECT id FROM memo_title_backfill").bind().first());
