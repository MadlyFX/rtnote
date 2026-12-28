-- Resumable uploads: who started a session, whether it is being assembled, and
-- a digest per part so that a client can prove it is sending the same file.
-- Sessions from an older server keep NULL here and cannot be resumed.
ALTER TABLE resource_uploads ADD COLUMN created_by_type TEXT;
ALTER TABLE resource_uploads ADD COLUMN created_by_id TEXT;
ALTER TABLE resource_uploads ADD COLUMN completing_at TEXT;
ALTER TABLE resource_upload_parts ADD COLUMN content_md5 TEXT;
