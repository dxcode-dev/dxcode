import { parseMessageAuthor, parseRelay } from "@dx/api";
import type { UserId } from "@dx/domain";
import type { DeliveredMessage } from "@flue/runtime";
import { Effect } from "effect";
import { loadAuthenticationRequirements } from "../auth/requirements.js";
import type { Bindings } from "../http/types.js";

/** Where people open this deployment of dx; undefined when unconfigured. */
export const spaceAppOrigin = async (
  bindings: Bindings,
): Promise<string | undefined> => {
  try {
    return new URL(
      (await Effect.runPromise(loadAuthenticationRequirements(bindings)))
        .authUrl,
    ).origin;
  } catch {
    return undefined;
  }
};

/**
 * The Space that started this Thread, for the child's prompt; undefined
 * for a Thread no Space started.
 */
export const readStartingSpace = async (
  db: D1Database,
  threadId: string,
): Promise<{ readonly name: string } | undefined> => {
  const row = await db
    .prepare(
      `SELECT space_thread.title FROM threads AS thread
         JOIN threads AS space_thread
           ON space_thread.id = thread.started_by_thread_id
        WHERE thread.id = ?1 AND space_thread.kind = 'space'`,
    )
    .bind(threadId)
    .first<{ title: string }>();
  return row === null ? undefined : { name: row.title };
};

/**
 * The person whose message a turn answers: the author of a person's own
 * message, or for a schedule or subscription firing the person who set it
 * up (`created_by`, the owner's own included). A message from another
 * Thread's agent, any other automation (an artifact ask, an email, a
 * plugin's webhook), one a plugin's code posted (its tag names the owner,
 * but the text is the plugin's, which can relay anything), a chat message,
 * or a signal names no one.
 */
export const deliveryRequester = (
  delivery: DeliveredMessage | undefined,
): UserId | undefined => {
  if (delivery?.kind !== "user") return undefined;
  const tag = parseMessageAuthor(delivery.body);
  if (tag.author === undefined || tag.plugin !== undefined) return undefined;
  if (tag.automation !== undefined)
    return tag.createdBy === undefined ? undefined : (tag.createdBy as UserId);
  // Another Thread's message acts for whom its response acted for, as Core
  // wrote it (`on_behalf_of`); else for no one.
  if (tag.sourceThreadId !== undefined)
    return parseRelay(delivery.body)?.userId as UserId | undefined;
  if (tag.chat === true) return undefined;
  return tag.author.userId as UserId;
};

/** Whose words reach the model with one delivered message. */
export interface DeliveredAuthors {
  /** Undefined stands for words no person wrote. */
  readonly people: ReadonlyArray<UserId | undefined>;
  /**
   * A schedule or subscription firing delivered it (`created_by`), or
   * another Thread relayed a response such a firing woke
   * (`on_behalf_of` ending in `;automation`): no person asked.
   */
  readonly byAutomation: boolean;
  /**
   * Another Thread relayed it for a person (`on_behalf_of`): it acts for
   * them, never with the owner's own authority.
   */
  readonly relayed: boolean;
}

/**
 * Everyone whose words reach the model with a delivered message: the
 * people whose chat Flue copies ahead of it (`chat_authors`), oldest first,
 * then its requester (`deliveryRequester`). A plugin's note is never among
 * them: it is the plugin's words, treated like a tool's output.
 */
export const deliveryAuthors = (
  delivery: DeliveredMessage | undefined,
): DeliveredAuthors => {
  const tag =
    delivery?.kind === "user" ? parseMessageAuthor(delivery.body) : undefined;
  const relay =
    delivery?.kind === "user" ? parseRelay(delivery.body) : undefined;
  return {
    people: [
      ...(tag?.chatAuthors ?? []).map((id) => id as UserId),
      deliveryRequester(delivery),
    ],
    byAutomation:
      (tag?.automation !== undefined &&
        tag.plugin === undefined &&
        tag.createdBy !== undefined) ||
      (tag?.sourceThreadId !== undefined &&
        tag.plugin === undefined &&
        relay?.automation === true),
    relayed:
      tag?.sourceThreadId !== undefined &&
      tag.plugin === undefined &&
      relay !== undefined,
  };
};
