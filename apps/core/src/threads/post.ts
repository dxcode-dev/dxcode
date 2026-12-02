import { type Principal, ThreadId } from "@dx/domain";
import { Effect, Option, Schema } from "effect";
import { authorizeThreadRequest } from "../auth/authorize-thread.js";
import type { Bindings } from "../http/types.js";
import { isSpaceThread, spacesEnabled } from "../spaces/availability.js";
import { isDeletedThread } from "../thread-deletion/tombstone.js";
import {
  admitThreadMessage,
  type MessageAttribution,
  type WaitUntil,
} from "../thread-sharing/admission.js";
import {
  conversationOnItsWay,
  deliverPendingFirstMessage,
  firstMessageFailed,
  settleFirstMessageBeforeCreatingSend,
} from "./initial-dispatch-delivery.js";

/**
 * Posting into a Thread and reading it, as functions (wiki/plugin-api-design.md,
 * step 2): what `/v1/agents/dx/:threadId` does for a send or a history read,
 * without a route. Each call authorizes its actor as the route does (a Space
 * is not found while Spaces are off; a viewer may read but not post; an
 * archived Thread takes no message), admits a message with
 * `admitThreadMessage`, and reaches the Thread's agent through Flue's router.
 *
 * The actor and the attribution come from authorization and server state,
 * never from what a request or a plugin sent.
 */

let agentRouteModule: Promise<typeof import("../agents/routes.js")> | undefined;

/**
 * Flue's router, imported once and lazily: it imports DxAgent, whose tools
 * call these. Concurrent first calls share the one import.
 */
const agentRoutes = () => {
  agentRouteModule ??= import("../agents/routes.js");
  return agentRouteModule;
};

export {
  THREAD_POST_REFUSALS,
  type ThreadPostRefusal,
} from "./post-refusals.js";

import type { ThreadPostRefusal } from "./post-refusals.js";

export interface ThreadPostInput {
  /** Who posts, as authorization found them: a person, or a plugin's owner. */
  readonly actor: Principal;
  readonly threadId: string;
  readonly text: string;
  /**
   * Names this delivery: the same key again converges on the first. Every
   * Core caller names it; a person's send may leave it out.
   */
  readonly key?: string;
  readonly attribution?: MessageAttribution;
  /**
   * Creates the Thread's agent when it has none, such as a Space's whose
   * agent starts with its first post: Flue's instance creation data. A
   * post by anyone but the owner carries the owner's own initialization
   * instead, which admission reads.
   */
  readonly initialData?: unknown;
  /** Images that travel with the message, as Flue's message attachments. */
  readonly images?: ReadonlyArray<unknown>;
  /**
   * Which incarnation of the Thread's agent the post is for, as Flue's send
   * condition: a uid continues only that incarnation; `null` creates the
   * agent only when it has none, as a browser's first send does with
   * `initialData`. Such a creating send replaces a first message that
   * failed to start, and does not wait for one still on its way.
   */
  readonly uid?: string | null;
}

export interface ThreadPostRun {
  readonly env: Bindings;
  /** Keeps follow-up work running after the answer. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /** Where links to the message's files point. */
  readonly origin?: string;
}

/** Flue's own answer, as its router gave it. */
export interface FlueAnswer {
  readonly status: number;
  readonly body: unknown;
  /** The stream coordinates of an admission: `Location`, `Stream-Next-Offset`. */
  readonly headers: Readonly<Record<string, string>>;
}

export type ThreadPosted =
  | {
      readonly ok: true;
      readonly submissionId: string;
      readonly deduplicated: boolean;
      /** Recorded as chat, with no model call. */
      readonly chat: boolean;
      /** Flue's 202, for a caller that answers with it, such as the web send. */
      readonly flue: FlueAnswer;
    }
  | {
      readonly ok: false;
      readonly refusal: ThreadPostRefusal;
      readonly message: string;
      /** Flue's refusal, when Flue refused it. */
      readonly flue?: FlueAnswer;
    };

/** Flue's answer as data: its status, its JSON body, and its stream headers. */
const flueAnswer = async (response: Response): Promise<FlueAnswer> => {
  const headers: Record<string, string> = {};
  for (const name of ["Location", "Stream-Next-Offset"]) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return {
    status: response.status,
    body: await response
      .clone()
      .json()
      .catch(() => undefined),
    headers,
  };
};

interface Reach {
  readonly threadId: ThreadId;
  readonly access: "owner" | "contribute" | "view";
  readonly ownerUserId: string;
  readonly archived: boolean;
  readonly space: boolean;
  readonly snoozed: boolean;
}

/**
 * The Thread as this actor may reach it; `deleted` when it was the
 * actor's own Thread and is deleted; undefined otherwise.
 */
const reach = async (
  env: Bindings,
  actor: Principal,
  rawThreadId: string,
): Promise<Reach | "deleted" | undefined> => {
  const threadId = Option.getOrUndefined(
    Schema.decodeUnknownOption(ThreadId)(rawThreadId),
  );
  if (threadId === undefined || env.DB === undefined) return undefined;
  if (!spacesEnabled(env) && (await isSpaceThread(env.DB, threadId)))
    return undefined;
  const found = await Effect.runPromise(
    authorizeThreadRequest(threadId, actor, env.DB),
  );
  if (!found.authorized)
    return (await isDeletedThread(env.DB, threadId, actor.userId))
      ? "deleted"
      : undefined;
  return {
    threadId,
    access: found.access ?? "owner",
    ownerUserId: found.ownerUserId ?? actor.userId,
    archived: found.lifecycleState === "archived",
    space: found.space === true,
    snoozed: found.snoozed === true,
  };
};

const refuse = (refusal: ThreadPostRefusal, message: string): ThreadPosted => ({
  ok: false,
  refusal,
  message,
});

/** Flue's refusal as one line: its message, then why. */
const flueMessage = async (response: Response) => {
  const payload = (await response
    .clone()
    .json()
    .catch(() => undefined)) as
    | { readonly error?: { readonly message?: unknown; details?: unknown } }
    | undefined;
  const parts = [payload?.error?.message, payload?.error?.details].filter(
    (part): part is string => typeof part === "string" && part !== "",
  );
  return parts.length === 0
    ? `The Thread's agent answered ${response.status}.`
    : parts.join(" ");
};

/** What reaches the agent: a user message, or a resume of its failed turn. */
type Delivery =
  | {
      readonly kind: "user";
      readonly text: string;
      readonly initialData?: unknown;
      readonly images?: ReadonlyArray<unknown>;
    }
  | { readonly kind: "resume" };

/**
 * Delivers to a Thread's agent as `actor`: authorizes, delivers a pending
 * first message first, admits, and sends through Flue's router.
 */
const deliver = async (
  input: {
    readonly actor: Principal;
    readonly threadId: string;
    /** Absent, Flue admits the delivery unkeyed. */
    readonly key?: string;
    readonly attribution?: MessageAttribution;
    readonly uid?: string | null;
  },
  delivery: Delivery,
  run: ThreadPostRun,
): Promise<ThreadPosted> => {
  const { env } = run;
  const thread = await reach(env, input.actor, input.threadId);
  if (thread === "deleted")
    return refuse("thread_deleted", "This Thread was deleted.");
  if (thread === undefined)
    return refuse("thread_not_found", "Thread not found.");
  if (thread.access === "view")
    return refuse(
      "read_only",
      "This Thread is shared for viewing only, so nothing can be posted in it.",
    );
  if (thread.archived)
    return refuse(
      "thread_archived",
      "Thread is archived. Unarchive it before continuing.",
    );
  // The first message goes first, before admission records anything
  // (such as a Space post) for this one. A send that would create the
  // agent replaces a first message that failed (the person sent this
  // instead of Retry), and goes on whatever became of one on its way.
  if (input.uid === null)
    await settleFirstMessageBeforeCreatingSend(env, thread.threadId);
  const first =
    input.uid === null
      ? "none"
      : await deliverPendingFirstMessage(env, thread.threadId);
  if (first === "pending")
    return refuse(
      "unavailable",
      "The Thread's first message has not reached its agent yet; try again shortly.",
    );
  if (first === "failed")
    return refuse(
      "first_message_failed",
      "The Thread's first message did not start, so it takes no other message until it is retried.",
    );
  const executionCtx =
    run.waitUntil === undefined
      ? undefined
      : (): WaitUntil => ({
          waitUntil: run.waitUntil as WaitUntil["waitUntil"],
        });
  const delivered =
    delivery.kind === "user"
      ? {
          kind: "user",
          body: delivery.text,
          ...(input.key === undefined ? {} : { idempotencyKey: input.key }),
          ...(input.uid === undefined ? {} : { uid: input.uid }),
          ...(delivery.initialData === undefined
            ? {}
            : { initialData: delivery.initialData }),
          ...(delivery.images === undefined || delivery.images.length === 0
            ? {}
            : { attachments: delivery.images }),
        }
      : {
          kind: "resume",
          ...(input.key === undefined ? {} : { idempotencyKey: input.key }),
          ...(input.uid === undefined ? {} : { uid: input.uid }),
        };
  const admission = await admitThreadMessage({
    env,
    threadId: thread.threadId,
    actor: input.actor,
    access: thread.access,
    ownerUserId: thread.ownerUserId,
    threadKind: thread.space ? "space" : "thread",
    snoozed: thread.snoozed,
    attribution: input.attribution ?? {},
    delivered,
    requestUrl: `${run.origin ?? "http://localhost"}/v1/agents/dx/${thread.threadId}`,
    ...(executionCtx === undefined ? {} : { executionCtx }),
  });
  if (admission.kind === "rejected")
    return refuse("rejected", admission.message);
  // A user message is admitted with its body; a resume carries none.
  if (
    admission.kind === "pass" ||
    (delivery.kind === "user" && admission.body === undefined)
  )
    return refuse("unavailable", "dx's database is unavailable.");
  const { sendThreadAgent } = await agentRoutes();
  const response = await sendThreadAgent(
    thread.threadId,
    admission.body ?? delivered,
    env,
    run.waitUntil === undefined
      ? undefined
      : ({
          waitUntil: run.waitUntil,
          passThroughOnException: () => undefined,
          props: {},
        } as unknown as ExecutionContext),
    run.origin,
  );
  await admission.after(response);
  const answer = await flueAnswer(response);
  const receipt = answer.body as
    | { readonly submissionId?: unknown; readonly deduplicated?: unknown }
    | undefined;
  if (response.status !== 202 || typeof receipt?.submissionId !== "string")
    return {
      ...refuse(
        response.status === 400 ? "rejected" : "unavailable",
        await flueMessage(response),
      ),
      flue: answer,
    } as ThreadPosted;
  return {
    ok: true,
    submissionId: receipt.submissionId,
    deduplicated: receipt.deduplicated === true,
    chat: admission.chat === true,
    flue: answer,
  };
};

/**
 * Posts a message into a Thread: it wakes the agent, or joins its running
 * turn; with `attribution.plugin.note` it is a note, recorded without a
 * model call. A Thread whose first message is still on its way gets that
 * message first, so this one never lands before it.
 */
const postThread = (input: ThreadPostInput, run: ThreadPostRun) =>
  deliver(
    input,
    {
      kind: "user",
      text: input.text,
      ...(input.initialData === undefined
        ? {}
        : { initialData: input.initialData }),
      ...(input.images === undefined ? {} : { images: input.images }),
    },
    run,
  );

export interface ThreadResumeInput {
  /** Who resumes it, as authorization found them. */
  readonly actor: Principal;
  readonly threadId: string;
  /** Names what is retried: the same key again converges on the first. */
  readonly key?: string;
  readonly attribution?: MessageAttribution;
  /** The incarnation it resumes, as Flue's send condition. */
  readonly uid?: string;
}

/**
 * Runs a Thread's failed turn again, as its owner's Retry does: the history
 * it has, with nothing added. Authorized and admitted as a post is.
 */
const resumeThread = (input: ThreadResumeInput, run: ThreadPostRun) =>
  deliver(input, { kind: "resume" }, run);

export type ThreadRead =
  | { readonly kind: "history"; readonly payload: Record<string, unknown> }
  /** The Thread has no conversation yet. */
  | { readonly kind: "empty" }
  /** Flue is busy; read again shortly. */
  | { readonly kind: "busy" }
  | { readonly kind: "not_found" }
  | { readonly kind: "unavailable"; readonly status: number };

export interface ThreadReadInput {
  readonly actor: Principal;
  readonly threadId: string;
  /** Only the latest prompts and their responses; all when omitted. */
  readonly promptLimit?: number;
  /** Adds these submissions' settlements to a limited page. */
  readonly settlementIds?: ReadonlyArray<string>;
  /** At most this many bytes of messages; older ones page back. */
  readonly maxBytes?: number;
  /** The page before this cursor, from an earlier page's `before`. */
  readonly before?: string;
}

/** How long a read waits for a new Thread's first message to be readable. */
const FIRST_MESSAGE_WAIT_MS = 15_000;
const FIRST_MESSAGE_POLL_MS = 250;

/**
 * Reads a Thread's history page, as the actor may: a viewer reads too. A
 * new Thread whose first message is still on its way is read once the
 * agent has it, at most `FIRST_MESSAGE_WAIT_MS` later; the read delivers
 * nothing itself.
 */
const readThread = async (
  input: ThreadReadInput,
  run: { readonly env: Bindings },
): Promise<ThreadRead> => {
  const { env } = run;
  const thread = await reach(env, input.actor, input.threadId);
  if (thread === undefined || thread === "deleted")
    return { kind: "not_found" };
  const search = `?view=history${
    input.promptLimit === undefined ? "" : `&promptLimit=${input.promptLimit}`
  }${input.maxBytes === undefined ? "" : `&maxBytes=${input.maxBytes}`}${
    input.before === undefined
      ? ""
      : `&before=${encodeURIComponent(input.before)}`
  }${
    input.settlementIds === undefined
      ? ""
      : `&settlementIds=${encodeURIComponent(JSON.stringify(input.settlementIds))}`
  }`;
  const { readThreadAgent } = await agentRoutes();
  let response = await readThreadAgent(thread.threadId, search, env);
  // Nothing yet: wait only while the first message is on its way or the
  // agent's conversation is about to be readable, as the route's reads do.
  const db = env.DB as D1Database;
  if (
    response.status === 404 &&
    (await conversationOnItsWay(db, thread.threadId))
  ) {
    const deadline = Date.now() + FIRST_MESSAGE_WAIT_MS;
    for (let attempt = 1; response.status === 404; attempt++) {
      if (Date.now() >= deadline) break;
      await response.body?.cancel();
      await new Promise((resolve) =>
        setTimeout(resolve, FIRST_MESSAGE_POLL_MS),
      );
      response = await readThreadAgent(thread.threadId, search, env);
      // About once a second: a first message that failed stops the wait.
      if (
        response.status === 404 &&
        attempt % 4 === 0 &&
        (await firstMessageFailed(db, thread.threadId))
      )
        break;
    }
  }
  if (response.status === 404) return { kind: "empty" };
  if (response.status === 503) return { kind: "busy" };
  const payload = (await response.json().catch(() => undefined)) as
    | Record<string, unknown>
    | undefined;
  if (!response.ok || payload === undefined)
    return { kind: "unavailable", status: response.status };
  return { kind: "history", payload };
};

export { postThread, readThread, resumeThread };
