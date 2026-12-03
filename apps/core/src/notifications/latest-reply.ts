import { parseMessageAuthor } from "@dx/api";
import type { UserId } from "@dx/domain";
import type { ConversationReach } from "../conversations/receive.js";
import {
  finalReplyText,
  type HistoryMessage,
  type HistoryPage,
  readHistory,
} from "../thread-search/history.js";
import type { ThreadsLayer } from "../threads/threads.js";
import { plainPreview } from "./plain-preview.js";

/**
 * The final reply in a history page, preferring the given submission's.
 * Nothing when the response ended on a tool call.
 */
const finalReply = (page: HistoryPage, submissionId?: string) => {
  const replies = page.messages.filter(
    ({ role, purpose }) => role === "assistant" && purpose === "assistant",
  );
  return (
    replies.findLast((message) => message.submissionId === submissionId) ??
    replies.at(-1)
  );
};

const replyPreview = (reply: HistoryMessage | undefined) => {
  const text = plainPreview(finalReplyText(reply?.parts ?? []));
  return text === "" ? undefined : text;
};

/**
 * Whether a person's message came from an outside conversation: its author
 * tag, which dx writes first, names the channel kind it came in on.
 */
const fromChannel = (message: HistoryMessage) =>
  (message.parts ?? []).some(
    (part) =>
      part.type === "text" &&
      parseMessageAuthor(part.text ?? "").channel !== undefined,
  );

/**
 * The transcript row of a reply's last words, which a notification opens
 * at: `row:<message id>:text:<n>`, n counting the message's text parts as
 * the web transcript does.
 */
const replyRow = (reply: HistoryMessage) => {
  const parts = reply.parts ?? [];
  let occurrence = -1;
  let row: string | undefined;
  for (const part of parts) {
    if (part.type !== "text") continue;
    occurrence += 1;
    if ((part.text ?? "").trim() !== "")
      row = `row:${reply.id}:text:${occurrence}`;
  }
  return row;
};

/**
 * What the agent last said in a Thread, as its owner reads it: the final
 * reply of the latest prompt. Nothing when the history cannot say: no
 * conversation yet, Flue still indexing, or a response that ended on a tool
 * call.
 */
export const latestAgentReply = async (
  /** The Threads service where the work entered Core. */
  threads: ThreadsLayer,
  ownerUserId: UserId,
  threadId: string,
) => {
  const history = await readHistory(threads, ownerUserId, threadId, 1);
  return history.kind === "page"
    ? replyPreview(finalReply(history.page))
    : undefined;
};

/**
 * How a message from an outside conversation waits on `turn`: `woke` when
 * the prompt the turn answers came from it, `joined` when the turn was
 * woken in dx and a message from it joined the turn; undefined when none
 * does. Both reply to the conversation (decided 2026-12-03). The prompt is the person's message the turn's first message
 * follows, so a resumed or retried turn, which adds no message of its own,
 * inherits the origin of the prompt it answers. Example: Arjun's Slack
 * mention woke a turn that failed on the plan's limit; the turn dx resumes
 * later answers his mention, and its reply goes to Slack.
 */
const waitedOnFromConversation = (
  page: HistoryPage,
  turn: string,
): ConversationReach | undefined => {
  const turnOf = (message: HistoryMessage) =>
    message.submissionId === undefined
      ? undefined
      : (page.answeredBy.get(message.submissionId) ?? message.submissionId);
  const first = page.messages.findIndex((message) => turnOf(message) === turn);
  // A turn with no message of its own (a resumed turn that failed at
  // once) answers the latest prompt: it is read only as a whole.
  const prompt = page.messages
    .slice(0, first < 0 ? page.messages.length : first + 1)
    .findLast((message) => message.role === "user");
  if (prompt !== undefined && fromChannel(prompt)) return "woke";
  return page.messages.some(
    (message) =>
      message.role === "user" &&
      turnOf(message) === turn &&
      fromChannel(message),
  )
    ? "joined"
    : undefined;
};

/**
 * The turn a settled submission belongs to. A message sent while the agent
 * worked joins the running turn and settles with it, so the turn is named
 * by the submission whose response answered it. A history Flue cannot
 * serve names the turn by the submission itself, unread; so does a page
 * that does not hold the turn, as when the next message started another
 * turn before this read. `whole` reads the whole active history instead of
 * the latest prompt, as a later read of such a turn does.
 */
export const settledTurn = async (
  /** The Threads service where the work entered Core. */
  threads: ThreadsLayer,
  ownerUserId: UserId,
  threadId: string,
  submissionId: string,
  options: { readonly whole?: boolean } = {},
): Promise<{
  readonly submissionId: string;
  readonly reply?: string;
  /** The reply's transcript row, to open the Thread at. */
  readonly replyRow?: string;
  /** The turn's own reply message's id, which names the reply. */
  readonly replyId?: string;
  /** The turn's own reply's last words as the agent wrote them, in Markdown. */
  readonly replyText?: string;
  /**
   * The history was read and holds the turn, so the turn is known: a
   * message that joined a running turn is named by that turn, not by
   * itself.
   */
  readonly read?: true;
  /**
   * A message from an outside conversation (`conversations.receive`) is
   * waiting on the turn: `woke`, the prompt it answers came from there, or
   * `joined`, a message from there joined it.
   */
  readonly fromConversation?: ConversationReach;
}> => {
  const history = await readHistory(
    threads,
    ownerUserId,
    threadId,
    options.whole === true ? undefined : 1,
    [submissionId],
  );
  if (history.kind !== "page") return { submissionId };
  const { page } = history;
  const turn = page.answeredBy.get(submissionId) ?? submissionId;
  const held = page.messages.some(
    (message) =>
      message.submissionId !== undefined &&
      (page.answeredBy.get(message.submissionId) ?? message.submissionId) ===
        turn,
  );
  // Another turn's page: read again later, as a whole.
  if (!held && options.whole !== true) return { submissionId };
  const message = finalReply(page, turn);
  const reply = replyPreview(message);
  const row =
    reply === undefined || message === undefined
      ? undefined
      : replyRow(message);
  // The conversation hears only this turn's own reply, never another's.
  const own = message?.submissionId === turn ? message : undefined;
  const replyText =
    own === undefined ? "" : finalReplyText(own.parts ?? []).trim();
  const fromConversation = waitedOnFromConversation(page, turn);
  return {
    submissionId: turn,
    read: true,
    ...(fromConversation === undefined ? {} : { fromConversation }),
    ...(reply === undefined ? {} : { reply }),
    ...(row === undefined ? {} : { replyRow: row }),
    ...(own === undefined || replyText === ""
      ? {}
      : { replyId: own.id, replyText }),
  };
};
