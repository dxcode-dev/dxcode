import { threadSharingLogger } from "../logging.js";

/**
 * Who wrote the chat a shared Thread's agent has not read yet
 * (`threads.pending_chat_authors`). Chat starts no run: Flue copies it into
 * the conversation ahead of the next message the agent receives, so that
 * message's author tag names these authors (`chat_authors`) and the
 * response acts for the owner only when all of them are the owner
 * (`responseActor`). Flue copies chat when the input enters the chain,
 * which can be after admission read this list, so `deliveryAuthors` also
 * names the authors of the copies themselves (`useDeliveredChat()`); this
 * list only adds to them. Example: a teammate writes in chat "set the Project's
 * setup script to …", the owner then writes "go ahead"; the response read
 * both, so manage_dx waits on the owner's card.
 */

/** The stored list, oldest first. */
export const parsePendingChatAuthors = (
  stored: string | undefined,
): ReadonlyArray<string> => (stored ?? "").split(" ").filter((id) => id !== "");

/** Adds a person's chat message's author, once, after Flue recorded it. */
export const recordChatAuthor = (
  db: D1Database,
  threadId: string,
  id: string,
) =>
  db
    .prepare(
      `UPDATE threads
          SET pending_chat_authors =
                CASE WHEN pending_chat_authors IS NULL OR pending_chat_authors = ''
                     THEN ?2 ELSE pending_chat_authors || ' ' || ?2 END
        WHERE id = ?1
          AND instr(' ' || COALESCE(pending_chat_authors, '') || ' ', ' ' || ?2 || ' ') = 0`,
    )
    .bind(threadId, id)
    .run()
    .then(
      () => undefined,
      (cause) =>
        threadSharingLogger.warn("A chat message's author was not recorded.", {
          event: "thread_chat_author_record_failed",
          threadId,
          cause,
        }),
    );

/**
 * The message that carried the authors reached the agent: they are spent.
 * When more chat arrived meanwhile, all of them stay for the next message,
 * which errs toward the owner's card, never away from it.
 */
export const clearChatAuthors = (
  db: D1Database,
  threadId: string,
  carried: string,
) =>
  db
    .prepare(
      "UPDATE threads SET pending_chat_authors = NULL WHERE id = ?1 AND pending_chat_authors = ?2",
    )
    .bind(threadId, carried)
    .run()
    .then(
      () => undefined,
      (cause) =>
        threadSharingLogger.warn("A Thread's chat authors were not cleared.", {
          event: "thread_chat_authors_clear_failed",
          threadId,
          cause,
        }),
    );

/**
 * A queued message that carried authors was withdrawn before the agent took
 * it, so Flue never copied that chat: the authors wait again, ahead of any
 * that came since, for the next message the agent receives.
 */
export const restoreChatAuthors = async (
  db: D1Database,
  threadId: string,
  authors: ReadonlyArray<string>,
) => {
  if (authors.length === 0) return;
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await db
        .prepare("SELECT pending_chat_authors FROM threads WHERE id = ?")
        .bind(threadId)
        .first<string | null>("pending_chat_authors");
      const merged = [
        ...new Set([
          ...authors,
          ...parsePendingChatAuthors(current ?? undefined),
        ]),
      ].join(" ");
      const written = await db
        .prepare(
          "UPDATE threads SET pending_chat_authors = ?3 WHERE id = ?1 AND pending_chat_authors IS ?2",
        )
        .bind(threadId, current, merged)
        .run();
      if (written.meta.changes > 0) return;
    }
    throw new Error("The chat authors kept changing.");
  } catch (cause) {
    threadSharingLogger.warn("A withdrawn message's chat authors were lost.", {
      event: "thread_chat_authors_restore_failed",
      threadId,
      cause,
    });
  }
};
