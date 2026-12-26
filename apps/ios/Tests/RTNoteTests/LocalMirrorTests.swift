import XCTest
@testable import RTNote

final class LocalMirrorTests: XCTestCase {
    func testUpsertListAndSearch() throws {
        let db = try AppDatabase.makeEmpty()
        let mirror = LocalMirrorRepository(dbQueue: db)
        let scope = "https://demo.example|u1"
        let now = RTNoteDate.nowString()
        let notebook = Notebook(
            id: "nb1",
            parentId: nil,
            name: "Inbox",
            slug: nil,
            icon: nil,
            color: nil,
            sortOrder: 0,
            memoCount: 0,
            lastMemoUpdatedAt: nil,
            createdAt: now,
            updatedAt: now
        )
        try mirror.applyBootstrapBatch(scope: scope, notebooks: [notebook], memos: [
            MemoDetail.localPlaceholder(
                id: "m1",
                notebookId: "nb1",
                title: "Hello",
                contentMarkdown: "world content",
                tags: ["a"],
                createdAt: now
            ),
        ])
        try mirror.setCursor(scope: scope, cursor: 1)
        try mirror.setIdentity(scope: scope, identity: "id1")
        XCTAssertTrue(try mirror.isInitialized(scope: scope))

        let notebooks = try mirror.listNotebooks(scope: scope)
        XCTAssertEqual(notebooks.count, 1)
        XCTAssertEqual(notebooks[0].memoCount, 1)

        let listed = try mirror.listMemos(scope: scope, params: .init(q: "world"))
        XCTAssertEqual(listed.totalCount, 1)
        XCTAssertEqual(listed.memos.first?.title, "Hello")

        let tags = try mirror.listTags(scope: scope)
        XCTAssertEqual(tags, [TagSummary(name: "a", memoCount: 1, updatedAt: now)])
    }

    func testListMemosFiltersOneExactTagCaseInsensitively() throws {
        let db = try AppDatabase.makeEmpty()
        let mirror = LocalMirrorRepository(dbQueue: db)
        let scope = "https://demo.example|tag-filter"
        let now = RTNoteDate.nowString()
        let memos = [
            MemoDetail.localPlaceholder(
                id: "exact",
                notebookId: "nb1",
                title: "Exact",
                contentMarkdown: "",
                tags: ["Project Alpha", "Work"],
                createdAt: now
            ),
            MemoDetail.localPlaceholder(
                id: "substring",
                notebookId: "nb1",
                title: "Substring",
                contentMarkdown: "",
                tags: ["Project"],
                createdAt: now
            ),
        ]
        try mirror.applyBootstrapBatch(scope: scope, notebooks: [], memos: memos)

        let result = try mirror.listMemos(
            scope: scope,
            params: LocalMemoListParams(tag: "project alpha")
        )

        XCTAssertEqual(result.memos.map(\.id), ["exact"])
    }

    func testOutboxCreateAbsorbsUpdate() throws {
        let db = try AppDatabase.makeEmpty()
        let outbox = SyncOutboxRepository(dbQueue: db)
        let scope = "s"
        try outbox.enqueueCreate(
            scope: scope,
            payload: MemoCreatePayload(
                memoId: "local:1",
                title: "A",
                contentMarkdown: "one",
                notebookId: "nb",
                tags: [],
                createdAt: RTNoteDate.nowString()
            )
        )
        try outbox.enqueueUpdate(
            scope: scope,
            payload: MemoUpdatePayload(
                memoId: "local:1",
                expectedRevision: 0,
                expectedContentHash: "",
                title: "B",
                contentMarkdown: "two",
                notebookId: "nb",
                tags: ["t"]
            )
        )
        let items = try outbox.listItems(scope: scope)
        XCTAssertEqual(items.count, 1)
        XCTAssertEqual(items[0].kind, .memoCreate)
        let payload = try items[0].createPayload()
        XCTAssertEqual(payload.title, "B")
        XCTAssertEqual(payload.contentMarkdown, "two")
        XCTAssertEqual(payload.tags, ["t"])
    }

    func testPromoteCreateKeepsNewerLocalContentOnTheServerId() throws {
        let outbox = SyncOutboxRepository(dbQueue: try AppDatabase.makeEmpty())
        let scope = "s"
        try outbox.enqueueCreate(
            scope: scope,
            payload: MemoCreatePayload(
                memoId: "local:1",
                title: "Initial",
                contentMarkdown: "first",
                notebookId: "nb",
                tags: ["a"],
                createdAt: RTNoteDate.nowString()
            )
        )
        // The user keeps typing while the create is on its way.
        let json = #"{"type":"doc","content":[{"type":"paragraph","attrs":{"textAlign":"center"},"content":[{"type":"text","text":"newer"}]}]}"#
        try outbox.enqueueUpdate(scope: scope, payload: updatePayload(memoId: "local:1", title: "Updated", json: json))

        let promoted = try outbox.promoteCreateToUpdate(
            scope: scope,
            createId: SyncOutboxRepository.createQueueId(memoId: "local:1"),
            expectedVersion: 1,
            memo: serverMemo(revision: 1)
        )
        XCTAssertEqual(promoted?.id, "srv-1")
        XCTAssertEqual(promoted?.revision, 1)
        XCTAssertEqual(promoted?.contentHash, "hash-1")
        XCTAssertEqual(promoted?.title, "Updated")
        XCTAssertEqual(promoted?.contentJson, try JSONValue.parse(json))

        let items = try outbox.listItems(scope: scope)
        XCTAssertEqual(items.map(\.kind), [.memoUpdate])
        XCTAssertEqual(items.first?.memoId, "srv-1")
        XCTAssertEqual(try items.first?.updatePayload().contentJson, json)
        XCTAssertEqual(try items.first?.updatePayload().expectedRevision, 1)
    }

    func testPromoteCancelledCreateReturnsNil() throws {
        let outbox = SyncOutboxRepository(dbQueue: try AppDatabase.makeEmpty())
        XCTAssertNil(
            try outbox.promoteCreateToUpdate(
                scope: "s",
                createId: SyncOutboxRepository.createQueueId(memoId: "local:gone"),
                expectedVersion: 1,
                memo: serverMemo(revision: 1)
            )
        )
    }

    func testRebaseUpdateKeepsNewerLocalContentOnTheNewRevision() throws {
        let outbox = SyncOutboxRepository(dbQueue: try AppDatabase.makeEmpty())
        let scope = "s"
        let json = #"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"newer"}]}]}"#
        try outbox.enqueueUpdate(scope: scope, payload: updatePayload(memoId: "srv-1", title: "Sent", json: nil))
        try outbox.enqueueUpdate(scope: scope, payload: updatePayload(memoId: "srv-1", title: "Typed later", json: json))

        let id = SyncOutboxRepository.updateQueueId(memoId: "srv-1")
        let rebased = try outbox.rebaseUpdate(scope: scope, id: id, syncedVersion: 1, memo: serverMemo(revision: 2))
        XCTAssertEqual(rebased?.revision, 2)
        XCTAssertEqual(rebased?.title, "Typed later")
        XCTAssertEqual(rebased?.contentJson, try JSONValue.parse(json))
        XCTAssertEqual(try outbox.listItems(scope: scope).first?.updatePayload().expectedRevision, 2)
    }

    private func updatePayload(memoId: String, title: String, json: String?) -> MemoUpdatePayload {
        MemoUpdatePayload(
            memoId: memoId,
            expectedRevision: 0,
            expectedContentHash: "",
            title: title,
            contentMarkdown: "newer",
            contentJson: json,
            notebookId: "nb",
            tags: ["a"]
        )
    }

    private func serverMemo(revision: Int) -> MemoDetail {
        var memo = MemoDetail.localPlaceholder(
            id: "srv-1",
            notebookId: "nb",
            title: "Initial",
            contentMarkdown: "first",
            tags: ["a"],
            createdAt: RTNoteDate.nowString()
        )
        memo.revision = revision
        memo.contentHash = "hash-\(revision)"
        return memo
    }
}
