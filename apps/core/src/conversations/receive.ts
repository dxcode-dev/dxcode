import type { Principal, UserId } from "@dx/domain";
import { PLUGIN_LIMITS, PLUGIN_OPERATIONS } from "@dxcode/plugin-api";
import { Effect, Option, Result, Schema } from "effect";
import { conversationLogger } from "../logging.js";
import type {
  LinkedAccountsShape,
  LinkedAccountsUnavailable,
} from "../notifications/accounts.js";
import type { ThreadsShape } from "../threads/threads.js";
import { channelThreadWorkspace } from "./sharing.js";

/**
 * Conversations (wiki/plugin-api-design.md, "Channels: notify and
 * conversations"): an outside conversation, such as a Slack thread, mirrors
 * one dx Thread. A plugin that declares a kind with `receive: true` hands
 * each message to `ctx.conversations.receive`; dx finds the person who
 * linked its sender through that install, and opens a Thread they own or
 * posts into the bound one as them.
 *
 * The plugin's call is answered as soon as the message is recorded
 * (`channel_inbox`, an outbox); the open or post runs after, in the
 * request's `waitUntil`, and the cron delivers what that did not. The same
 * outside message again is `repeated` and posts nothing new.
 *
 * Example: Arjun writes "@dx why did the deploy fail?" in a Slack thread.
 * The plugin calls `receive({ kind: "slack", conversation: "T1:C9:170.1",
 * from: "T1:U42", key: "T1:C9:170.1", start: true, ... })`. dx binds the
 * conversation to a Thread whose id it derives from the conversation, answers
 * `{ threadId, created: true }`, then opens that Thread as Arjun with his
 * text. Slack delivering the same message again answers `repeated: true`.
 */

/** Asks the Threads service of the call or cron run that delivers. */
export type AskThreads = <A, E>(
  question: (threads: ThreadsShape) => Effect.Effect<A, E>,
) => Promise<A>;

/** Asks linked accounts of the call that receives. */
export type AskLinkedAccounts = <A>(
  question: (
    accounts: LinkedAccountsShape,
  ) => Effect.Effect<A, LinkedAccountsUnavailable>,
) => Promise<A>;

/**
 * What delivering a message needs, passed in by its caller: the plugin
 * dispatcher or the cron. This module imports neither, so it stays out of
 * the folders that import each other (conversations/AGENTS.md).
 */
export interface DeliveryHandles {
  readonly db: D1Database;
  readonly threads: AskThreads;
  /** The person acting for themselves, as Thread authorization reads them. */
  readonly actorOf: (userId: string) => Principal;
  /**
   * Shares a channel's new Thread with the install's workspace for
   * Contribute without end, through the sharing module; answers whether it
   * is shared so (false: the owner's workspace is no longer that one).
   */
  readonly shareWithWorkspace: (input: {
    readonly threadId: string;
    readonly ownerUserId: string;
    readonly workspaceId: string;
  }) => Promise<boolean>;
  /** The workspace a person belongs to now, which sharing shares with. */
  readonly ownerWorkspace: (userId: string) => Promise<string | undefined>;
}

/** What receiving a message needs besides delivering it. */
export interface ReceiveHandles extends DeliveryHandles {
  readonly accounts: AskLinkedAccounts;
  /**
   * A member's access to another person's shared Thread, as a
   * contributor's message in dx is checked (thread-sharing/access.ts), or
   * undefined when it is not shared with them.
   */
  readonly sharedAccess: (
    threadId: string,
    userId: string,
  ) => Promise<"contribute" | "view" | undefined>;
  /** dx's origin, for the Thread's and the link page's URLs. */
  readonly origin: string;
  /**
   * Keeps the delivery running after the answer; without it, the answer
   * waits for the delivery.
   */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

/** The install that called: from the call, never from its input. */
export interface ReceivingInstall {
  readonly pluginId: string;
  /** A workspace's install, or one person's. */
  readonly scope: "personal" | "workspace";
  /** The workspace's id, or the person's. */
  readonly targetId: string;
  /** The kinds its manifest declares with `receive: true`. */
  readonly kinds: ReadonlyArray<string>;
}

type ReceiveInput =
  (typeof PLUGIN_OPERATIONS)["conversations.receive"]["input"]["Type"];

export type ReceiveAnswer =
  (typeof PLUGIN_OPERATIONS)["conversations.receive"]["output"]["Type"];

/**
 * A refusal from the operation's closed list; Core's dispatcher reads
 * `refusal` and answers the plugin with it.
 */
export class ConversationRefused extends Error {
  constructor(
    readonly refusal: "not_granted" | "bad_input" | "too_large",
    message: string,
  ) {
    super(message);
    this.name = "ConversationRefused";
  }
}

/** One conversation's Thread, as `channel_thread` keeps it. */
export interface ConversationBinding {
  readonly thread_id: string;
  readonly place: "direct" | "channel";
  readonly owner_user_id: string;
  readonly first_key: string;
  readonly project_id: string | null;
  /**
   * The install's workspace a channel's Thread is shared with; null for a
   * direct message's Thread and a personal install's.
   */
  readonly shared_workspace_id: string | null;
}

/**
 * Whether a sender may post into a bound Thread, the one rule for every
 * message into one (wiki/plugin-api-design.md, "Decided: access follows the
 * conversation"). Its owner may. In a channel's Thread, so may whoever a
 * contributor's message in dx would be let in for: `sharedAccess` is the
 * sharing module's own answer, so a member the owner shares with for View
 * only, or who left the workspace, is refused here as in dx. A direct
 * message's Thread is its owner's alone. A member's message that arrives
 * before a channel's Thread is open and shared waits in the outbox instead,
 * and Threads.post applies the same rule when it is posted.
 */
export const conversationAccess = (
  binding: Pick<ConversationBinding, "owner_user_id" | "place">,
  senderUserId: string,
  sharedAccess: "contribute" | "view" | undefined,
): boolean =>
  binding.owner_user_id === senderUserId ||
  (binding.place === "channel" && sharedAccess === "contribute");

const LIMITS = PLUGIN_LIMITS["conversations.receive"];
const decodeInput = Schema.decodeUnknownOption(
  PLUGIN_OPERATIONS["conversations.receive"].input,
);

/** The input, checked: the runtime passes what the plugin's code sent. */
const checked = (install: ReceivingInstall, raw: unknown): ReceiveInput => {
  const decoded = decodeInput(raw);
  if (Option.isNone(decoded))
    throw new ConversationRefused(
      "bad_input",
      'ctx.conversations.receive takes { kind, conversation, from, text, key, place: "direct" | "channel", start?, projectId? }.',
    );
  const input = decoded.value;
  if (!install.kinds.includes(input.kind))
    throw new ConversationRefused(
      "not_granted",
      `This plugin does not declare the kind ${JSON.stringify(input.kind.slice(0, 32))} with receive: true.`,
    );
  // The schema caps their lengths; an empty one names nothing.
  for (const [name, value] of [
    ["conversation", input.conversation],
    ["from", input.from],
    ["key", input.key],
  ] as const)
    if (value.length === 0)
      throw new ConversationRefused("bad_input", `${name} is empty.`);
  if (input.text.trim() === "")
    throw new ConversationRefused("bad_input", "A message needs text.");
  if (input.text.length > LIMITS.textChars)
    throw new ConversationRefused(
      "too_large",
      `A message is at most ${LIMITS.textChars.toLocaleString("en-US")} characters.`,
    );
  return input;
};

const sha256 = async (text: string) =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/**
 * The Thread id of one conversation, derived as a plugin's keyed Thread's
 * is: two first messages at once bind the same Thread.
 */
export const conversationThreadId = async (
  pluginId: string,
  kind: string,
  conversation: string,
) => {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        `plugin-conversation:${pluginId}:${kind}:${conversation}`,
      ),
    ),
  ).slice(0, 16);
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x40;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...digest].map((byte) => byte.toString(16).padStart(2, "0"));
  return `thr_${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
    .slice(6, 8)
    .join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
};

const threadUrl = (origin: string, threadId: string) =>
  `${origin}/threads/${threadId}`;

interface StoredMessage {
  readonly thread_id: string;
  readonly sender_user_id: string;
  readonly state: "accepted" | "delivered" | "failed";
}

const storedMessage = (db: D1Database, pluginId: string, key: string) =>
  db
    .prepare(
      `SELECT thread_id, sender_user_id, state FROM channel_inbox
        WHERE plugin_id = ?1 AND key = ?2`,
    )
    .bind(pluginId, key)
    .first<StoredMessage>();

const bindingOf = (
  db: D1Database,
  pluginId: string,
  kind: string,
  conversation: string,
) =>
  db
    .prepare(
      `SELECT thread_id, place, owner_user_id, first_key, project_id,
              shared_workspace_id
         FROM channel_thread
        WHERE plugin_id = ?1 AND kind = ?2 AND conversation = ?3`,
    )
    .bind(pluginId, kind, conversation)
    .first<ConversationBinding>();

const threadState = (db: D1Database, threadId: string) =>
  db
    .prepare("SELECT lifecycle_state FROM threads WHERE id = ?1")
    .bind(threadId)
    .first<{ lifecycle_state: string }>();

/**
 * Whether the bound Thread takes no more messages: archived or deleted, or
 * its opening message could not open it. A Thread whose opening message is
 * still on its way is open.
 */
const threadClosed = async (
  db: D1Database,
  pluginId: string,
  binding: ConversationBinding,
) => {
  const thread = await threadState(db, binding.thread_id);
  if (thread !== null) return thread.lifecycle_state !== "active";
  return (
    (await storedMessage(db, pluginId, binding.first_key))?.state !== "accepted"
  );
};

/**
 * Whether a new Thread may open in `projectId`: a Project of a workspace
 * install's own workspace, or the sender's personal Project for a personal
 * install. A plugin names the Project, so it may not reach one in another
 * workspace the sender also belongs to.
 */
const projectReachable = async (
  db: D1Database,
  install: ReceivingInstall,
  sender: string,
  projectId: string,
) => {
  const project = await db
    .prepare(
      `SELECT owner_user_id, workspace_id FROM projects
        WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(projectId)
    .first<{ owner_user_id: string; workspace_id: string | null }>();
  if (project === null) return false;
  return install.scope === "workspace"
    ? project.workspace_id === install.targetId
    : project.workspace_id === null && project.owner_user_id === sender;
};

/** How long a message waits for its first delivery before the cron's. */
const SWEEP_AFTER_MS = 60_000;
/** The longest the cron waits between two attempts at one message. */
const MAX_BACKOFF_MS = 15 * 60_000;

const firstAttemptAt = (now: Date) =>
  new Date(now.getTime() + SWEEP_AFTER_MS).toISOString();

/** When to try a message again after `attempts` that did not deliver it. */
const nextAttemptAt = (now: number, attempts: number) =>
  new Date(
    now +
      Math.min(SWEEP_AFTER_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS),
  ).toISOString();

/** Runs a delivery after the answer, or before it when nothing keeps it. */
const afterAnswer = async (
  handles: ReceiveHandles,
  pluginId: string,
  key: string,
) => {
  const work = deliverConversationMessage(handles, pluginId, key).catch(
    (cause) =>
      conversationLogger.warn("A conversation message was not delivered.", {
        event: "conversation_delivery_threw",
        pluginId,
        reason: (cause instanceof Error ? cause.message : String(cause)).slice(
          0,
          300,
        ),
      }),
  );
  if (handles.waitUntil === undefined) await work;
  else handles.waitUntil(work);
};

/**
 * `ctx.conversations.receive`: records one outside message for the person
 * who linked its sender through `install`, and answers before it is
 * delivered. Nothing is recorded for a message dx ignores or declines.
 */
export const receiveConversationMessage = async (
  handles: ReceiveHandles,
  install: ReceivingInstall,
  raw: unknown,
  now = new Date(),
): Promise<ReceiveAnswer> => {
  const input = checked(install, raw);
  const { db, origin } = handles;
  const { pluginId } = install;
  const sender = await handles.accounts((accounts) =>
    accounts.personFor({
      pluginId,
      kind: input.kind,
      externalId: input.from,
    }),
  );
  if (sender === undefined)
    return {
      declined: "sender_not_linked",
      linkUrl: `${origin}/settings/notifications?connect=${encodeURIComponent(input.kind)}&plugin=${encodeURIComponent(pluginId)}`,
    };
  // The same outside message again: the answer it had, and its delivery
  // again if it is still waiting for one. Only its own sender learns its
  // Thread; anyone else naming its key reads as a sender with no access.
  const earlier = await storedMessage(db, pluginId, input.key);
  if (earlier !== null) {
    if (earlier.sender_user_id !== sender)
      return { declined: "sender_not_allowed" };
    if (earlier.state === "accepted")
      await afterAnswer(handles, pluginId, input.key);
    return {
      threadId: earlier.thread_id,
      url: threadUrl(origin, earlier.thread_id),
      created: false,
      repeated: true,
    };
  }
  let binding = await bindingOf(db, pluginId, input.kind, input.conversation);
  if (binding === null) {
    // Only a message that asks for dx opens a Thread. Its key is not
    // recorded, so the same message arriving again with `start` (Slack's
    // `app_mention` after its `message`) still opens one.
    if (input.start !== true) return { ignored: "not_bound" };
    if (
      input.projectId !== undefined &&
      !(await projectReachable(db, install, sender, input.projectId))
    )
      return { declined: "project_not_reachable" };
    const threadId = await conversationThreadId(
      pluginId,
      input.kind,
      input.conversation,
    );
    const at = now.toISOString();
    const due = firstAttemptAt(now);
    // The binding and its opening message at once; when another message
    // bound the conversation first, neither is written here, and this one
    // goes into that Thread below.
    const [bound] = await db.batch([
      db
        .prepare(
          `INSERT INTO channel_thread
             (plugin_id, kind, conversation, thread_id, place, owner_user_id,
              first_key, project_id, shared_workspace_id, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
           ON CONFLICT DO NOTHING`,
        )
        .bind(
          pluginId,
          input.kind,
          input.conversation,
          threadId,
          input.place,
          sender,
          input.key,
          input.projectId ?? null,
          channelThreadWorkspace(input.place, install),
          at,
        ),
      db
        .prepare(
          `INSERT INTO channel_inbox
             (plugin_id, key, thread_id, sender_user_id, text, state,
              received_at, next_attempt_at)
           SELECT ?1, ?2, ?3, ?4, ?5, 'accepted', ?6, ?7
            WHERE EXISTS (SELECT 1 FROM channel_thread
                           WHERE plugin_id = ?1 AND thread_id = ?3
                             AND first_key = ?2 AND owner_user_id = ?4)
           ON CONFLICT DO NOTHING`,
        )
        .bind(pluginId, input.key, threadId, sender, input.text, at, due),
    ]);
    if ((bound?.meta.changes ?? 0) > 0) {
      await afterAnswer(handles, pluginId, input.key);
      return {
        threadId,
        url: threadUrl(origin, threadId),
        created: true,
        repeated: false,
      };
    }
    binding = await bindingOf(db, pluginId, input.kind, input.conversation);
    if (binding === null)
      throw new Error("The conversation's binding was not written.");
  }
  // Whether the sender may post comes first: someone who may not learns
  // nothing of the Thread, not even that it is closed. A Thread still
  // opening is shared with no one yet, so only its owner may post until it
  // is open.
  // A channel's Thread still opening, or not yet shared (its opening
  // message is not delivered, by this call or the cron's retry): a
  // member's message waits in the outbox, and Threads.post decides at
  // delivery, once the share is done, as it does for a contributor in dx.
  const pending =
    sender !== binding.owner_user_id &&
    binding.place === "channel" &&
    binding.shared_workspace_id !== null &&
    (await storedMessage(db, pluginId, binding.first_key))?.state ===
      "accepted";
  const shared =
    sender === binding.owner_user_id || pending
      ? undefined
      : await handles.sharedAccess(binding.thread_id, sender);
  if (!pending && !conversationAccess(binding, sender, shared))
    return { declined: "sender_not_allowed" };
  const url = threadUrl(origin, binding.thread_id);
  if (
    (await threadClosed(db, pluginId, binding)) ||
    !(await handles.accounts((accounts) =>
      accounts.reaches({
        pluginId,
        kind: input.kind,
        userId: binding.owner_user_id as UserId,
      }),
    ))
  )
    return { declined: "thread_closed", url };
  const stored = await db
    .prepare(
      `INSERT INTO channel_inbox
         (plugin_id, key, thread_id, sender_user_id, text, state,
          received_at, next_attempt_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'accepted', ?6, ?7)
       ON CONFLICT DO NOTHING`,
    )
    .bind(
      pluginId,
      input.key,
      binding.thread_id,
      sender,
      input.text,
      now.toISOString(),
      firstAttemptAt(now),
    )
    .run();
  // The same message, received at the same moment by another call.
  const repeated = stored.meta.changes === 0;
  await afterAnswer(handles, pluginId, input.key);
  return { threadId: binding.thread_id, url, created: false, repeated };
};

interface PendingRow {
  readonly thread_id: string;
  readonly sender_user_id: string;
  readonly text: string | null;
  readonly state: "accepted" | "delivered" | "failed";
  readonly attempts: number;
  readonly owner_user_id: string;
  readonly first_key: string;
  readonly project_id: string | null;
  readonly kind: string;
  readonly shared_workspace_id: string | null;
}

/** Refusals of a post that a later attempt cannot change. */
const FINAL_POST_REFUSALS: ReadonlySet<string> = new Set([
  "thread_not_found",
  "thread_deleted",
  "read_only",
  "thread_archived",
  "rejected",
]);

type Delivery = "delivered" | "retry" | "failed";

/**
 * Refusals of an open that a later attempt cannot change: the request, the
 * Project, its policy, or its repository's access refuse it.
 */
const FINAL_OPEN_REFUSALS: ReadonlySet<string> = new Set([
  "InvalidThreadRequest",
  "ProjectNotFound",
  "InitialMessageRejected",
  "InitialMessageTooLarge",
  "WorkspacePolicyDenied",
  "ProjectPolicyForbidden",
  "SettingsScopeForbidden",
  "SourceControlAccessDenied",
  "CreationSharingUnavailable",
]);

/** Opens the conversation's Thread as its owner, with its first message. */
const openThread = async (
  handles: DeliveryHandles,
  pluginId: string,
  row: PendingRow,
  text: string,
): Promise<Delivery> => {
  // Shared only with the install's workspace: when the owner's workspace is
  // another now (they moved while an open was retried), the Thread opens
  // theirs alone, never shared with the other workspace.
  const workspaceId =
    row.shared_workspace_id !== null &&
    (await handles.ownerWorkspace(row.owner_user_id)) ===
      row.shared_workspace_id
      ? row.shared_workspace_id
      : null;
  const opened = await openOnce(handles, row, text, workspaceId);
  if (opened !== "delivered" || row.shared_workspace_id === null) return opened;
  // It opened shared with the workspace for View; now for Contribute without
  // end. A retry finds the Thread open and shares it if a failure came
  // between.
  const shared =
    workspaceId !== null &&
    (await handles.shareWithWorkspace({
      threadId: row.thread_id,
      ownerUserId: row.owner_user_id,
      workspaceId,
    }));
  if (!shared) {
    // Settled as its owner's: members get `sender_not_allowed`, and their
    // messages waiting on the share are refused, not retried.
    await unshareBinding(handles.db, pluginId, row.thread_id);
    conversationLogger.warn("A channel's Thread was not shared.", {
      event: "conversation_share_skipped",
      threadId: row.thread_id,
      reason: workspaceId === null ? "other_workspace" : "sharing_refused",
    });
  }
  return "delivered";
};

/** Records that a conversation's Thread is not shared with a workspace. */
const unshareBinding = (db: D1Database, pluginId: string, threadId: string) =>
  db
    .prepare(
      `UPDATE channel_thread SET shared_workspace_id = NULL
        WHERE plugin_id = ?1 AND thread_id = ?2`,
    )
    .bind(pluginId, threadId)
    .run();

/** Opens the Thread unless an earlier attempt did. */
const openOnce = async (
  handles: DeliveryHandles,
  row: PendingRow,
  text: string,
  workspaceId: string | null,
): Promise<Delivery> => {
  if ((await threadState(handles.db, row.thread_id)) !== null)
    return "delivered";
  const opened = await handles.threads((threads) =>
    threads
      .open({
        actor: handles.actorOf(row.sender_user_id),
        threadId: row.thread_id,
        ...(row.project_id === null ? {} : { projectId: row.project_id }),
        // Shared from its first moment, so its agent reads only what a
        // shared Thread may. Opening shares with the owner's workspace,
        // which was just checked to be the install's.
        ...(workspaceId === null ? {} : { visibility: "workspace" as const }),
        message: { text },
      })
      .pipe(Effect.result),
  );
  if (Result.isSuccess(opened) && opened.success.thread.id === row.thread_id)
    return "delivered";
  // Another delivery of the same message opened it a moment ago.
  if ((await threadState(handles.db, row.thread_id)) !== null)
    return "delivered";
  const reason = Result.isFailure(opened)
    ? String((opened.failure as { readonly _tag?: unknown })._tag)
    : "other_thread";
  conversationLogger.warn("A conversation's Thread did not open.", {
    event: "conversation_open_refused",
    threadId: row.thread_id,
    reason,
  });
  return FINAL_OPEN_REFUSALS.has(reason) ? "failed" : "retry";
};

/** Posts a message into the conversation's Thread as its sender. */
const postMessage = async (
  handles: DeliveryHandles,
  pluginId: string,
  key: string,
  row: PendingRow,
  text: string,
): Promise<Delivery> => {
  // The same message posted twice, by a retry or the cron, lands once.
  const postKey = await sha256(`${pluginId}:${key}`);
  const posted = await handles.threads((threads) =>
    threads
      .post({
        actor: handles.actorOf(row.sender_user_id),
        threadId: row.thread_id,
        text,
        key: postKey,
        // The person in the channel waits for an answer: chat mode never
        // keeps it from the agent.
        attribution: { channel: { kind: row.kind } },
      })
      .pipe(Effect.result),
  );
  if (Result.isSuccess(posted)) return "delivered";
  const refusal = posted.failure.refusal;
  conversationLogger.warn("A conversation message was refused.", {
    event: "conversation_post_refused",
    threadId: row.thread_id,
    refusal,
  });
  return FINAL_POST_REFUSALS.has(refusal) ? "failed" : "retry";
};

/**
 * Delivers one accepted message: the opening message opens the Thread, and
 * every other one is posted into it once the Thread is open. Safe to run
 * twice at once: the Thread's id is fixed and each post carries its key.
 * Answers how it ended; a message left `accepted` is tried again later.
 */
export const deliverConversationMessage = async (
  handles: DeliveryHandles,
  pluginId: string,
  key: string,
  now = Date.now(),
  depth = 0,
): Promise<Delivery | "skipped"> => {
  const { db } = handles;
  const row = await db
    .prepare(
      `SELECT m.thread_id, m.sender_user_id, m.text, m.state, m.attempts,
              b.owner_user_id, b.first_key, b.project_id, b.kind,
              b.shared_workspace_id
         FROM channel_inbox AS m
         JOIN channel_thread AS b
           ON b.plugin_id = m.plugin_id AND b.thread_id = m.thread_id
        WHERE m.plugin_id = ?1 AND m.key = ?2`,
    )
    .bind(pluginId, key)
    .first<PendingRow>();
  if (row === null || row.state !== "accepted" || row.text === null)
    return "skipped";
  // Counted, and put off, before it runs: an attempt that throws or whose
  // isolate dies waits its turn like one that could not deliver.
  await postpone(db, pluginId, key, now, row.attempts + 1);
  let outcome: Delivery;
  if (key === row.first_key)
    outcome = await openThread(handles, pluginId, row, row.text);
  else {
    // A later message waits for the one that opens and shares the Thread,
    // so whoever the share lets in is let in when it posts.
    const opener = async () =>
      (await storedMessage(db, pluginId, row.first_key))?.state;
    if ((await opener()) === "accepted" && depth === 0)
      await deliverConversationMessage(
        handles,
        pluginId,
        row.first_key,
        now,
        1,
      );
    outcome =
      (await opener()) === "accepted"
        ? "retry"
        : (await threadState(db, row.thread_id)) !== null
          ? // Threads.post authorizes the sender as dx does: a refusal now
            // is final.
            await postMessage(handles, pluginId, key, row, row.text)
          : // The opening message is done with and opened nothing: the
            // Thread never will.
            "failed";
  }
  if (outcome !== "retry")
    await db
      .prepare(
        `UPDATE channel_inbox SET state = ?3, text = NULL
          WHERE plugin_id = ?1 AND key = ?2 AND state = 'accepted'`,
      )
      .bind(pluginId, key, outcome)
      .run();
  return outcome;
};

/** Counts an attempt and sets when the cron tries the message next. */
const postpone = (
  db: D1Database,
  pluginId: string,
  key: string,
  now: number,
  attempts: number,
) =>
  db
    .prepare(
      `UPDATE channel_inbox SET attempts = ?3, next_attempt_at = ?4
        WHERE plugin_id = ?1 AND key = ?2 AND state = 'accepted'`,
    )
    .bind(pluginId, key, attempts, nextAttemptAt(now, attempts))
    .run();

/** How long dx keeps trying to deliver a message. */
const GIVE_UP_AFTER_MS = 3_600_000;
/** How long a finished message's key is kept, so a late retry repeats. */
const KEEP_KEYS_MS = 7 * 24 * 3_600_000;
/** Messages one cron run delivers. */
const SWEEP_BATCH = 50;

/**
 * The cron's sweep: gives up on messages it could not deliver within an
 * hour, forgets finished ones after 7 days, and delivers the accepted ones
 * whose next attempt is due: a minute after they arrived, when their own
 * delivery never ran or did not finish, then later after each failed
 * attempt, so the ones that keep failing do not hold back the rest.
 */
export const sweepConversationMessages = async (
  handles: DeliveryHandles,
  now = Date.now(),
) => {
  const { db } = handles;
  const before = (ms: number) => new Date(now - ms).toISOString();
  const [failed] = await db.batch([
    db
      .prepare(
        `UPDATE channel_inbox SET state = 'failed', text = NULL
          WHERE state = 'accepted' AND received_at < ?1`,
      )
      .bind(before(GIVE_UP_AFTER_MS)),
    db
      .prepare(
        `DELETE FROM channel_inbox
          WHERE (plugin_id, key) IN
                (SELECT plugin_id, key FROM channel_inbox
                  WHERE state IN ('delivered', 'failed')
                    AND received_at < ?1 LIMIT 5000)`,
      )
      .bind(before(KEEP_KEYS_MS)),
  ]);
  if ((failed?.meta.changes ?? 0) > 0)
    conversationLogger.warn("Conversation messages were not delivered.", {
      event: "conversation_messages_failed",
      failed: failed?.meta.changes,
    });
  const due = (
    await db
      .prepare(
        `SELECT plugin_id, key FROM channel_inbox
          WHERE state = 'accepted' AND next_attempt_at <= ?1
          ORDER BY next_attempt_at LIMIT ?2`,
      )
      .bind(new Date(now).toISOString(), SWEEP_BATCH)
      .all<{ plugin_id: string; key: string }>()
  ).results;
  let delivered = 0;
  for (const { plugin_id, key } of due)
    if (
      (await deliverConversationMessage(handles, plugin_id, key, now).catch(
        () => "retry" as const,
      )) === "delivered"
    )
      delivered += 1;
  return { due: due.length, delivered };
};
