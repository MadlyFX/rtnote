mod catalog;
mod database;
mod memo;
mod note_summary;
mod rpc;
mod sync;

use database::{data_dir, migrations_dir, open_database};
use rpc::{handle, RpcError, RpcRequest, PROTOCOL_VERSION};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{self, BufRead, Write};
use std::time::{SystemTime, UNIX_EPOCH};

fn enqueue_change(
    database: &Connection,
    kind: &str,
    entity_id: &str,
    payload: &Value,
) -> Result<(), String> {
    if kind == "memo.update" {
        let existing: Option<(i64, String, String)> = database
            .query_row(
                "SELECT id, payload_json, status FROM _rtnote_sidecar_outbox WHERE kind = 'memo.update' AND entity_id = ?1 AND status IN ('pending', 'error', 'conflict') ORDER BY id LIMIT 1",
                [entity_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((outbox_id, existing_payload, existing_status)) = existing {
            let previous: Value =
                serde_json::from_str(&existing_payload).unwrap_or_else(|_| json!({}));
            let mut merged = payload.clone();
            if let (Some(merged_object), Some(previous_object)) =
                (merged.as_object_mut(), previous.as_object())
            {
                // Keep the original remote base while replacing the document
                // with the newest local snapshot. This avoids conflicts caused
                // solely by multiple offline autosaves.
                for key in ["expectedRevision", "expectedContentHash", "editSessionId"] {
                    if let Some(value) = previous_object.get(key) {
                        merged_object.insert(key.to_owned(), value.clone());
                    }
                }
            }
            database
                .execute(
                    "UPDATE _rtnote_sidecar_outbox
                 SET payload_json = ?1,
                     status = CASE WHEN ?2 = 'conflict' THEN 'conflict' ELSE 'pending' END,
                     last_error = CASE WHEN ?2 = 'conflict' THEN last_error ELSE NULL END,
                     last_error_code = CASE WHEN ?2 = 'conflict' THEN last_error_code ELSE NULL END,
                     retryable = 1,
                     next_attempt_at = NULL,
                     version = version + 1,
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                 WHERE id = ?3",
                    rusqlite::params![merged.to_string(), existing_status, outbox_id],
                )
                .map(|_| ())
                .map_err(|e| e.to_string())?;
            return Ok(());
        }
    }
    database.execute(
        "INSERT INTO _rtnote_sidecar_outbox (kind, entity_id, payload_json) VALUES (?1, ?2, ?3)",
        rusqlite::params![kind, entity_id, payload.to_string()],
    ).map(|_| ()).map_err(|e| e.to_string())
}

fn memo_remap_base_key(memo_id: &str) -> String {
    format!("memo.remap-base:{memo_id}")
}

fn id_remap_key(kind: &str, temporary_id: &str) -> String {
    format!("{kind}.remap:{temporary_id}")
}

fn record_id_remap(
    database: &Connection,
    kind: &str,
    temporary_id: &str,
    remote_id: &str,
) -> Result<(), String> {
    if temporary_id.is_empty() || remote_id.is_empty() || temporary_id == remote_id {
        return Ok(());
    }
    set_meta(database, &id_remap_key(kind, temporary_id), remote_id)
}

fn resolve_remapped_id(
    database: &Connection,
    kind: &str,
    temporary_prefix: &str,
    raw_id: &str,
) -> String {
    if !raw_id.starts_with(temporary_prefix) {
        return raw_id.to_owned();
    }
    let mut current = raw_id.to_owned();
    for _ in 0..4 {
        let Some(next) = meta_value(database, &id_remap_key(kind, &current)) else {
            break;
        };
        if next.is_empty() || next == current {
            break;
        }
        current = next;
        if !current.starts_with(temporary_prefix) {
            break;
        }
    }
    current
}

fn resolve_remapped_memo_base(
    database: &Connection,
    memo_id: &str,
    expected_revision: i64,
    expected_content_hash: &str,
) -> (i64, String, bool) {
    let key = memo_remap_base_key(memo_id);
    let Some(marker) =
        meta_value(database, &key).and_then(|value| serde_json::from_str::<Value>(&value).ok())
    else {
        return (expected_revision, expected_content_hash.to_owned(), false);
    };
    let matches_temporary_base = marker.get("temporaryRevision").and_then(Value::as_i64)
        == Some(expected_revision)
        && marker.get("temporaryContentHash").and_then(Value::as_str)
            == Some(expected_content_hash);
    if !matches_temporary_base {
        return (expected_revision, expected_content_hash.to_owned(), false);
    }
    (
        marker
            .get("remoteRevision")
            .and_then(Value::as_i64)
            .unwrap_or(expected_revision),
        marker
            .get("remoteContentHash")
            .and_then(Value::as_str)
            .unwrap_or(expected_content_hash)
            .to_owned(),
        true,
    )
}

fn meta_value(database: &Connection, key: &str) -> Option<String> {
    database
        .query_row(
            "SELECT value FROM _rtnote_sidecar_meta WHERE key = ?1",
            [key],
            |row| row.get(0),
        )
        .ok()
}

fn set_meta(database: &Connection, key: &str, value: &str) -> Result<(), String> {
    database.execute(
        "INSERT INTO _rtnote_sidecar_meta (key, value, updated_at) VALUES (?1, ?2, strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        rusqlite::params![key, value],
    ).map(|_| ()).map_err(|e| e.to_string())
}

fn string_param(params: &Value, key: &str) -> Result<String, String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| format!("Missing string parameter: {key}"))
}

fn bool_param(params: &Value, key: &str, default: bool) -> bool {
    params.get(key).and_then(Value::as_bool).unwrap_or(default)
}

fn now_id(prefix: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{prefix}_{nanos}")
}

fn content_hash(markdown: &str, content_json: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(markdown.as_bytes());
    digest.update(content_json.as_bytes());
    format!("{:x}", digest.finalize())
}

fn markdown_doc(markdown: &str) -> Value {
    let content: Vec<Value> = markdown
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| json!({ "type": "paragraph", "content": [{ "type": "text", "text": line }] }))
        .collect();
    json!({ "type": "doc", "content": if content.is_empty() { vec![json!({ "type": "paragraph" })] } else { content } })
}

fn tags_from_json(value: &str) -> Vec<String> {
    serde_json::from_str(value).unwrap_or_default()
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = data_dir();
    let mut database = open_database(&root, &migrations_dir())?;
    println!(
        "{}",
        json!({ "event": "ready", "protocolVersion": PROTOCOL_VERSION })
    );
    io::stdout().flush()?;

    for line in io::stdin().lock().lines() {
        let line = line?;
        let request: RpcRequest = serde_json::from_str(&line)?;
        let request_id = request.id.clone();
        let result = match handle(request, &mut database, &root, &migrations_dir()) {
            Ok(value) => json!({ "id": request_id, "result": value }),
            Err(message) => json!({
                "id": request_id,
                "error": RpcError { code: "sidecar_error", message },
            }),
        };
        println!("{result}");
        io::stdout().flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memo::{resolve_custom_merge_title, resolve_sidecar_merge_markdown};
    use crate::sync::{apply_sync_changes, prepare_sync_bootstrap, sync_outbox_ack};

    #[test]
    fn acknowledged_deletes_clear_only_older_conflicted_memo_edits() {
        for (kind, entity_id, payload) in [
            ("memo.delete", "memo-a", json!({ "memoId": "memo-a" })),
            (
                "memo.deleteBatch",
                "batch",
                json!({ "memoIds": ["memo-a"] }),
            ),
            ("memo.emptyTrash", "trash", json!({ "memoIds": ["memo-a"] })),
        ] {
            let database = Connection::open_in_memory().unwrap();
            database
                .execute_batch(
                    "CREATE TABLE _rtnote_sidecar_outbox (
                    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, entity_id TEXT NOT NULL,
                    payload_json TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL
                );
                INSERT INTO _rtnote_sidecar_outbox VALUES
                    (1, 'memo.update', 'memo-a', '{}', 'conflict', 1),
                    (2, 'memo.update', 'memo-b', '{}', 'conflict', 1);",
                )
                .unwrap();
            database
                .execute(
                    "INSERT INTO _rtnote_sidecar_outbox VALUES (3, ?1, ?2, ?3, 'pending', 1)",
                    rusqlite::params![kind, entity_id, payload.to_string()],
                )
                .unwrap();
            database.execute(
                "INSERT INTO _rtnote_sidecar_outbox VALUES (4, 'memo.update', 'memo-a', '{}', 'conflict', 1)",
                [],
            ).unwrap();

            let stale = sync_outbox_ack(&database, &json!({ "id": 3, "version": 0 })).unwrap();
            assert_eq!(stale["superseded"], true);
            let count: i64 = database
                .query_row(
                    "SELECT COUNT(*) FROM _rtnote_sidecar_outbox WHERE status = 'conflict'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 3, "stale acknowledgement must preserve drafts");

            sync_outbox_ack(&database, &json!({ "id": 3, "version": 1 })).unwrap();
            let remaining: Vec<i64> = database
                .prepare("SELECT id FROM _rtnote_sidecar_outbox ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(
                remaining,
                vec![2, 4],
                "{kind} must clear only the deleted memo's older conflict"
            );
        }
    }

    #[test]
    fn string_param_rejects_missing_or_non_string_values() {
        assert_eq!(
            string_param(&json!({ "name": "RTNote" }), "name").unwrap(),
            "RTNote"
        );
        assert!(string_param(&json!({}), "name").is_err());
        assert!(string_param(&json!({ "name": 42 }), "name").is_err());
    }

    #[test]
    fn markdown_doc_produces_a_tiptap_document() {
        let document = markdown_doc("# Heading\n\nBody");
        assert_eq!(document.get("type").and_then(Value::as_str), Some("doc"));
        assert!(document
            .get("content")
            .and_then(Value::as_array)
            .map(|nodes| !nodes.is_empty())
            .unwrap_or(false));
    }

    #[test]
    fn content_hash_is_stable_and_content_sensitive() {
        let json = markdown_doc("same").to_string();
        let first = content_hash("same", &json);
        assert_eq!(first, content_hash("same", &json));
        assert_ne!(first, content_hash("different", &json));
    }

    #[test]
    fn merge_title_skips_untitled_sources() {
        assert_eq!(
            resolve_custom_merge_title(["Untitled note", "  Manual title  ", "Another title"]),
            Some("Manual title".to_owned())
        );
        assert_eq!(resolve_custom_merge_title(["Untitled note", "  "]), None);
        assert_eq!(
            resolve_custom_merge_title([crate::memo::LEGACY_DEFAULT_MEMO_TITLE, "Manual title"]),
            Some("Manual title".to_owned())
        );
    }

    #[test]
    fn merge_content_falls_back_to_stored_text_when_markdown_is_empty() {
        assert_eq!(
            resolve_sidecar_merge_markdown("", "Body text is still here", r#"{"type":"doc","content":[]}"#)
                .unwrap(),
            "Body text is still here"
        );
        assert_eq!(
            resolve_sidecar_merge_markdown(
                "**Keep formatting**",
                "Keep formatting",
                r#"{"type":"doc","content":[]}"#
            )
            .unwrap(),
            "**Keep formatting**"
        );
        assert!(resolve_sidecar_merge_markdown(
            "",
            "",
            r#"{"type":"doc","content":[{"type":"image","attrs":{"src":"image.png"}}]}"#
        )
        .is_err());
    }

    #[test]
    fn mirror_reset_removes_stale_cache_and_preserves_outbox_drafts() {
        let database = Connection::open_in_memory().unwrap();
        database
            .execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE _rtnote_sidecar_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
                 CREATE TABLE _rtnote_sidecar_outbox (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, entity_id TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending');
                 CREATE TABLE notebooks (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES notebooks(id) ON DELETE RESTRICT, name TEXT NOT NULL);
                 CREATE TABLE memos (id TEXT PRIMARY KEY, notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE RESTRICT, title TEXT);
                 CREATE TABLE memo_contents (memo_id TEXT PRIMARY KEY REFERENCES memos(id) ON DELETE CASCADE, content_markdown TEXT NOT NULL);
                 CREATE TABLE resources (id TEXT PRIMARY KEY, memo_id TEXT NOT NULL REFERENCES memos(id) ON DELETE RESTRICT);
                 INSERT INTO _rtnote_sidecar_meta VALUES ('sync.cursor', '42', 'now'), ('sync.identity', 'workspace-a', 'now');
                 INSERT INTO notebooks VALUES ('stale-notebook', NULL, 'Stale'), ('draft-parent', NULL, 'Draft parent'), ('draft-notebook', 'draft-parent', 'Draft');
                 INSERT INTO memos VALUES ('stale-memo', 'stale-notebook', 'Stale cache'), ('draft-memo', 'draft-notebook', 'Unsynced draft');
                 INSERT INTO memo_contents VALUES ('stale-memo', 'stale'), ('draft-memo', 'local changes');
                 INSERT INTO resources VALUES ('stale-resource', 'stale-memo'), ('draft-resource', 'draft-memo');
                 INSERT INTO _rtnote_sidecar_outbox (id, kind, entity_id, payload_json) VALUES (1, 'memo.update', 'draft-memo', '{\"memoId\":\"draft-memo\"}');",
            )
            .unwrap();

        let result = prepare_sync_bootstrap(&database, &json!({ "reset": true })).unwrap();
        assert_eq!(
            result.get("rebuiltMirror").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            database
                .query_row(
                    "SELECT COUNT(*) FROM memos WHERE id = 'stale-memo'",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        assert_eq!(
            database
                .query_row(
                    "SELECT content_markdown FROM memo_contents WHERE memo_id = 'draft-memo'",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            "local changes"
        );
        assert_eq!(
            database
                .query_row(
                    "SELECT COUNT(*) FROM notebooks WHERE id IN ('draft-parent', 'draft-notebook')",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            2
        );
        assert_eq!(
            database
                .query_row(
                    "SELECT COUNT(*) FROM resources WHERE id = 'draft-resource'",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );
        assert!(meta_value(&database, "sync.cursor").is_none());

        apply_sync_changes(
            &database,
            &json!({ "changes": [{
                "entityType": "memo",
                "operation": "upsert",
                "entityId": "draft-memo",
                "memo": { "title": "Cloud snapshot must not overwrite this" }
            }] }),
        )
        .unwrap();
        assert_eq!(
            database
                .query_row(
                    "SELECT title FROM memos WHERE id = 'draft-memo'",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            "Unsynced draft"
        );
    }

    #[test]
    fn remote_memo_references_tolerate_bootstrap_order_and_deleted_notebooks() {
        let database = Connection::open_in_memory().unwrap();
        database
            .execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE _rtnote_sidecar_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
                 CREATE TABLE notebooks (
                   id TEXT PRIMARY KEY,
                   slug TEXT,
                   is_deleted INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE TABLE memos (
                   id TEXT PRIMARY KEY,
                   notebook_id TEXT NOT NULL REFERENCES notebooks(id),
                   title TEXT,
                   excerpt TEXT NOT NULL,
                   tags_json TEXT NOT NULL,
                   is_pinned INTEGER NOT NULL,
                   is_archived INTEGER NOT NULL,
                   is_deleted INTEGER NOT NULL,
                   source_memo_ids TEXT NOT NULL,
                   merge_source_count INTEGER NOT NULL,
                   merged_into_memo_id TEXT REFERENCES memos(id),
                   created_at TEXT NOT NULL,
                   updated_at TEXT NOT NULL,
                   deleted_at TEXT
                 );
                 CREATE TABLE memo_contents (
                   memo_id TEXT PRIMARY KEY REFERENCES memos(id) ON DELETE CASCADE,
                   content_json TEXT NOT NULL,
                   content_markdown TEXT NOT NULL,
                   content_text TEXT NOT NULL,
                   content_hash TEXT NOT NULL,
                   revision INTEGER NOT NULL,
                   updated_at TEXT NOT NULL DEFAULT 'now'
                 );
                 INSERT INTO notebooks (id, slug) VALUES ('notebook-1', 'notes'), ('nb_inbox', 'inbox');",
            )
            .unwrap();

        let memo =
            |id: &str, merged_into: Option<&str>, source_ids: Vec<&str>, notebook_id: &str| {
                json!({
                    "id": id,
                    "notebookId": notebook_id,
                    "title": id,
                    "excerpt": "",
                    "tags": [],
                    "isPinned": false,
                    "isArchived": false,
                    "isDeleted": merged_into.is_some(),
                    "sourceMemoIds": source_ids,
                    "mergeSourceCount": 0,
                    "mergedIntoMemoId": merged_into,
                    "createdAt": "2026-09-06T00:00:00.000Z",
                    "updatedAt": "2026-09-06T00:00:00.000Z",
                    "deletedAt": merged_into.map(|_| "2026-09-06T00:00:00.000Z"),
                    "contentJson": { "type": "doc", "content": [] },
                    "contentMarkdown": "",
                    "contentText": "",
                    "contentHash": id,
                    "revision": 0
                })
            };
        let apply_memo = |value: Value| {
            let id = value.get("id").and_then(Value::as_str).unwrap().to_owned();
            apply_sync_changes(
                &database,
                &json!({ "changes": [{
                    "entityType": "memo",
                    "operation": "upsert",
                    "entityId": id,
                    "memo": value
                }] }),
            )
            .unwrap();
        };

        apply_memo(memo("source-before", Some("merged"), vec![], "notebook-1"));
        assert_eq!(
            database
                .query_row(
                    "SELECT merged_into_memo_id FROM memos WHERE id = 'source-before'",
                    [],
                    |row| row.get::<_, Option<String>>(0),
                )
                .unwrap(),
            None
        );

        apply_memo(memo(
            "merged",
            None,
            vec!["source-before", "source-after"],
            "notebook-1",
        ));
        apply_memo(memo("source-after", Some("merged"), vec![], "notebook-1"));

        for source_id in ["source-before", "source-after"] {
            assert_eq!(
                database
                    .query_row(
                        "SELECT merged_into_memo_id FROM memos WHERE id = ?1",
                        [source_id],
                        |row| row.get::<_, Option<String>>(0),
                    )
                    .unwrap()
                    .as_deref(),
                Some("merged")
            );
        }

        apply_memo(memo("trashed", None, vec![], "deleted-notebook"));
        assert_eq!(
            database
                .query_row(
                    "SELECT notebook_id FROM memos WHERE id = 'trashed'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
            "nb_inbox"
        );
    }

    #[test]
    fn sync_apply_recreates_inbox_and_orders_notebooks_before_memos() {
        let database = Connection::open_in_memory().unwrap();
        database
            .execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE notebooks (
                   id TEXT PRIMARY KEY,
                   parent_id TEXT REFERENCES notebooks(id),
                   name TEXT NOT NULL,
                   slug TEXT,
                   icon TEXT,
                   color TEXT,
                   color_target TEXT NOT NULL DEFAULT 'icon', is_bold INTEGER NOT NULL DEFAULT 0, icon_inverted INTEGER NOT NULL DEFAULT 0, row_inverted INTEGER NOT NULL DEFAULT 0, text_color TEXT,
                   sort_order INTEGER NOT NULL DEFAULT 0,
                   is_deleted INTEGER NOT NULL DEFAULT 0,
                   created_at TEXT NOT NULL DEFAULT 'now',
                   updated_at TEXT NOT NULL DEFAULT 'now',
                   deleted_at TEXT
                 );
                 CREATE TABLE memos (
                   id TEXT PRIMARY KEY,
                   notebook_id TEXT NOT NULL REFERENCES notebooks(id),
                   title TEXT,
                   excerpt TEXT NOT NULL,
                   tags_json TEXT NOT NULL,
                   is_pinned INTEGER NOT NULL,
                   is_archived INTEGER NOT NULL,
                   is_deleted INTEGER NOT NULL,
                   source_memo_ids TEXT NOT NULL,
                   merge_source_count INTEGER NOT NULL,
                   merged_into_memo_id TEXT REFERENCES memos(id),
                   created_at TEXT NOT NULL,
                   updated_at TEXT NOT NULL,
                   deleted_at TEXT
                 );
                 CREATE TABLE memo_contents (
                   memo_id TEXT PRIMARY KEY REFERENCES memos(id) ON DELETE CASCADE,
                   content_json TEXT NOT NULL,
                   content_markdown TEXT NOT NULL,
                   content_text TEXT NOT NULL,
                   content_hash TEXT NOT NULL,
                   revision INTEGER NOT NULL,
                   updated_at TEXT NOT NULL DEFAULT 'now'
                 );",
            )
            .unwrap();

        let memo = |id: &str, notebook_id: &str| {
            json!({
                "id": id,
                "notebookId": notebook_id,
                "title": id,
                "excerpt": "",
                "tags": [],
                "isPinned": false,
                "isArchived": false,
                "isDeleted": true,
                "sourceMemoIds": [],
                "mergeSourceCount": 0,
                "mergedIntoMemoId": null,
                "createdAt": "2026-09-10T00:00:00.000Z",
                "updatedAt": "2026-09-10T00:00:00.000Z",
                "deletedAt": "2026-09-10T00:00:00.000Z",
                "contentJson": { "type": "doc", "content": [] },
                "contentMarkdown": "",
                "contentText": "",
                "contentHash": id,
                "revision": 0
            })
        };

        apply_sync_changes(
            &database,
            &json!({ "changes": [{
                "entityType": "memo",
                "operation": "upsert",
                "entityId": "orphan-memo",
                "memo": memo("orphan-memo", "missing-notebook")
            }] }),
        )
        .unwrap();
        assert_eq!(
            database
                .query_row(
                    "SELECT notebook_id FROM memos WHERE id = 'orphan-memo'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
            "nb_inbox"
        );

        apply_sync_changes(
            &database,
            &json!({ "changes": [
                {
                    "entityType": "memo",
                    "operation": "upsert",
                    "entityId": "page-memo",
                    "memo": memo("page-memo", "still-missing")
                },
                {
                    "entityType": "notebook",
                    "operation": "upsert",
                    "entityId": "child",
                    "notebook": {
                        "name": "Child",
                        "slug": "child",
                        "parentId": "parent",
                        "createdAt": "2026-09-10T00:00:00.000Z",
                        "updatedAt": "2026-09-10T00:00:00.000Z"
                    }
                },
                {
                    "entityType": "notebook",
                    "operation": "upsert",
                    "entityId": "ws_1_inbox",
                    "notebook": {
                        "name": "Collection box",
                        "slug": "collection-box",
                        "parentId": null,
                        "createdAt": "2026-09-10T00:00:00.000Z",
                        "updatedAt": "2026-09-10T00:00:00.000Z"
                    }
                },
                {
                    "entityType": "notebook",
                    "operation": "upsert",
                    "entityId": "parent",
                    "notebook": {
                        "name": "Parent",
                        "slug": "parent",
                        "parentId": null,
                        "createdAt": "2026-09-10T00:00:00.000Z",
                        "updatedAt": "2026-09-10T00:00:00.000Z"
                    }
                }
            ] }),
        )
        .unwrap();

        assert_eq!(
            database
                .query_row(
                    "SELECT slug FROM notebooks WHERE id = 'ws_1_inbox'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
            "inbox"
        );
        assert_eq!(
            database
                .query_row(
                    "SELECT parent_id FROM notebooks WHERE id = 'child'",
                    [],
                    |row| row.get::<_, Option<String>>(0),
                )
                .unwrap()
                .as_deref(),
            Some("parent")
        );
        assert_eq!(
            database
                .query_row(
                    "SELECT notebook_id FROM memos WHERE id = 'page-memo'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
            "nb_inbox"
        );
    }

    #[test]
    fn sync_apply_falls_back_to_renamed_workspace_inbox() {
        let database = Connection::open_in_memory().unwrap();
        database
            .execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE notebooks (
                   id TEXT PRIMARY KEY,
                   parent_id TEXT REFERENCES notebooks(id),
                   name TEXT NOT NULL,
                   slug TEXT,
                   icon TEXT,
                   color TEXT,
                   color_target TEXT NOT NULL DEFAULT 'icon', is_bold INTEGER NOT NULL DEFAULT 0, icon_inverted INTEGER NOT NULL DEFAULT 0, row_inverted INTEGER NOT NULL DEFAULT 0, text_color TEXT,
                   sort_order INTEGER NOT NULL DEFAULT 0,
                   is_deleted INTEGER NOT NULL DEFAULT 0,
                   created_at TEXT NOT NULL DEFAULT 'now',
                   updated_at TEXT NOT NULL DEFAULT 'now',
                   deleted_at TEXT
                 );
                 CREATE TABLE memos (
                   id TEXT PRIMARY KEY,
                   notebook_id TEXT NOT NULL REFERENCES notebooks(id),
                   title TEXT,
                   excerpt TEXT NOT NULL,
                   tags_json TEXT NOT NULL,
                   is_pinned INTEGER NOT NULL,
                   is_archived INTEGER NOT NULL,
                   is_deleted INTEGER NOT NULL,
                   source_memo_ids TEXT NOT NULL,
                   merge_source_count INTEGER NOT NULL,
                   merged_into_memo_id TEXT REFERENCES memos(id),
                   created_at TEXT NOT NULL,
                   updated_at TEXT NOT NULL,
                   deleted_at TEXT
                 );
                 CREATE TABLE memo_contents (
                   memo_id TEXT PRIMARY KEY REFERENCES memos(id) ON DELETE CASCADE,
                   content_json TEXT NOT NULL,
                   content_markdown TEXT NOT NULL,
                   content_text TEXT NOT NULL,
                   content_hash TEXT NOT NULL,
                   revision INTEGER NOT NULL,
                   updated_at TEXT NOT NULL DEFAULT 'now'
                 );",
            )
            .unwrap();

        apply_sync_changes(
            &database,
            &json!({ "changes": [
                {
                    "entityType": "memo",
                    "operation": "upsert",
                    "entityId": "trashed",
                    "memo": {
                        "id": "trashed",
                        "notebookId": "deleted-notebook",
                        "title": "trashed",
                        "excerpt": "",
                        "tags": [],
                        "isPinned": false,
                        "isArchived": false,
                        "isDeleted": true,
                        "sourceMemoIds": [],
                        "mergeSourceCount": 0,
                        "mergedIntoMemoId": null,
                        "createdAt": "2026-09-10T00:00:00.000Z",
                        "updatedAt": "2026-09-10T00:00:00.000Z",
                        "deletedAt": "2026-09-10T00:00:00.000Z",
                        "contentJson": { "type": "doc", "content": [] },
                        "contentMarkdown": "",
                        "contentText": "",
                        "contentHash": "trashed",
                        "revision": 0
                    }
                },
                {
                    "entityType": "notebook",
                    "operation": "upsert",
                    "entityId": "ws_1_inbox",
                    "notebook": {
                        "name": "Collection box",
                        "slug": "collection-box",
                        "parentId": null,
                        "createdAt": "2026-09-10T00:00:00.000Z",
                        "updatedAt": "2026-09-10T00:00:00.000Z"
                    }
                }
            ] }),
        )
        .unwrap();

        assert_eq!(
            database
                .query_row(
                    "SELECT id, slug FROM notebooks WHERE id = 'ws_1_inbox'",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )
                .unwrap(),
            ("ws_1_inbox".to_owned(), "inbox".to_owned())
        );
        assert_eq!(
            database
                .query_row(
                    "SELECT notebook_id FROM memos WHERE id = 'trashed'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
            "ws_1_inbox"
        );
        assert_eq!(
            database
                .query_row("SELECT COUNT(*) FROM notebooks", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn sync_apply_does_not_revive_a_second_inbox() {
        let database = Connection::open_in_memory().unwrap();
        database
            .execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE notebooks (
                   id TEXT PRIMARY KEY,
                   parent_id TEXT REFERENCES notebooks(id),
                   name TEXT NOT NULL,
                   slug TEXT,
                   icon TEXT,
                   color TEXT,
                   color_target TEXT NOT NULL DEFAULT 'icon', is_bold INTEGER NOT NULL DEFAULT 0, icon_inverted INTEGER NOT NULL DEFAULT 0, row_inverted INTEGER NOT NULL DEFAULT 0, text_color TEXT,
                   sort_order INTEGER NOT NULL DEFAULT 0,
                   is_deleted INTEGER NOT NULL DEFAULT 0,
                   created_at TEXT NOT NULL DEFAULT 'now',
                   updated_at TEXT NOT NULL DEFAULT 'now',
                   deleted_at TEXT
                 );
                 CREATE UNIQUE INDEX idx_notebooks_one_active_inbox
                   ON notebooks(slug)
                   WHERE is_deleted = 0 AND slug = 'inbox';
                 CREATE TABLE memos (
                   id TEXT PRIMARY KEY,
                   notebook_id TEXT NOT NULL REFERENCES notebooks(id),
                   title TEXT,
                   excerpt TEXT NOT NULL,
                   tags_json TEXT NOT NULL,
                   is_pinned INTEGER NOT NULL,
                   is_archived INTEGER NOT NULL,
                   is_deleted INTEGER NOT NULL,
                   source_memo_ids TEXT NOT NULL,
                   merge_source_count INTEGER NOT NULL,
                   merged_into_memo_id TEXT REFERENCES memos(id),
                   created_at TEXT NOT NULL,
                   updated_at TEXT NOT NULL,
                   deleted_at TEXT
                 );
                 CREATE TABLE memo_contents (
                   memo_id TEXT PRIMARY KEY REFERENCES memos(id) ON DELETE CASCADE,
                   content_json TEXT NOT NULL,
                   content_markdown TEXT NOT NULL,
                   content_text TEXT NOT NULL,
                   content_hash TEXT NOT NULL,
                   revision INTEGER NOT NULL,
                   updated_at TEXT NOT NULL DEFAULT 'now'
                 );
                 INSERT INTO notebooks (id, name, slug, is_deleted)
                 VALUES ('nb_historical_inbox', 'Inbox', 'inbox', 0);
                 INSERT INTO memos (
                   id, notebook_id, title, excerpt, tags_json, is_pinned, is_archived, is_deleted,
                   source_memo_ids, merge_source_count, created_at, updated_at
                 ) VALUES (
                   'kept-memo', 'nb_historical_inbox', 'kept', '', '[]', 0, 0, 0,
                   '[]', 0, '2026-06-30T00:00:00.000Z', '2026-06-30T00:00:00.000Z'
                 );",
            )
            .unwrap();

        apply_sync_changes(
            &database,
            &json!({ "changes": [{
                "entityType": "notebook",
                "operation": "upsert",
                "entityId": "ws_default_inbox",
                "notebook": {
                    "name": "Inbox",
                    "slug": "inbox",
                    "parentId": null,
                    "createdAt": "2026-09-10T00:00:00.000Z",
                    "updatedAt": "2026-09-10T00:00:00.000Z"
                }
            }] }),
        )
        .unwrap();

        assert_eq!(
            database
                .query_row(
                    "SELECT is_deleted FROM notebooks WHERE id = 'nb_historical_inbox'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            0
        );
        assert_eq!(
            database
                .query_row(
                    "SELECT is_deleted FROM notebooks WHERE id = 'ws_default_inbox'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            1
        );
        assert_eq!(
            database
                .query_row(
                    "SELECT notebook_id FROM memos WHERE id = 'kept-memo'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
            "nb_historical_inbox"
        );
        assert_eq!(
            database
                .query_row(
                    "SELECT COUNT(*) FROM notebooks WHERE is_deleted = 0 AND slug = 'inbox'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            1
        );

        apply_sync_changes(
            &database,
            &json!({ "changes": [{
                "entityType": "notebook",
                "operation": "delete",
                "entityId": "ws_default_inbox"
            }] }),
        )
        .unwrap();
        assert_eq!(
            database
                .query_row(
                    "SELECT is_deleted FROM notebooks WHERE id = 'ws_default_inbox'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            1
        );
    }

    #[test]
    fn offline_notebook_delete_keeps_notes_and_survives_reopen() {
        let root = std::env::temp_dir().join(format!(
            "rtnote-sidecar-notebook-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let migrations = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let delete =
            |database: &Connection, id: &str| catalog::delete_notebook(database, &json!({ "notebookId": id }));
        let created_id;
        {
            let database = database::open_database(&root, &migrations).unwrap();
            database
                .execute_batch(
                    "INSERT INTO notebooks (id, parent_id, name, sort_order, created_at, updated_at)
                     VALUES
                       ('nb_parent', NULL, 'Parent', 1, '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z'),
                       ('nb_child', 'nb_parent', 'Child', 1, '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z'),
                       ('nb_empty', NULL, 'Empty', 2, '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z'),
                       ('nb_empty_child', 'nb_empty', 'Empty child', 1, '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z');",
                )
                .unwrap();
            let memo = memo::create_memo(
                &database,
                &json!({ "notebookId": "nb_child", "title": "Kept", "contentMarkdown": "body" }),
            )
            .unwrap();
            let count = |sql: &str| -> i64 { database.query_row(sql, [], |row| row.get(0)).unwrap() };

            // The same rule as the server: notes anywhere below refuse the delete.
            assert_eq!(delete(&database, "nb_parent").unwrap_err(), "notebook_not_empty");
            assert_eq!(count("SELECT COUNT(*) FROM memos WHERE is_deleted = 0 AND title = 'Kept'"), 1);
            assert_eq!(count("SELECT COUNT(*) FROM notebooks WHERE is_deleted = 0 AND id IN ('nb_parent', 'nb_child')"), 2);
            assert_eq!(count("SELECT COUNT(*) FROM _rtnote_sidecar_outbox WHERE kind = 'notebook.delete'"), 0);
            assert!(memo.to_string().contains("nb_child"));

            delete(&database, "nb_empty").unwrap();
            let created =
                catalog::create_notebook(&database, &json!({ "name": "Short lived" })).unwrap();
            created_id = created
                .get("notebook")
                .unwrap_or(&created)["id"]
                .as_str()
                .unwrap()
                .to_owned();
            delete(&database, &created_id).unwrap();
        }

        let reopened = database::open_database(&root, &migrations).unwrap();
        let deletes = |database: &Connection| -> Vec<Value> {
            sync::sync_outbox_list(database, &json!({ "limit": 20 })).unwrap()["items"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|item| item["kind"] == "notebook.delete")
                .map(|item| item["payload"]["notebookIds"].clone())
                .collect()
        };
        assert_eq!(
            deletes(&reopened),
            vec![json!(["nb_empty_child", "nb_empty"]), json!([created_id])]
        );

        // A notebook deleted before its create synced is deleted by its cloud id.
        let create_id: i64 = reopened
            .query_row(
                "SELECT id FROM _rtnote_sidecar_outbox WHERE kind = 'notebook.create'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        sync_outbox_ack(
            &reopened,
            &json!({ "id": create_id, "remoteNotebook": { "id": "nb_cloud", "name": "Short lived" } }),
        )
        .unwrap();
        assert_eq!(deletes(&reopened)[1], json!(["nb_cloud"]));

        drop(reopened);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rpc_resolves_remapped_temporary_notebook_and_memo_ids() {
        let unique = format!(
            "rtnote-sidecar-remap-rpc-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(unique);
        let migrations = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("migrations");
        let mut db = database::open_database(&root, &migrations).unwrap();

        let call = |db: &mut Connection, method: &str, params: Value| -> Result<Value, String> {
            let req: rpc::RpcRequest =
                serde_json::from_value(json!({ "id": 1, "method": method, "params": params })).unwrap();
            rpc::handle(req, db, &root, &migrations)
        };

        // 1. Create a local notebook, then sync/ack it to a remote ID.
        let created_nb = call(&mut db, "notebook.create", json!({ "name": "AI Memory" })).unwrap();
        let local_nb_id = created_nb["notebook"]["id"].as_str().unwrap().to_owned();
        assert!(local_nb_id.starts_with("nb_local_"));

        let mut remote_nb = created_nb["notebook"].clone();
        remote_nb["id"] = json!("nb_remote_ai_memory");
        call(
            &mut db,
            "sync.apply",
            json!({
                "changes": [{
                    "entityType": "notebook",
                    "entityId": "nb_remote_ai_memory",
                    "operation": "upsert",
                    "notebook": remote_nb
                }]
            }),
        )
        .unwrap();
        let nb_outbox_id: i64 = db
            .query_row(
                "SELECT id FROM _rtnote_sidecar_outbox WHERE kind = 'notebook.create'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        call(
            &mut db,
            "sync.outbox.ack",
            json!({ "id": nb_outbox_id, "remoteNotebook": remote_nb }),
        )
        .unwrap();

        // 2. Caller still holding the stale nb_local_* ID creates a memo.
        // Previously this failed with SQLite FOREIGN KEY constraint failed.
        let created_memo = call(
            &mut db,
            "memo.create",
            json!({
                "notebookId": local_nb_id,
                "title": "AI User Profile",
                "contentMarkdown": "# Profile",
                "tags": ["ai-memory-user"]
            }),
        )
        .unwrap();
        let local_memo_id = created_memo["memo"]["id"].as_str().unwrap().to_owned();
        assert!(local_memo_id.starts_with("memo_local_"));
        assert_eq!(created_memo["memo"]["notebookId"], "nb_remote_ai_memory");

        let outbox = call(&mut db, "sync.outbox.list", json!({ "limit": 10 })).unwrap();
        let memo_create_item = outbox["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["kind"] == "memo.create")
            .expect("memo.create outbox item should exist");
        assert_eq!(
            memo_create_item["payload"]["notebookId"],
            "nb_remote_ai_memory"
        );

        // Listing the notebook through its old id finds the note too.
        for filter in [json!({ "notebookId": local_nb_id }), json!({ "notebookIds": [local_nb_id] })] {
            let listed = call(&mut db, "memo.list", filter).unwrap();
            assert_eq!(listed["memos"].as_array().unwrap().len(), 1);
        }

        // 3. Sync/ack the created memo to a remote ID, then read & update via stale memo_local_*.
        let mut remote_memo = created_memo["memo"].clone();
        remote_memo["id"] = json!("memo_remote_profile");
        remote_memo["revision"] = json!(1);
        let memo_outbox_id = memo_create_item["id"].as_i64().unwrap();
        call(
            &mut db,
            "sync.outbox.ack",
            json!({ "id": memo_outbox_id, "remoteMemo": remote_memo }),
        )
        .unwrap();

        let fetched = call(&mut db, "memo.get", json!({ "memoId": local_memo_id })).unwrap();
        assert_eq!(fetched["memo"]["id"], "memo_remote_profile");
        assert_eq!(fetched["memo"]["title"], "AI User Profile");

        let updated = call(
            &mut db,
            "memo.update",
            json!({
                "memoId": local_memo_id,
                "expectedRevision": 0,
                "expectedContentHash": created_memo["memo"]["contentHash"],
                "title": "AI User Profile v2",
                "contentMarkdown": "# Profile v2",
                "tags": ["ai-memory-user"]
            }),
        )
        .unwrap();
        assert_eq!(updated["memo"]["id"], "memo_remote_profile");
        assert_eq!(updated["memo"]["title"], "AI User Profile v2");

        // 4. Resetting sync mirror clears remap metadata keys.
        call(&mut db, "sync.bootstrap.prepare", json!({ "reset": true })).unwrap();
        assert_eq!(
            meta_value(&db, &id_remap_key("notebook", &local_nb_id)),
            None
        );
        assert_eq!(meta_value(&db, &id_remap_key("memo", &local_memo_id)), None);

        drop(db);
        let _ = std::fs::remove_dir_all(&root);
    }
}
