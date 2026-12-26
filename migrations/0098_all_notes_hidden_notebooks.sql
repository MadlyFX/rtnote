-- Notebooks each user keeps out of their own All notes list. The desktop
-- database belongs to one account and stores its rows as user 'local'.
CREATE TABLE all_notes_hidden_notebooks (
  user_id TEXT NOT NULL,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON UPDATE CASCADE ON DELETE CASCADE,
  PRIMARY KEY (user_id, notebook_id)
) WITHOUT ROWID;
