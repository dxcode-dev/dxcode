import {
  type CommentedMessage,
  commentLinkId,
  plainCommentText,
} from "@dx/api";
import type { Principal, ThreadId, UserId } from "@dx/domain";
import type { Bindings } from "../../http/types.js";
import { spaceLogger } from "../../logging.js";
import { publishNotification } from "../../notifications/notifications.js";
import { threadReaders } from "../../thread-artifacts/ask-effects.js";
import { sha256Hex } from "../../threads/agent-tools.js";
import { type ThreadsLayer, withThreads } from "../../threads/threads.js";
import { listMessageComments } from "./store.js";

/**
 * What happens after a person comments on a Space's message, besides the
 * comment itself:
 * - people it mentions (`@[Name](user:ID)`, or everyone with `@[here](here)`)
 *   are notified, if they can open the Space, as artifact comments notify;
 * - a comment that mentions dx (`@[dx](agent)`) is sent to the Space's agent
 *   in the main chat, as a message from the commenter through the same
 *   admission every message takes (`Threads.post`), so its author tag
 *   names them and their access decides. Its tag carries `comment_on`, and
 *   the message quotes what it comments on.
 * A comment without the mention never reaches the agent. Each part is best
 * effort and logged; neither can undo the comment.
 */

const PERSON_MENTION = /@\[[^\]\n]+\]\(user:([A-Za-z0-9_-]+)\)/g;
const HERE_MENTION = /@\[[^\]\n]+\]\(here\)/;
const AGENT_MENTION = /@\[[^\]\n]+\]\(agent\)/;
const QUOTE_TAG = /<\/?dx_commented_message\b[^>]*>/gi;

/** How a comment reaches the agent; tests pass their own. */
/** `messageId` for a notification when there is one to open at. */
const linkTo = (messageId: string | undefined) =>
  messageId === undefined ? {} : { messageId };

export type DeliverCommentToAgent = (input: {
  /** The commenter, as authentication saw them. */
  readonly actor: Principal;
  readonly threadId: string;
  readonly messageId: string;
  readonly body: string;
  readonly key: string;
}) => Promise<unknown>;

/**
 * Sends the message with `Threads.post` as the commenter: authorization
 * finds their access to the Space, and the author tag names them.
 */
export const deliverAsCommenter =
  (threads: ThreadsLayer): DeliverCommentToAgent =>
  async (input) => {
    const key = await sha256Hex(input.key);
    await withThreads(threads, (service) =>
      service.post({
        actor: input.actor,
        threadId: input.threadId,
        text: input.body,
        key,
        attribution: { commentOn: input.messageId },
      }),
    );
  };

const attribute = (value: string) => value.replaceAll('"', "'");

/** Tags a comment block's text could close or open early. */
const BLOCK_TAGS =
  /<\/?(?:comments|comment|post|dx_commented_message)\b[^>]*>/gi;

/**
 * The comment as the agent reads it: its text, with people's mentions as
 * their names (the comment already notified them) and dx's as `@dx`, then a
 * `<comments message_thread="…">` block holding the commented post and
 * every comment on it so far, oldest first.
 */
export const commentForAgent = (
  body: string,
  message: CommentedMessage,
  comments: ReadonlyArray<{
    readonly author: string;
    readonly body: string;
  }>,
) => {
  const text = body
    .replace(QUOTE_TAG, "")
    .replace(/@\[[^\]\n]+\]\(agent\)/g, "@dx")
    .replace(/@\[[^\]\n]+\]\(here\)/g, "everyone")
    .replace(/@\[([^\]\n]+)\]\(user:[A-Za-z0-9_-]+\)/g, "$1");
  const id = attribute(message.messageId);
  return [
    text,
    "",
    `<comments message_thread="${id}">`,
    `<post id="${id}" author="${attribute(message.author?.name ?? "dx")}">`,
    message.excerpt.replace(BLOCK_TAGS, ""),
    "</post>",
    ...comments.flatMap((comment) => [
      `<comment author="${attribute(comment.author)}">`,
      plainCommentText(comment.body).replace(BLOCK_TAGS, ""),
      "</comment>",
    ]),
    "</comments>",
  ].join("\n");
};

export interface MessageCommentedEvent {
  readonly threadId: string;
  readonly commentId: string;
  readonly body: string;
  readonly message: CommentedMessage;
  readonly actor: Principal;
}

/** Runs every after-comment effect; never throws. */
export const messageCommented = async (
  bindings: Bindings,
  event: MessageCommentedEvent,
  /**
   * How a comment that asks dx reaches the agent: through the Threads
   * service of the request that made it, or a test's own delivery.
   */
  options:
    | { readonly threads: ThreadsLayer; readonly deliver?: undefined }
    | { readonly deliver: DeliverCommentToAgent; readonly threads?: undefined },
): Promise<{ readonly agentAsked: boolean }> => {
  const db = bindings.DB;
  if (db === undefined) return { agentAsked: false };
  const writerId = event.actor.userId;
  const step = async (name: string, run: () => Promise<unknown>) => {
    try {
      await run();
      return true;
    } catch (cause) {
      spaceLogger.warn("Message comment step failed.", {
        event: "space_message_comment_effect_failed",
        step: name,
        threadId: event.threadId,
        commentId: event.commentId,
        cause,
      });
      return false;
    }
  };
  await step("mention", async () => {
    const { readers } = await threadReaders(db, event.threadId);
    const recipients = [
      ...new Set([
        ...[...event.body.matchAll(PERSON_MENTION)].map(
          (match) => match[1] ?? "",
        ),
        ...(HERE_MENTION.test(event.body) ? readers : []),
      ]),
    ].filter((userId) => readers.has(userId) && userId !== writerId);
    if (recipients.length === 0) return;
    const title =
      (await db
        .prepare("SELECT title FROM threads WHERE id = ?")
        .bind(event.threadId)
        .first<string>("title")) ?? "Space";
    await publishNotification(bindings, {
      topic: "mention",
      sourceKey: `message-comment-mention:${event.commentId}`,
      recipients: recipients.map((userId) => userId as UserId),
      threadId: event.threadId as ThreadId,
      actorUserId: writerId as UserId,
      // Opens the post's Comments panel at this comment.
      ...linkTo(commentLinkId(event.message.messageId, event.commentId)),
      // Picked mentions stay tokens, which the inbox shows as chips.
      excerpt: `${title}: ${event.body}`,
    });
  });
  if (!AGENT_MENTION.test(event.body)) return { agentAsked: false };
  const agentAsked = await step("agent", async () => {
    const deliver = options.deliver ?? deliverAsCommenter(options.threads);
    const { comments } = await listMessageComments(
      db,
      event.threadId,
      event.message.messageId,
    );
    await deliver({
      actor: event.actor,
      threadId: event.threadId,
      messageId: event.message.messageId,
      key: `message-comment-agent:${event.commentId}`,
      body: commentForAgent(
        event.body,
        event.message,
        comments.map((comment) => ({
          author: comment.author?.name ?? "Former member",
          body: comment.body,
        })),
      ),
    });
  });
  return { agentAsked };
};
