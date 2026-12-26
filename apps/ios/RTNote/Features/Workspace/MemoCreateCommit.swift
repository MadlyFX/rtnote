import Foundation

/// Local save path for `MemoEditView`: autosave, going to the background and Done / Back.
///
/// The first save of a new note creates it and sets `memoId`. Every later save must
/// **update** that memo — never mint a second `local:` + create.
enum MemoCreateCommit {
    enum Outcome: Equatable, Sendable {
        case createdLocal(memoId: String)
        case updatedMaterialized(memoId: String)
    }

    /// Server id from materialize (not offline `local:` placeholder).
    static func isMaterializedServerId(_ memoId: String?) -> Bool {
        guard let memoId else { return false }
        let trimmed = memoId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return !trimmed.hasPrefix("local:")
    }

    /// Store editor content on the device.
    /// - If `memoId` is a server id, or a `local:` id that has since synced → optimistic mirror update + outbox update.
    /// - If `memoId` is a `local:` id still waiting to sync → update that note and fold into its queued create.
    /// - Else → offline-first `local:` create + outbox create (Android temporaryId path).
    @discardableResult
    static func commit(
        scope: String,
        memoId: String?,
        expectedRevision: Int?,
        expectedContentHash: String?,
        notebookId: String,
        title: String,
        untitledTitle: String = MemoTitle.defaultTitle,
        contentMarkdown: String,
        contentJSON: String?,
        tags: [String],
        mirror: LocalMirrorRepository,
        outbox: SyncOutboxRepository,
        drafts: DraftRepository,
        now: String = RTNoteDate.nowString()
    ) throws -> Outcome {
        guard !notebookId.isEmpty else {
            throw APIError(status: 400, code: nil, message: AppUILocale.text("Choose a notebook", zh: "请选择笔记本", pl: "Wybierz notatnik"))
        }
        let displayTitle = title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? untitledTitle : title
        let existing = try memoId.flatMap { try mirror.resolveMemo(scope: scope, id: $0) }
        let targetId = existing?.id ?? memoId

        if isMaterializedServerId(targetId), let serverId = targetId {
            guard var memo = existing else {
                // Mirror miss: still queue update against known server id (Android upserts optimistic).
                var placeholder = MemoDetail.localPlaceholder(
                    id: serverId,
                    notebookId: notebookId,
                    title: displayTitle,
                    contentMarkdown: contentMarkdown,
                    tags: tags,
                    createdAt: now
                )
                placeholder.revision = expectedRevision ?? 0
                placeholder.contentHash = expectedContentHash ?? "local:\(serverId)"
                if let contentJSON, let json = try? JSONValue.parse(contentJSON) {
                    placeholder.contentJson = json
                }
                try mirror.upsertMemo(scope: scope, memo: placeholder)
                try outbox.enqueueUpdate(
                    scope: scope,
                    payload: MemoUpdatePayload(
                        memoId: serverId,
                        expectedRevision: expectedRevision ?? 0,
                        expectedContentHash: expectedContentHash ?? placeholder.contentHash,
                        title: displayTitle,
                        contentMarkdown: contentMarkdown,
                        contentJson: contentJSON,
                        notebookId: notebookId,
                        tags: tags
                    )
                )
                try drafts.clear(scope: scope, key: DraftRepository.newKey)
                try? drafts.clear(scope: scope, key: DraftRepository.memoKey(serverId))
                return .updatedMaterialized(memoId: serverId)
            }

            // Use mirror base (server tip). Stale caller expectedRevision causes 409 conflicts.
            let rev = memo.revision
            let hash = memo.contentHash
            memo.title = displayTitle
            memo.contentMarkdown = contentMarkdown
            memo.contentText = contentMarkdown
            memo.tags = tags
            memo.notebookId = notebookId
            memo.updatedAt = now
            memo.excerpt = String(contentMarkdown.prefix(160))
            if let json = OutboxFlusher.createContentJson(contentJSON, markdown: contentMarkdown) {
                memo.contentJson = json
            } else if contentJSON != nil {
                // Template text the editor has not reported yet: open it from Markdown.
                memo.contentJson = .emptyDoc
                memo.schemaVersion = nil
            }
            try mirror.upsertMemo(scope: scope, memo: memo)

            try outbox.enqueueUpdate(
                scope: scope,
                payload: MemoUpdatePayload(
                    memoId: memo.id,
                    expectedRevision: rev,
                    expectedContentHash: hash,
                    title: displayTitle,
                    contentMarkdown: contentMarkdown,
                    contentJson: contentJSON,
                    notebookId: notebookId,
                    tags: tags
                )
            )
            try drafts.clear(scope: scope, key: DraftRepository.newKey)
            try? drafts.clear(scope: scope, key: DraftRepository.memoKey(serverId))
            if let memoId, memoId != serverId {
                try? drafts.clear(scope: scope, key: DraftRepository.memoKey(memoId))
            }
            return .updatedMaterialized(memoId: serverId)
        }

        if let localId = targetId, localId.hasPrefix("local:") {
            var memo = existing ?? MemoDetail.localPlaceholder(
                id: localId,
                notebookId: notebookId,
                title: displayTitle,
                contentMarkdown: contentMarkdown,
                tags: tags,
                createdAt: now
            )
            memo.title = displayTitle
            memo.contentMarkdown = contentMarkdown
            memo.contentText = contentMarkdown
            memo.tags = tags
            memo.notebookId = notebookId
            memo.updatedAt = now
            memo.excerpt = String(contentMarkdown.prefix(160))
            if let contentJSON, let json = try? JSONValue.parse(contentJSON) {
                memo.contentJson = json
            }
            try mirror.upsertMemo(scope: scope, memo: memo)
            // The outbox folds this into the queued create, or queues one if it is gone.
            try outbox.enqueueUpdate(
                scope: scope,
                payload: MemoUpdatePayload(
                    memoId: localId,
                    expectedRevision: memo.revision,
                    expectedContentHash: memo.contentHash,
                    title: displayTitle,
                    contentMarkdown: contentMarkdown,
                    contentJson: contentJSON,
                    notebookId: notebookId,
                    tags: tags
                )
            )
            try drafts.clear(scope: scope, key: DraftRepository.newKey)
            try? drafts.clear(scope: scope, key: DraftRepository.memoKey(localId))
            return .createdLocal(memoId: localId)
        }

        let localId = "local:\(UUID().uuidString.lowercased())"
        var placeholder = MemoDetail.localPlaceholder(
            id: localId,
            notebookId: notebookId,
            title: displayTitle,
            contentMarkdown: contentMarkdown,
            tags: tags,
            createdAt: now
        )
        // Persist TipTap JSON so image width attrs survive into detail/viewer.
        if let contentJSON, let json = try? JSONValue.parse(contentJSON) {
            placeholder.contentJson = json
        }
        try mirror.upsertMemo(scope: scope, memo: placeholder)
        try outbox.enqueueCreate(
            scope: scope,
            payload: MemoCreatePayload(
                memoId: localId,
                title: displayTitle,
                contentMarkdown: contentMarkdown,
                contentJson: contentJSON,
                notebookId: notebookId,
                tags: tags,
                createdAt: now
            )
        )
        try drafts.clear(scope: scope, key: DraftRepository.newKey)
        return .createdLocal(memoId: localId)
    }
}
