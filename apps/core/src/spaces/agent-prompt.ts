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
 * Whose chat Flue copied into the chain directly ahead of a delivery
 * (`useDeliveredChat()`), oldest first: each copy's author, as admission
 * tagged it. A plugin's note is the plugin's words, treated like a tool's
 * output, so it names no one and is left out; a copy with no author tag
 * (admission tags every chat) counts as words no person wrote.
 */
export const chatCopyAuthors = (
  chat: ReadonlyArray<string>,
): ReadonlyArray<UserId | undefined> =>
  chat.flatMap((body) => {
    const tag = parseMessageAuthor(body);
    if (tag.plugin !== undefined) return [];
    return [tag.author?.userId as UserId | undefined];
  });

/**
 * Everyone whose words reach the model with a delivered message: the
 * people whose chat Flue copied ahead of it, oldest first, then its
 * requester (`deliveryRequester`). The copies (`chat`, from
 * `useDeliveredChat()`) are what the model read: Flue copies chat when the
 * input enters the chain, which for a queued or joining message is after
 * admission, so chat sent meanwhile is in them (#3176). Example: Alice's
 * "go ahead" waits behind a running turn, Mallory's chat lands, and the
 * turn that reads "go ahead" read Mallory's chat too: Mallory is among its
 * people. The list admission tagged (`chat_authors`) is added too; it can
 * only name more people, never fewer.
 */
export const deliveryAuthors = (
  delivery: DeliveredMessage | undefined,
  chat: ReadonlyArray<string> = [],
): DeliveredAuthors => {
  const tag =
    delivery?.kind === "user" ? parseMessageAuthor(delivery.body) : undefined;
  const relay =
    delivery?.kind === "user" ? parseRelay(delivery.body) : undefined;
  return {
    people: [
      ...chatCopyAuthors(chat),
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
