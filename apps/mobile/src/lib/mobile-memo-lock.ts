/**
 * Ordering for note saves on Android.
 *
 * A save can run online, wait in the sync queue, or be checkpointed while the
 * app goes to the background, and these overlap. Two rules keep them from
 * undoing each other:
 *
 * - Requests that write the same note run one at a time (`runMemoRequest`).
 * - The queue entry and the local note change together (`runLocalMemoCommit`),
 *   so nobody reads a new revision with an old queue entry or the reverse.
 */
const memoRequests = new Map<string, Promise<unknown>>();
let localCommits: Promise<unknown> = Promise.resolve();

/** Run a server write for one note after any earlier one for the same note. */
export const runMemoRequest = <T>(memoId: string, task: () => Promise<T>): Promise<T> => {
  const previous = memoRequests.get(memoId) ?? Promise.resolve();
  const result = previous.then(task, task);
  const tail = result.then(() => undefined, () => undefined);
  memoRequests.set(memoId, tail);
  void tail.then(() => {
    if (memoRequests.get(memoId) === tail) memoRequests.delete(memoId);
  });
  return result;
};

/** Run a short local read-and-write step. Never await the network or nest this. */
export const runLocalMemoCommit = <T>(task: () => Promise<T>): Promise<T> => {
  const result = localCommits.then(task, task);
  localCommits = result.then(() => undefined, () => undefined);
  return result;
};
