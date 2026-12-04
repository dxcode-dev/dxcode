import type {
  GitCredential,
  SourceControlShape,
  SourceThread,
  SourceThreadRead,
} from "../source-control/source-control.js";

/**
 * A Thread as source control is handed it (`SourceThread`), by the module
 * that owns `threads`. Source control reads no `threads` row: the caller that
 * holds the Thread passes its owner and Project as values, and checks on
 * every credential-bearing call that the Thread is active.
 *
 * Owner and Project are kept in this isolate once read: no UPDATE changes
 * either. Whether the Thread is active is never kept.
 * Example: `sourceThreadOf(db, "thr_…")` →
 * `{ threadId: "thr_…", ownerUserId: "usr_…", projectId: "prj_…" }`.
 */
const MAX_KEPT = 1_000;
const kept = new Map<string, SourceThread>();

/** The Thread's owner and Project; undefined for a Thread D1 does not have. */
export const sourceThreadOf = async (
  db: D1Database,
  threadId: string,
): Promise<SourceThread | undefined> => {
  const known = kept.get(threadId);
  if (known !== undefined) return known;
  const row = await db
    .prepare("SELECT owner_user_id, project_id FROM threads WHERE id = ?")
    .bind(threadId)
    .first<{ owner_user_id: string; project_id: string }>();
  if (row === null) return undefined;
  const thread = {
    threadId,
    ownerUserId: row.owner_user_id,
    projectId: row.project_id,
  };
  if (kept.size >= MAX_KEPT) {
    const oldest = kept.keys().next().value;
    if (oldest !== undefined) kept.delete(oldest);
  }
  kept.set(threadId, thread);
  return thread;
};

/**
 * The only constructor of a `SourceThreadRead`: a Thread as a `threads` row
 * read it in this request. Its callers are the modules that read that row
 * (the agent command's preflight, activation's target and Orb-start reads,
 * and the reads below); source control never builds one.
 */
export const sourceThreadRead = (
  thread: SourceThread,
  active: boolean,
): SourceThreadRead => ({ thread, active }) as SourceThreadRead;

/**
 * The Thread read now, in one statement: owner, Project, and whether it is
 * active. Undefined for a Thread D1 does not have. Example: activation
 * re-reads it right before it hands out a clone credential.
 */
export const readSourceThread = async (
  db: D1Database,
  threadId: string,
): Promise<SourceThreadRead | undefined> => {
  const row = await db
    .prepare(
      "SELECT owner_user_id, project_id, lifecycle_state FROM threads WHERE id = ?",
    )
    .bind(threadId)
    .first<{
      owner_user_id: string;
      project_id: string;
      lifecycle_state: string;
    }>();
  return row === null
    ? undefined
    : sourceThreadRead(
        {
          threadId,
          ownerUserId: row.owner_user_id,
          projectId: row.project_id,
        },
        row.lifecycle_state === "active",
      );
};

/** Whether the Thread is active now: read on every call, never kept. */
export const threadActive = async (db: D1Database, threadId: string) =>
  (await db
    .prepare(
      "SELECT 1 AS active FROM threads WHERE id = ? AND lifecycle_state = 'active'",
    )
    .bind(threadId)
    .first()) !== null;

/**
 * A native Git credential for the Thread owner's own connection to `host`,
 * as the terminal object issues it. Whether the Thread is active is read
 * first, on every call: an archived or deleted Thread gets none, even with
 * its owner and Project kept, and asks its provider for nothing (no lease is
 * minted, no token refreshed).
 */
export const nativeGitCredentialFor = async (
  db: D1Database,
  sourceControl: Pick<SourceControlShape, "nativeGitCredential">,
  thread: SourceThread,
  request: { readonly host: string; readonly path?: string },
): Promise<GitCredential | undefined> =>
  (await threadActive(db, thread.threadId))
    ? sourceControl.nativeGitCredential({
        read: sourceThreadRead(thread, true),
        host: request.host,
        ...(request.path === undefined ? {} : { path: request.path }),
      })
    : undefined;

/**
 * Runs `read` with the Thread's kept values while whether it is active is
 * read beside it, and answers what `read` answered only for an active
 * Thread: an archived or deleted Thread's caller gets nothing, even with its
 * owner and Project kept. Example: view_media's GitHub token,
 * `forActiveThread(db, threadId, (thread) => githubToken(env, db, thread))`.
 */
export const forActiveThread = async <A>(
  db: D1Database,
  threadId: string,
  read: (thread: SourceThread) => Promise<A | undefined>,
): Promise<A | undefined> => {
  const thread = await sourceThreadOf(db, threadId);
  if (thread === undefined) return undefined;
  const [active, value] = await Promise.all([
    threadActive(db, threadId),
    read(thread),
  ]);
  return active ? value : undefined;
};
