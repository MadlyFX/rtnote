-- Optional notebook limits for API tokens.
--
-- notebook_ids_json: NULL keeps today's behaviour, where the token reaches
-- every notebook in its workspace. A JSON array of notebook ids limits it to
-- those notebooks and everything inside them. An empty or unreadable array
-- gives no access.
-- notebook_access_level: 'read' or 'write', applied to the whole list.
ALTER TABLE api_tokens ADD COLUMN notebook_ids_json TEXT;
ALTER TABLE api_tokens ADD COLUMN notebook_access_level TEXT
  CHECK (notebook_access_level IS NULL OR notebook_access_level IN ('read', 'write'));
