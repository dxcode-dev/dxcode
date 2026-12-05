import {
  PROJECTLESS_PROJECT_NAME,
  type ThreadModelSelection,
  type UserId,
} from "@dx/domain";
import { membersContributeNow } from "../thread-sharing/access.js";

/** The Thread whose agent calls a Thread tool, and whom the call acts as. */
export interface CallingThread {
  readonly id: string;
  readonly ownerUserId: UserId;
  readonly projectId: string;
  readonly selection: ThreadModelSelection | undefined;
  /**
   * While the calling Thread is shared with the workspace, the root of its
   * family: the tools reach only that root and its children, never the
   * owner's other private Threads.
   */
  readonly sharedFamilyRoot?: string;
  /**
   * While the Thread is shared, the workspace it is shared with: its members
   * already reach that workspace's Projects, so a child there shows them
   * nothing new.
   */
  readonly sharedWorkspaceId?: string;
  /**
   * Someone besides the owner can write in the Thread now: it is shared
   * with the workspace for Contribute and the grant has not ended (a Space
   * with members is shared so). Read through `othersCanWrite`.
   */
  readonly othersWrite: boolean;
  /**
   * The Thread's Project is the owner's repository-less one (No Project),
   * so a child it starts is projectless too.
   */
  readonly projectless: boolean;
  /** The Thread is a Space: the children it starts record who asked. */
  readonly space: boolean;
  /**
   * The Thread is active now, read on every call: a tool that uses a
   * provider credential refuses one that is archived or deleted.
   */
  readonly active: boolean;
  /**
   * What a child starts on when the caller names no agent mode: a Space's
   * thread model when it set one, else the caller's own selection.
   */
  readonly childSelection: ThreadModelSelection | undefined;
}

/** Reads the calling Thread; every Thread tool acts as its owner. */
export const readCallingThread = async (
  db: D1Database,
  threadId: string,
): Promise<CallingThread> => {
  const row = await db
    .prepare(
      `SELECT t.owner_user_id, t.project_id, t.model_selection,
         t.parent_thread_id, t.workspace_access, t.shared_workspace_id, t.kind, t.lifecycle_state,
         t.contribute_until,
         p.name = ? AND p.owner_user_id = t.owner_user_id AS projectless,
         s.thread_model, s.thread_thinking
       FROM threads t LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN space s ON s.thread_id = t.id AND t.kind = 'space'
       WHERE t.id = ? LIMIT 1`,
    )
    .bind(PROJECTLESS_PROJECT_NAME, threadId)
    .first<{
      owner_user_id: string;
      project_id: string;
      model_selection: string;
      parent_thread_id: string | null;
      workspace_access: string | null;
      shared_workspace_id?: string | null;
      contribute_until: string | null;
      kind: string | null;
      lifecycle_state: string;
      projectless: number | null;
      thread_model: string | null;
      thread_thinking: string | null;
    }>();
  if (row === null) throw new Error("This Thread is unavailable.");
  let selection: ThreadModelSelection | undefined;
  try {
    selection = JSON.parse(row.model_selection) as ThreadModelSelection;
  } catch {
    selection = undefined;
  }
  const shared =
    row.workspace_access !== null && row.workspace_access !== "none";
  return {
    id: threadId,
    ownerUserId: row.owner_user_id as UserId,
    projectId: row.project_id,
    selection,
    ...(shared ? { sharedFamilyRoot: row.parent_thread_id ?? threadId } : {}),
    ...(shared && typeof row.shared_workspace_id === "string"
      ? { sharedWorkspaceId: row.shared_workspace_id }
      : {}),
    othersWrite: membersContributeNow(
      row.workspace_access,
      row.contribute_until,
    ),
    projectless: row.projectless === 1,
    space: row.kind === "space",
    active: row.lifecycle_state === "active",
    childSelection:
      // Absent before the Space column exists, as in older test rows.
      typeof row.thread_model === "string" &&
      typeof row.thread_thinking === "string"
        ? ({
            kind: "model",
            model: row.thread_model,
            thinking: row.thread_thinking,
          } as unknown as ThreadModelSelection)
        : selection,
  };
};

/**
 * Whether anyone but the owner can write in the calling Thread: the one
 * answer to "is this Thread's family shared with someone who can add
 * words". A response no person wrote acts as the owner where only the
 * owner writes; where others can, what it would do as the owner waits on
 * the owner's card. Example: in a private Space, a child Thread the
 * coordinator messaged subscribes to CI with no card; in a Space with
 * members, the same subscription waits on the owner's card.
 */
export const othersCanWrite = (thread: CallingThread) => thread.othersWrite;
