import {
  AGENT_MENTION,
  type MessageAutomation,
  type MessagePlugin,
  parseMessageAttachments,
  stripMessageAttachmentTags,
  stripMessageAuthorTags,
  type ThreadConversationMode,
  withMessageAuthor,
  withRelay,
} from "@dx/api";
import {
  type Principal,
  ThreadId,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { D1Client } from "@effect/sql-d1";
import { Effect, Layer, Option, Schema } from "effect";
import {
  linkMessageAttachments,
  MessageAttachmentsRejected,
  messageAttachmentBody,
  type ResolvedMessageAttachments,
  resolveMessageAttachments,
} from "../attachments/message.js";
import { recheckStoredClaudePlan } from "../claude-code/plan.js";
import type { Bindings } from "../http/types.js";
import { threadSharingLogger } from "../logging.js";
import {
  mentionFrom,
  scheduleNotification,
} from "../notifications/notifications.js";
import {
  publishRealtimeInvalidation,
  scheduleRealtimeInvalidation,
} from "../realtime/publication.js";
import { admitSpaceMessage } from "../spaces/posts/admission.js";
import { joinSpace } from "../spaces/repository-d1.js";
import { threadDetailData } from "../threads/detail.js";
import { clearThreadRewind } from "../threads/message-rewind-flag.js";
import { ThreadRepositoryD1 } from "../threads/repository-d1.js";
import { wakeSnoozedThread } from "../threads/snooze.js";
import {
  classifyMessage,
  followThread,
  messageIdFor,
  sharedThreadConversation,
  switchConversationMode,
} from "./members.js";
import {
  clearChatAuthors,
  parsePendingChatAuthors,
  recordChatAuthor,
} from "./pending-chat-authors.js";
import { recordParticipant, senderIdentityAndRewind } from "./service.js";

/**
 * What a message to a Thread becomes before its agent admits it, and what
 * follows once the agent answered: the author tag, chat or agent mode,
 * mentions, attachments, a Space's posts and worker reports, and the
 * records a message leaves (participants, followers, a snoozed Thread
 * woken). `attributeSubmission` runs it for every send through
 * `/v1/agents/dx`. Its inputs are trusted: a caller derives the actor, the
 * access, and the attribution from authorization and from server state,
 * never from what a request or a plugin sent.
 */

/**
 * Who, besides the actor, a message comes from. Each is set only by server
 * code, never from a request.
 */
export interface MessageAttribution {
  /** The Thread whose agent sent the message. */
  readonly sourceThreadId?: string;
  /** The schedule, GitHub subscription, or outside source delivering it. */
  readonly automation?: MessageAutomation;
  /**
   * Who set up the schedule or subscription delivering it (`created_by`),
   * the owner's own included, so the response acts for them.
   */
  readonly createdBy?: string;
  /**
   * With `sourceThreadId`: the person the sending Thread's response acted
   * for (`on_behalf_of`), and whether an automation woke that response.
   */
  readonly onBehalfOf?: {
    readonly userId: string;
    readonly automation: boolean;
  };
  /** The plugin posting it; `note` records it without a model call. */
  readonly plugin?: { readonly plugin: MessagePlugin; readonly note: boolean };
  /** The Flue message a Space comment that mentions dx is about. */
  readonly commentOn?: string;
  /** A Space post the posts routes already stored. */
  readonly spacePost?: { readonly id: string; readonly kind: "create" };
  /** A new Space's hidden setup message. */
  readonly spaceSetup?: true;
  /** The message replaces one the person sent earlier. */
  readonly edit?: true;
  /**
   * The message came from an outside conversation a plugin mirrors, such
   * as a Slack thread (`conversations.receive`): the person there waits
   * for the agent's answer, so it always goes to the agent, also in chat
   * mode.
   */
  readonly channel?: { readonly kind: string };
}

/** What keeps work running after the answer, as an ExecutionContext does. */
export interface WaitUntil {
  readonly waitUntil: (promise: Promise<unknown>) => void;
}

export interface ThreadMessageAdmission {
  readonly env: Bindings;
  /** The Thread, as the request named it; anything else passes unread. */
  readonly threadId: string;
  /** Who sends it, as Thread authorization found them. */
  readonly actor: Principal;
  readonly access: "owner" | "contribute" | "view";
  readonly ownerUserId: string;
  readonly threadKind?: "thread" | "space";
  readonly snoozed?: boolean;
  readonly attribution: MessageAttribution;
  /** The delivery as sent: a user message, a resume, or anything else. */
  readonly delivered: unknown;
  /** Where links to the message's files point. */
  readonly requestUrl: string;
  /**
   * Keeps work running after the answer. Hono's getter throws where the
   * request has none; without one, that work runs before `after` resolves.
   */
  readonly executionCtx?: () => WaitUntil;
}

export type ThreadMessageAdmitted =
  /** Nothing to admit here: no database, or not a Thread id. */
  | { readonly kind: "pass" }
  | { readonly kind: "rejected"; readonly message: string }
  | {
      readonly kind: "admitted";
      /** The user message as the agent receives it; absent for a resume. */
      readonly body?: Record<string, unknown>;
      /** Whether Flue records it as chat, without a model call. */
      readonly chat?: boolean;
      /** Runs once the agent answered, with its response. */
      readonly after: (response: Response) => Promise<void>;
    };

/**
 * The owner's agent initialization for a Thread. Members never receive it
 * (Thread detail hides the owner's instructions), so when a member's send
 * would create the Flue instance the server supplies the real one.
 */
export const ownerAgentInitialization = (
  bindings: Bindings,
  db: D1Database,
  threadId: ThreadId,
  ownerUserId: UserId,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const threads = yield* ThreadRepository;
      const thread = yield* threads.findOwnedById(threadId, {
        userId: ownerUserId,
      });
      return (yield* threadDetailData(bindings.DB, db, thread))
        .agentInitialization;
    }).pipe(
      Effect.provide(
        ThreadRepositoryD1.pipe(Layer.provide(D1Client.layer({ db }))),
      ),
    ),
  );

/** Flue refuses a longer chat body, author tag included. */
const MAX_CHAT_BODY_LENGTH = 32_000;

/**
 * Runs work after the response, or inline where there is no
 * ExecutionContext (tests and in-process callers).
 */
const afterResponse = (
  executionCtx: () => WaitUntil,
  work: Promise<unknown>,
) => {
  try {
    executionCtx().waitUntil(work);
  } catch (cause) {
    if (
      cause instanceof Error &&
      cause.message === "This context has no ExecutionContext"
    )
      return work;
    throw cause;
  }
};

/** Hono's getter where a request has no ExecutionContext. */
const noExecutionContext = (): WaitUntil => {
  throw new Error("This context has no ExecutionContext");
};

const refused = (message: string): ThreadMessageAdmitted => ({
  kind: "rejected",
  message,
});

/** Admits one message to a Thread; see `ThreadMessageAdmission`. */
export const admitThreadMessage = async (
  input: ThreadMessageAdmission,
): Promise<ThreadMessageAdmitted> => {
  const db = input.env.DB;
  const executionCtx = input.executionCtx ?? noExecutionContext;
  const threadId = Schema.decodeUnknownOption(ThreadId)(input.threadId);
  if (db === undefined || Option.isNone(threadId)) return { kind: "pass" };
  const { actor, access, delivered } = input;
  const {
    sourceThreadId,
    automation,
    plugin: posted,
    commentOn,
    channel,
  } = input.attribution;
  const edit = input.attribution.edit === true;
  // Only a user message (and a resume, which carries no text) reaches Flue
  // over HTTP. Flue renders a signal's tag and attributes verbatim, so a
  // signal could pose as any sender, and a chat delivery would skip the
  // author tag. A rewind, withdraw, or replace acts on someone's message
  // without checking who sent it: dx sends those only from its message
  // routes, which check the sender first and call Flue directly.
  if (
    typeof delivered === "object" &&
    delivered !== null &&
    "kind" in delivered &&
    !(
      (delivered.kind === "user" &&
        "body" in delivered &&
        typeof delivered.body === "string") ||
      delivered.kind === "resume"
    )
  )
    return refused("Only user messages can be sent to a Thread.");
  const userMessage =
    typeof delivered === "object" &&
    delivered !== null &&
    "kind" in delivered &&
    delivered.kind === "user" &&
    "body" in delivered &&
    typeof delivered.body === "string"
      ? { ...delivered, body: delivered.body }
      : undefined;
  let mentioned: ReadonlyArray<UserId> = [];
  let mention: { messageId: string; excerpt: string } | undefined;
  let switchTo: ThreadConversationMode | undefined;
  /** A Space: a member who writes in it joins it. */
  let space = false;
  let attachments: ResolvedMessageAttachments | undefined;
  let afterSpaceMessage: ((response: Response) => Promise<void>) | undefined;
  /** A delete rewound the Thread since the agent's last message. */
  let rewoundAt: number | undefined;
  /**
   * Chat the agent has not read: the stored list this message carries
   * (`chat_authors`), or, for a person's chat, its author to record.
   */
  let chatAuthors:
    | { readonly carried: string }
    | { readonly record: string }
    | undefined;
  /** The message as Flue receives it, and whether it is chat. */
  let admittedMessage:
    | { readonly body: Record<string, unknown>; readonly chat: boolean }
    | undefined;
  if (userMessage !== undefined) {
    const [
      { identity, rewoundAt: rewind, pendingChatAuthors, claudePlan },
      initialData,
      shared,
    ] = await Promise.all([
      senderIdentityAndRewind(db, actor.userId as UserId, threadId.value),
      access !== "owner" && "initialData" in userMessage
        ? ownerAgentInitialization(
            input.env,
            db,
            threadId.value,
            input.ownerUserId as UserId,
          ).then((owner) => ({ initialData: owner }))
        : Promise.resolve({}),
      sharedThreadConversation(db, threadId.value),
    ]);
    const { members } = shared;
    // Members are listed only while the Thread is shared; a private Thread
    // is always in agent mode. Tags count only in the text the message
    // keeps: the forged tags it strips can hide text.
    const classified =
      members.length === 0
        ? { mode: undefined, mentions: [] }
        : classifyMessage(
            stripMessageAuthorTags(
              stripMessageAttachmentTags(userMessage.body),
            ),
            members,
            actor.userId,
          );
    // A plugin's post never tags anyone: a mention would notify people in
    // the owner's name with the plugin's words.
    const mentions = posted === undefined ? classified.mentions : [];
    // A shared Thread's kind and current mode. A Space is always in agent
    // mode, so tags never switch it.
    const conversation =
      sourceThreadId !== undefined ||
      automation !== undefined ||
      posted !== undefined ||
      channel !== undefined
        ? undefined
        : shared.conversation;
    space = conversation?.space === true;
    // Another Thread's agent always addresses this Thread's agent, and its
    // tags never switch the members' mode.
    // An edit replaces a message the agent answered, so it goes to the
    // agent again and never switches the members' mode.
    switchTo =
      conversation === undefined || conversation.space || edit
        ? undefined
        : classified.mode;
    // The switch is recorded once Flue admits the message, so a refused
    // message never changes the mode.
    const mode =
      conversation === undefined ? "agent" : (switchTo ?? conversation.mode);
    mentioned = mentions.flatMap(({ userId }) =>
      userId === actor.userId ? [] : [userId as UserId],
    );
    // A plugin's note is recorded for everyone without a model call, as
    // chat is, in any Thread.
    const chat = !edit && (posted?.note === true || mode === "chat");
    // Chat runs nothing, so the next message the agent answers carries it.
    // An edit's own mark already says the conversation went back.
    if (!chat) rewoundAt = rewind;
    // Flue copies chat ahead of the next message the agent receives, so
    // that message names the people who wrote it. A plugin's note is chat
    // too, but the plugin's words, not a person's (treated like a tool's
    // output): it neither records an author nor spends the ones waiting.
    // A person already waiting costs no write.
    if (chat) {
      if (
        posted === undefined &&
        !parsePendingChatAuthors(pendingChatAuthors).includes(actor.userId)
      )
        chatAuthors = { record: actor.userId };
    } else if (pendingChatAuthors !== undefined && pendingChatAuthors !== "")
      chatAuthors = { carried: pendingChatAuthors };
    // A person's message runs Claude Code again on a plan blocked by an old
    // reading: the owner may have reset the limit on claude.ai. Schedules,
    // GitHub events, plugins, and other Threads wait for the reset.
    if (
      !chat &&
      claudePlan !== undefined &&
      sourceThreadId === undefined &&
      automation === undefined &&
      posted === undefined
    )
      await recheckStoredClaudePlan(db, claudePlan).catch((cause: unknown) =>
        threadSharingLogger.warn("A Claude plan recheck failed.", {
          event: "claude_plan_recheck_failed",
          threadId: threadId.value,
          cause,
        }),
      );
    if (
      chat &&
      (parseMessageAttachments(userMessage.body).attachments.length > 0 ||
        ("attachments" in userMessage &&
          Array.isArray(userMessage.attachments) &&
          userMessage.attachments.length > 0))
    )
      return refused(
        `Chat messages can't include attachments. Tag @${AGENT_MENTION} to send them.`,
      );
    // The files are recorded as sent only once Flue admits the message.
    try {
      attachments = await resolveMessageAttachments(input.env, {
        senderUserId: actor.userId,
        body: userMessage.body,
      });
    } catch (cause) {
      if (cause instanceof MessageAttachmentsRejected)
        return refused(cause.message);
      throw cause;
    }
    // Flue names a chat message by its key, so a retry converges on it.
    const deliveryKey =
      "idempotencyKey" in userMessage &&
      typeof userMessage.idempotencyKey === "string" &&
      userMessage.idempotencyKey !== ""
        ? userMessage.idempotencyKey
        : chat
          ? crypto.randomUUID()
          : undefined;
    const attachedBody = messageAttachmentBody(
      input.env,
      attachments,
      input.requestUrl,
    ).body;
    // A Space's agent reads people's messages as posts and other Threads'
    // as worker reports.
    const spaceMessage =
      input.threadKind === "space" && !chat
        ? await admitSpaceMessage(
            { env: input.env, attribution: input.attribution },
            {
              db,
              threadId: threadId.value,
              actorUserId: actor.userId,
              body: attachedBody,
              sent: userMessage.body,
              ...(deliveryKey === undefined
                ? {}
                : { idempotencyKey: deliveryKey }),
            },
          )
        : undefined;
    afterSpaceMessage = spaceMessage?.after;
    const admittedBody = spaceMessage?.body ?? attachedBody;
    // A Space notifies the people a post mentions from the post itself
    // (spaces/posts/effects.ts), linking to it.
    const messageId =
      mentioned.length === 0 || input.threadKind === "space"
        ? undefined
        : await messageIdFor(
            threadId.value,
            deliveryKey ?? crypto.randomUUID(),
          );
    if (messageId !== undefined)
      mention = {
        messageId,
        excerpt: parseMessageAttachments(
          stripMessageAuthorTags(userMessage.body),
        ).text,
      };
    const body = withRelay(
      withMessageAuthor(
        {
          author: {
            role: access === "owner" ? "owner" : "contributor",
            userId: actor.userId,
            ...identity,
          },
          ...(chat ? { chat } : {}),
          mentions,
          // Set only by the in-process Thread tools, never from a request.
          ...(sourceThreadId === undefined ? {} : { sourceThreadId }),
          ...(automation === undefined ? {} : { automation }),
          ...(automation === undefined ||
          input.attribution.createdBy === undefined
            ? {}
            : { createdBy: input.attribution.createdBy }),
          ...(chatAuthors !== undefined && "carried" in chatAuthors
            ? { chatAuthors: parsePendingChatAuthors(chatAuthors.carried) }
            : {}),
          // Set only by conversations/: the reply goes back to that channel.
          ...(channel === undefined ? {} : { channel: channel.kind }),
          ...(messageId === undefined ? {} : { messageId }),
          ...(commentOn === undefined ? {} : { commentOn }),
          ...(edit ? { edited: true } : {}),
          ...(!edit && rewoundAt !== undefined ? { rewound: true } : {}),
          // Set only by a plugin's in-process thread access.
          ...(posted === undefined ? {} : { plugin: posted.plugin }),
        },
        admittedBody,
      ),
      // Set only by the in-process Thread tools, beside sourceThreadId.
      sourceThreadId === undefined ? undefined : input.attribution.onBehalfOf,
    );
    if (chat && body.length > MAX_CHAT_BODY_LENGTH)
      return refused(
        `This chat message is too long. Shorten it, or tag @${AGENT_MENTION} to send it to the agent.`,
      );
    const {
      kind: _kind,
      attachments: _attachments,
      ...rest
    } = userMessage as typeof userMessage & { attachments?: unknown };
    const rewritten = chat
      ? {
          ...rest,
          ...initialData,
          kind: "chat",
          body,
          idempotencyKey: deliveryKey,
        }
      : { ...userMessage, ...initialData, body };
    admittedMessage = { body: rewritten, chat };
  }
  const after = async (response: Response): Promise<void> => {
    await afterSpaceMessage?.(response).catch((cause) =>
      threadSharingLogger.warn("A Space post was not settled.", {
        event: "space_post_admission_failed",
        cause,
      }),
    );
    if (response.ok && chatAuthors !== undefined && "record" in chatAuthors)
      await recordChatAuthor(db, threadId.value, chatAuthors.record);
    if (response.status !== 202) return;
    if (chatAuthors !== undefined && "carried" in chatAuthors)
      await clearChatAuthors(db, threadId.value, chatAuthors.carried);
    if (rewoundAt !== undefined)
      await clearThreadRewind(db, threadId.value, rewoundAt);
    // Awaited, so the 202 means every reader of the Thread can open the files
    // and the next message is classified in the mode this one chose.
    if (attachments !== undefined)
      await linkMessageAttachments(db, {
        threadId: threadId.value,
        senderUserId: actor.userId,
        rows: attachments.rows,
      }).catch((cause) =>
        threadSharingLogger.warn("Message attachments were not recorded.", {
          event: "message_attachments_record_failed",
          cause,
        }),
      );
    const modeChanged =
      switchTo !== undefined &&
      (await switchConversationMode(db, threadId.value, switchTo).catch(
        (cause) => {
          threadSharingLogger.warn("Thread mode was not recorded.", {
            event: "thread_mode_record_failed",
            cause,
          });
          return false;
        },
      ));
    if (mention !== undefined)
      await scheduleNotification(executionCtx, input.env, {
        // Another Thread's agent and an automation send as the owner, but no
        // person wrote it: their tags are agent notifications.
        ...mentionFrom(
          sourceThreadId !== undefined || automation !== undefined
            ? "agent"
            : { userId: actor.userId as UserId },
        ),
        sourceKey: `mention:${threadId.value}:${mention.messageId}`,
        recipients: mentioned,
        threadId: threadId.value,
        messageId: mention.messageId,
        excerpt: mention.excerpt,
      });
    // Only a snoozed Thread pays for the write; authorization read its row.
    if (
      userMessage !== undefined &&
      sourceThreadId === undefined &&
      automation === undefined &&
      posted === undefined &&
      input.snoozed === true
    )
      await afterResponse(
        executionCtx,
        wakeSnoozedThread(db, threadId.value)
          .then((woke) =>
            woke
              ? publishRealtimeInvalidation(
                  input.env,
                  threadId.value,
                  "thread.invalidated",
                )
              : undefined,
          )
          .catch((cause) =>
            threadSharingLogger.warn("Snoozed Thread was not woken.", {
              event: "thread_snooze_wake_failed",
              cause,
            }),
          ),
      );
    if (!modeChanged && mentioned.length === 0 && access !== "contribute")
      return;
    await afterResponse(
      executionCtx,
      Promise.all([
        // Tagging a member follows the Thread for them; the owner always does.
        followThread(
          db,
          threadId.value,
          mentioned.filter((userId) => userId !== input.ownerUserId),
        ),
        access === "contribute"
          ? recordParticipant(db, threadId.value, actor.userId as UserId, {
              message: true,
            })
          : undefined,
        // Writing in a Space joins it, so it lists in the writer's sidebar.
        space && access === "contribute"
          ? joinSpace(db, threadId.value, actor.userId as UserId)
          : undefined,
      ])
        .catch((cause) =>
          threadSharingLogger.warn(
            "Thread follower or participant was not recorded.",
            { event: "thread_participant_record_failed", cause },
          ),
        )
        // A new mode, participant, or follower changes Thread detail and the
        // sidebars of everyone who can open the Thread.
        .then(() =>
          scheduleRealtimeInvalidation(
            executionCtx,
            input.env,
            threadId.value,
            "thread.invalidated",
            mentioned.length === 0 ? undefined : "audience",
          ),
        ),
    );
  };
  return {
    kind: "admitted",
    ...(admittedMessage === undefined ? {} : admittedMessage),
    after,
  };
};
