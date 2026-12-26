import type { createRTNoteClient } from "@rtnote/client";
import { ApiRequestError } from "@rtnote/client";
import { createExcerpt, DEFAULT_MEMO_TITLE, docToText, type MemoDetail, type TiptapDoc } from "@rtnote/shared";
import { hasPersistableMobileNewMemoContent } from "../hooks/mobile-editor-close";
import { createOptimisticMemo, type MobileMemoUpdatePayload } from "../screens/workspace-memo-cache";
import { runLocalMemoCommit, runMemoRequest } from "./mobile-memo-lock";
import {
  getMobileSyncErrorMessage,
  hasMobileMemoUpdateQueueItem,
  isMobileSyncConflictError,
  markMobileMemoUpdateConflict,
  markMobileMemoUpdateError,
  queueMobileMemoCreate,
  queueMobileMemoUpdate,
  settleMobileMemoOnlineSave,
  shouldQueueMobileMemoSaveError,
} from "./sync-queue";

type MobileClient = ReturnType<typeof createRTNoteClient>;

/** The local note store, passed in so saving can be tested without SQLite. */
export type MobileMemoMirror = {
  /** Read a note by id, following a temporary `local:` id to its server note. */
  resolve: (memoId: string) => Promise<MemoDetail | null>;
  upsert: (memo: MemoDetail) => Promise<unknown>;
};

export type MobileNewMemoSnapshot = {
  title: string;
  contentJson: TiptapDoc;
  contentMarkdown: string;
  notebookId: string;
  tags: string[];
};

const isLocalMemoId = (memoId: string) => memoId.startsWith("local:");

let saveSequence = 0;
/** The latest save that wrote each note's queue entry, by queue scope and note id. */
const queuedSaveSequences = new Map<string, number>();

/**
 * Save an edit to an existing note, on the server when it is reachable and in
 * the local note plus sync queue otherwise. With `localOnly` it never waits
 * for the network, so it is safe while the app is going to the background.
 *
 * Saves may overlap. The one started last wins, and an older online save that
 * finishes later only moves the newer queued edit onto the new revision.
 */
export const saveMobileMemo = async ({
  client,
  localOnly = false,
  memo,
  mirror,
  payload,
  syncQueueScope,
}: {
  client: MobileClient | null;
  localOnly?: boolean;
  memo: MemoDetail;
  mirror: MobileMemoMirror;
  payload: MobileMemoUpdatePayload;
  syncQueueScope: string;
}): Promise<MemoDetail> => {
  const sequence = ++saveSequence;
  const sequenceKey = (memoId: string) => `${syncQueueScope}\n${memoId}`;
  const isSuperseded = (memoId: string) => (queuedSaveSequences.get(sequenceKey(memoId)) ?? 0) > sequence;

  const commitLocally = (error?: unknown) => runLocalMemoCommit(async () => {
    const base = await mirror.resolve(memo.id) ?? memo;
    if (isSuperseded(base.id)) {
      return base;
    }
    const optimisticMemo = createOptimisticMemo(base, payload);
    // Queue first: if the app is killed between the two writes, the queued
    // edit still reaches the server and comes back with the next sync.
    await queueMobileMemoUpdate(syncQueueScope, {
      memoId: base.id,
      expectedRevision: base.revision,
      expectedContentHash: base.contentHash,
      title: optimisticMemo.title?.trim() || DEFAULT_MEMO_TITLE,
      contentJson: optimisticMemo.contentJson,
      contentMarkdown: optimisticMemo.contentMarkdown,
      notebookId: optimisticMemo.notebookId,
      tags: optimisticMemo.tags,
    });
    queuedSaveSequences.set(sequenceKey(base.id), sequence);
    if (error !== undefined) {
      const message = getMobileSyncErrorMessage(error);
      if (isMobileSyncConflictError(error)) {
        await markMobileMemoUpdateConflict(syncQueueScope, base.id, message);
      } else if (!shouldQueueMobileMemoSaveError(error)) {
        await markMobileMemoUpdateError(syncQueueScope, base.id, message);
      }
    }
    await mirror.upsert(optimisticMemo);
    return optimisticMemo;
  });

  const target = localOnly || !client ? null : await mirror.resolve(memo.id) ?? memo;
  if (!client || !target || isLocalMemoId(target.id)) {
    return commitLocally();
  }

  // Online first, so common edits never sit in "Pending sync".
  return runMemoRequest(target.id, async () => {
    const base = await mirror.resolve(target.id) ?? target;
    if (isSuperseded(base.id)) {
      return base;
    }

    let sent = payload;
    let saved: MemoDetail;
    try {
      if (payload.contentMarkdown === undefined && await hasMobileMemoUpdateQueueItem(syncQueueScope, base.id)) {
        // A tag or notebook change must not drop content that is still queued.
        sent = {
          title: base.title?.trim() || DEFAULT_MEMO_TITLE,
          contentJson: base.contentJson,
          contentMarkdown: base.contentMarkdown,
          notebookId: base.notebookId,
          tags: base.tags,
          ...payload,
        };
      }
      const editSession = sent.contentMarkdown !== undefined
        ? (await client.createMemoEditSession(base.id)).editSession
        : null;
      if (editSession && (editSession.baseRevision !== base.revision || editSession.baseContentHash !== base.contentHash)) {
        throw new ApiRequestError("Note changed before the offline draft could sync.", 409, "revision_conflict");
      }
      saved = (await client.updateMemo(base.id, {
        expectedRevision: base.revision,
        ...(editSession ? { expectedContentHash: base.contentHash, editSessionId: editSession.id } : {}),
        ...sent,
      })).memo;
    } catch (error) {
      // The edit is kept locally and the queue retries it, so the editor must not fail.
      return commitLocally(error);
    }

    return runLocalMemoCommit(async () => {
      const settled = await settleMobileMemoOnlineSave(syncQueueScope, saved, { keepQueued: isSuperseded(base.id), sent });
      await mirror.upsert(settled);
      return settled;
    });
  });
};

/** Store a new note on the device and queue its creation. */
export const createLocalMobileMemo = ({
  mirror,
  snapshot,
  syncQueueScope,
}: {
  mirror: MobileMemoMirror;
  snapshot: MobileNewMemoSnapshot;
  syncQueueScope: string;
}): Promise<MemoDetail> => runLocalMemoCommit(async () => {
  const now = new Date().toISOString();
  const id = `local:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 10)}`;
  const contentText = docToText(snapshot.contentJson);
  const memo: MemoDetail = {
    id,
    notebookId: snapshot.notebookId,
    title: snapshot.title.trim() || DEFAULT_MEMO_TITLE,
    excerpt: createExcerpt(contentText),
    tags: snapshot.tags,
    isPinned: false,
    isArchived: false,
    isDeleted: false,
    revision: 0,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    contentJson: snapshot.contentJson,
    contentMarkdown: snapshot.contentMarkdown.trim(),
    contentText,
    contentHash: `local:${id}`,
    sourceMemoIds: [],
    mergeSourceCount: 0,
    mergedIntoMemoId: null,
  };
  await queueMobileMemoCreate(syncQueueScope, {
    memoId: id,
    notebookId: memo.notebookId,
    title: memo.title ?? DEFAULT_MEMO_TITLE,
    contentJson: memo.contentJson,
    contentMarkdown: memo.contentMarkdown,
    tags: memo.tags,
    createdAt: now,
  });
  await mirror.upsert(memo);
  return memo;
});

/**
 * The note behind one new-note editor. The first save with content creates it;
 * every later save, from autosave, going to the background, an upload or Done,
 * updates that same note. All creation goes through here, so there is only
 * ever one.
 */
export const createMobileNewMemoSession = ({
  create,
  update,
}: {
  create: (snapshot: MobileNewMemoSnapshot) => Promise<MemoDetail>;
  update: (memo: MemoDetail, snapshot: MobileNewMemoSnapshot) => Promise<MemoDetail>;
}) => {
  let memo: MemoDetail | null = null;
  let creating: Promise<MemoDetail> | null = null;

  return {
    get memo() {
      return memo;
    },
    reset() {
      memo = null;
    },
    /** Returns null when there is nothing worth keeping yet; `force` keeps a blank note too. */
    async save(read: () => MobileNewMemoSnapshot, options: { force?: boolean } = {}): Promise<MemoDetail | null> {
      while (creating) {
        await creating.catch(() => undefined);
      }
      const snapshot = read();
      if (memo) {
        memo = await update(memo, snapshot);
        return memo;
      }
      if (!snapshot.notebookId || (!options.force && !hasPersistableMobileNewMemoContent({
        ...snapshot,
        defaultTitle: DEFAULT_MEMO_TITLE,
      }))) {
        return null;
      }
      creating = create(snapshot)
        .then((created) => {
          memo = created;
          return created;
        })
        .finally(() => {
          creating = null;
        });
      return creating;
    },
  };
};
