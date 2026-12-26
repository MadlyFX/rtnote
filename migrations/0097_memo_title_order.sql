-- Natural title order: "Chapter 2" sorts before "Chapter 10".
--
-- memo_title_keys computes one note's sort key. It is a view because a trigger
-- cannot contain WITH. Always filter it by id. The key must equal
-- memoTitleSortKey() in packages/shared/src/memo-title.ts:
--   1. untitled notes sort as "Untitled note"; ASCII letters are lowercased;
--   2. a leading Chinese ordinal marker (chapter, parenthesised or list
--      number) becomes "<number>.";
--   3. each run of digits becomes its five-digit length and the run itself,
--      without leading zeros, so numbers of any size compare as text.
CREATE VIEW memo_title_keys AS
SELECT m.id, (
  WITH RECURSIVE
  title(t) AS (
    SELECT lower(CASE WHEN m.title IS NULL OR m.title IN ('', '无标题笔记') THEN 'Untitled note' ELSE m.title END)
  ),
  body(t, b) AS (
    SELECT t, CASE WHEN substr(t, 1, 1) IN ('第', '（') THEN substr(t, 2) ELSE t END FROM title
  ),
  parts(t, n, tail) AS (
    SELECT t, substr(b, 1, length(b) - length(ltrim(b, '一二三四五六七八九十0123456789'))),
           ltrim(b, '一二三四五六七八九十0123456789') FROM body
  ),
  ordinal(t, tail, value) AS (
    SELECT t, tail, CASE
      WHEN n <> '' AND n NOT GLOB '*[^0-9]*' THEN n
      WHEN length(n) = 1 AND instr('一二三四五六七八九十', n) > 0 THEN instr('一二三四五六七八九十', n)
      WHEN n GLOB '十[一二三四五六七八九]' THEN 10 + instr('一二三四五六七八九', substr(n, 2))
      WHEN substr(n, 1, 2) GLOB '[二三四五六七八九]十' AND (length(n) = 2 OR (length(n) = 3 AND substr(n, 3) GLOB '[一二三四五六七八九]'))
        THEN 10 * instr('一二三四五六七八九', substr(n, 1, 1)) + instr('一二三四五六七八九', substr(n, 3, 1)) * (length(n) = 3)
    END FROM parts
  ),
  normalized(s) AS (
    SELECT CASE WHEN value IS NOT NULL AND (
        (substr(t, 1, 1) = '第' AND substr(tail, 1, 1) = '章') OR
        (substr(t, 1, 1) = '（' AND substr(tail, 1, 1) = '）') OR
        (substr(t, 1, 1) NOT IN ('第', '（') AND substr(tail, 1, 1) = '、'))
      THEN value || '.' || substr(tail, 2) ELSE t END FROM ordinal
  ),
  -- key: finished text; s: the rest, p: position of its first digit; the
  -- appended digits guarantee a match, past the end when s has none.
  runs(key, s, p) AS (
    SELECT '', s, min(instr(s || '0', '0'), instr(s || '1', '1'), instr(s || '2', '2'), instr(s || '3', '3'), instr(s || '4', '4'),
                      instr(s || '5', '5'), instr(s || '6', '6'), instr(s || '7', '7'), instr(s || '8', '8'), instr(s || '9', '9'))
    FROM normalized
    UNION ALL
    SELECT key || substr(s, 1, p - 1) || (
             SELECT printf('%05d', length(d)) || d
             FROM (SELECT ltrim(substr(s, p, length(s) - p + 1 - length(ltrim(substr(s, p), '0123456789'))), '0') AS d)
           ),
           ltrim(substr(s, p), '0123456789'),
           (SELECT min(instr(r || '0', '0'), instr(r || '1', '1'), instr(r || '2', '2'), instr(r || '3', '3'), instr(r || '4', '4'),
                       instr(r || '5', '5'), instr(r || '6', '6'), instr(r || '7', '7'), instr(r || '8', '8'), instr(r || '9', '9'))
            FROM (SELECT ltrim(substr(s, p), '0123456789') AS r))
    FROM runs WHERE p <= length(s)
  )
  SELECT key || s FROM runs WHERE p > length(s)
) AS sort_key
FROM memos m;

-- Indexed keys for the server's paged lists. It starts empty: triggers keep it
-- current from here on, and backfillMemoTitleFeed() adds existing notes in
-- primary-key batches the first time someone sorts by title. Lists keep the
-- previous title order until memo_title_backfill is empty. Ties use the
-- creation time, so saving a note's body never writes here.
CREATE TABLE memo_title_feed (
  id TEXT PRIMARY KEY REFERENCES memos(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  notebook_id TEXT NOT NULL,
  is_pinned INTEGER NOT NULL,
  sort_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_memo_title_feed_workspace_asc ON memo_title_feed(workspace_id, is_pinned DESC, sort_key, created_at DESC, id DESC);
CREATE INDEX idx_memo_title_feed_workspace_desc ON memo_title_feed(workspace_id, is_pinned DESC, sort_key DESC, created_at DESC, id DESC);
CREATE INDEX idx_memo_title_feed_notebook_asc ON memo_title_feed(workspace_id, notebook_id, is_pinned DESC, sort_key, created_at DESC, id DESC);
CREATE INDEX idx_memo_title_feed_notebook_desc ON memo_title_feed(workspace_id, notebook_id, is_pinned DESC, sort_key DESC, created_at DESC, id DESC);

-- One row while existing notes are still missing; after_id is the last note copied.
CREATE TABLE memo_title_backfill (id INTEGER PRIMARY KEY CHECK (id = 1), after_id TEXT NOT NULL);
INSERT INTO memo_title_backfill SELECT 1, '' WHERE EXISTS (SELECT 1 FROM memos);

-- Wrangler needs each trigger on one line.
CREATE TRIGGER memo_title_feed_insert AFTER INSERT ON memos WHEN NEW.is_deleted = 0 BEGIN INSERT INTO memo_title_feed (id, workspace_id, notebook_id, is_pinned, sort_key, created_at) SELECT NEW.id, NEW.workspace_id, NEW.notebook_id, NEW.is_pinned, k.sort_key, NEW.created_at FROM memo_title_keys k WHERE k.id = NEW.id ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id, notebook_id = excluded.notebook_id, is_pinned = excluded.is_pinned, sort_key = excluded.sort_key, created_at = excluded.created_at; END;
CREATE TRIGGER memo_title_feed_update AFTER UPDATE OF title, workspace_id, notebook_id, is_pinned, is_deleted, created_at ON memos WHEN NEW.is_deleted = 0 AND (OLD.title IS NOT NEW.title OR OLD.workspace_id IS NOT NEW.workspace_id OR OLD.notebook_id IS NOT NEW.notebook_id OR OLD.is_pinned IS NOT NEW.is_pinned OR OLD.is_deleted IS NOT NEW.is_deleted OR OLD.created_at IS NOT NEW.created_at) BEGIN INSERT INTO memo_title_feed (id, workspace_id, notebook_id, is_pinned, sort_key, created_at) SELECT NEW.id, NEW.workspace_id, NEW.notebook_id, NEW.is_pinned, k.sort_key, NEW.created_at FROM memo_title_keys k WHERE k.id = NEW.id ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id, notebook_id = excluded.notebook_id, is_pinned = excluded.is_pinned, sort_key = excluded.sort_key, created_at = excluded.created_at; END;
CREATE TRIGGER memo_title_feed_trash AFTER UPDATE OF is_deleted ON memos WHEN NEW.is_deleted <> 0 BEGIN DELETE FROM memo_title_feed WHERE id = NEW.id; END;
