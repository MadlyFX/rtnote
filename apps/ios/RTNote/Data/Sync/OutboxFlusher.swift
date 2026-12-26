import Foundation

actor OutboxFlusher {
    private let outbox: SyncOutboxRepository
    private let mirror: LocalMirrorRepository
    private let client: APIClient
    private var lastFlush: Task<SyncRunResult, Error>?

    init(outbox: SyncOutboxRepository, mirror: LocalMirrorRepository, client: APIClient) {
        self.outbox = outbox
        self.mirror = mirror
        self.client = client
    }

    /// Flushes run one after another: two at once could send the same create twice.
    /// Each runs in its own task, so a cancelled autosave cannot abort a create the
    /// server has already received.
    func flush(scope: String, force: Bool = false) async throws -> SyncRunResult {
        let previous = lastFlush
        let task: Task<SyncRunResult, Error> = Task {
            _ = await previous?.result
            return try await performFlush(scope: scope, force: force)
        }
        lastFlush = task
        return try await task.value
    }

    private func performFlush(scope: String, force: Bool) async throws -> SyncRunResult {
        if force {
            try outbox.armImmediateRetry(scope: scope)
        }
        var result = SyncRunResult()
        let items = try outbox.flushableItems(scope: scope)
        for item in items {
            result.attempted += 1
            let marked = try outbox.markSyncing(scope: scope, id: item.id, expectedVersion: item.version)
            guard marked else { continue }

            do {
                let memo = try await syncItem(scope: scope, item: item)
                let stored = try await storeSynced(scope: scope, item: item, memo: memo)
                if !stored {
                    // User cancelled while in flight — soft-delete remote orphan.
                    try? await client.deleteMemo(id: memo.id, permanent: false)
                }
                result.synced += 1
            } catch {
                let apiError = error as? APIError
                let isConflict = apiError?.isRevisionConflict == true
                let status: OutboxStatus = isConflict ? .conflict : .error
                let attempts = item.attemptCount + 1
                try outbox.updateStatus(
                    scope: scope,
                    id: item.id,
                    expectedVersion: item.version,
                    status: status,
                    attemptCount: attempts,
                    lastError: (error as? LocalizedError)?.errorDescription ?? error.localizedDescription,
                    nextAttemptAt: isConflict ? nil : SyncRetry.nextAttemptAt(attemptCount: attempts)
                )
                if isConflict {
                    result.conflicted += 1
                } else {
                    result.failed += 1
                }
            }
        }
        return result
    }

    /// Settle a sent item in the outbox and mirror. Returns false when a create was cancelled.
    /// Runs on the main actor, where the editor saves, so an edit is stored either before
    /// or after the `local:` id becomes a server id, never in between.
    @MainActor
    private func storeSynced(scope: String, item: OutboxItem, memo: MemoDetail) throws -> Bool {
        if try outbox.remove(scope: scope, id: item.id, expectedVersion: item.version) {
            // A `local:` or never-cloud id is remapped onto the new server row.
            if item.memoId != memo.id {
                try mirror.replaceLocalMemoId(scope: scope, temporaryId: item.memoId, memo: memo)
            } else {
                try mirror.upsertMemo(scope: scope, memo: memo)
            }
            return true
        }
        if item.kind == .memoCreate {
            guard let promoted = try outbox.promoteCreateToUpdate(
                scope: scope,
                createId: item.id,
                expectedVersion: item.version,
                memo: memo
            ) else { return false }
            try mirror.replaceLocalMemoId(scope: scope, temporaryId: item.memoId, memo: promoted)
            return true
        }
        let rebased = try outbox.rebaseUpdate(scope: scope, id: item.id, syncedVersion: item.version, memo: memo)
        try mirror.upsertMemo(scope: scope, memo: rebased ?? memo)
        return true
    }

    private func syncItem(scope: String, item: OutboxItem) async throws -> MemoDetail {
        switch item.kind {
        case .memoCreate:
            let payload = try item.createPayload()
            var memo = try await client.createMemo(
                notebookId: payload.notebookId,
                title: payload.title,
                contentMarkdown: payload.contentMarkdown,
                tags: payload.tags,
                createdAt: payload.createdAt,
                updatedAt: item.updatedAt,
                contentJson: Self.createContentJson(payload.contentJson, markdown: payload.contentMarkdown)
            )
            // Older servers build contentJson from Markdown only, losing image
            // widths. Keep the local TipTap JSON on the mirror for display.
            if let local = Self.createContentJson(payload.contentJson, markdown: payload.contentMarkdown) {
                memo.contentJson = local
            }
            return memo
        case .memoUpdate:
            let payload = try item.updatePayload()
            return try await applyMemoUpdate(scope: scope, memoId: item.memoId, payload: payload, allowRebase: true)
        }
    }

    /// Push a memo update.
    ///
    /// Production-safe recovery:
    /// - Stale base → rebase once onto live edit-session tip (local body wins).
    /// - `local:` id → create (never existed on server).
    /// - True memo 404 **only if** the payload is clearly a never-synced local draft
    ///   (`contentHash` still `local:`-shaped, or id is `local:`). Real cloud memos
    ///   that 404 (deleted on formal / other device) are **not** recreated.
    private func applyMemoUpdate(
        scope: String,
        memoId: String,
        payload: MemoUpdatePayload,
        allowRebase: Bool
    ) async throws -> MemoDetail {
        if memoId.hasPrefix("local:") {
            return try await recreateMemoFromUpdate(payload: payload)
        }

        let editSession: MemoEditSession
        do {
            editSession = try await client.createMemoEditSession(memoId: memoId)
        } catch {
            if shouldRecreateMissingMemo(scope: scope, memoId: memoId, payload: payload, error: error) {
                #if DEBUG
                NSLog("OutboxFlusher: local-only memo %@ missing on server — create", memoId)
                #endif
                return try await recreateMemoFromUpdate(payload: payload)
            }
            throw error
        }

        let baseMatches = editSession.baseRevision == payload.expectedRevision
            && editSession.baseContentHash == payload.expectedContentHash

        do {
            if !baseMatches {
                if allowRebase {
                    #if DEBUG
                    NSLog(
                        "OutboxFlusher: rebasing update memo=%@ localRev=%d serverRev=%d",
                        memoId,
                        payload.expectedRevision,
                        editSession.baseRevision
                    )
                    #endif
                    return try await client.updateMemo(
                        id: memoId,
                        expectedRevision: editSession.baseRevision,
                        expectedContentHash: editSession.baseContentHash,
                        editSessionId: editSession.id,
                        notebookId: payload.notebookId,
                        title: payload.title,
                        isPinned: nil,
                        contentMarkdown: payload.contentMarkdown,
                        contentJson: Self.createContentJson(payload.contentJson, markdown: payload.contentMarkdown),
                        tags: payload.tags
                    )
                }
                throw APIError(
                    status: 409,
                    code: "revision_conflict",
                    message: "Note changed before the offline draft could sync."
                )
            }

            return try await client.updateMemo(
                id: memoId,
                expectedRevision: payload.expectedRevision,
                expectedContentHash: payload.expectedContentHash,
                editSessionId: editSession.id,
                notebookId: payload.notebookId,
                title: payload.title,
                isPinned: nil,
                contentMarkdown: payload.contentMarkdown,
                contentJson: Self.createContentJson(payload.contentJson, markdown: payload.contentMarkdown),
                tags: payload.tags
            )
        } catch {
            if shouldRecreateMissingMemo(scope: scope, memoId: memoId, payload: payload, error: error) {
                return try await recreateMemoFromUpdate(payload: payload)
            }
            throw error
        }
    }

    /// Only recover when the queue item is a **never-cloud** local draft.
    /// Do not recreate a real server memo that 404s (deleted on formal / other device).
    private func shouldRecreateMissingMemo(
        scope: String,
        memoId: String,
        payload: MemoUpdatePayload,
        error: Error
    ) -> Bool {
        guard (error as? APIError)?.isMemoNotFound == true else { return false }
        if memoId.hasPrefix("local:") { return true }
        if payload.expectedContentHash.hasPrefix("local:") { return true }
        // Mirror still holds a local: contentHash for this id → never fully synced.
        if let row = try? mirror.resolveMemo(scope: scope, id: memoId),
           row.contentHash.hasPrefix("local:") {
            return true
        }
        // Production-safe default: surface the error; do not mint a duplicate cloud memo.
        return false
    }

    private func recreateMemoFromUpdate(payload: MemoUpdatePayload) async throws -> MemoDetail {
        var memo = try await client.createMemo(
            notebookId: payload.notebookId,
            title: payload.title,
            contentMarkdown: payload.contentMarkdown,
            tags: payload.tags,
            contentJson: Self.createContentJson(payload.contentJson, markdown: payload.contentMarkdown)
        )
        // Older servers build contentJson from Markdown only. Prefer the local
        // TipTap JSON on the mirror so detail/edit keep the user's formatting.
        if let local = Self.createContentJson(payload.contentJson, markdown: payload.contentMarkdown) {
            memo.contentJson = local
        }
        return memo
    }

    /// JSON to send with a create or update, or nil when it is only the empty placeholder
    /// that template and clip seeds carry before the editor emits content.
    static func createContentJson(_ raw: String?, markdown: String?) -> JSONValue? {
        guard let raw else { return nil }
        let compact = raw.filter { !$0.isWhitespace }
        let placeholder = compact == #"{"type":"doc","content":[{"type":"paragraph"}]}"#
            || compact == #"{"type":"doc","content":[]}"#
        let hasMarkdown = !(markdown ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if placeholder && hasMarkdown { return nil }
        return parseContentJson(raw)
    }

    private static func parseContentJson(_ raw: String?) -> JSONValue? {
        guard let raw, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return try? JSONValue.parse(raw)
    }
}
