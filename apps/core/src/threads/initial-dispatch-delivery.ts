import {
  ABSENT_CONVERSATION_REQUEST_HEADER,
  ABSENT_CONVERSATION_RESPONSE_HEADER,
} from "@dx/api";
import type { ThreadId } from "@dx/domain";
import { dispatch, getAgentInstance } from "@flue/runtime";
import type { Hono, MiddlewareHandler } from "hono";
import { DxAgent } from "../agents/dx-agent.js";
import { linkMessageAttachments } from "../attachments/message.js";
import type { AppEnv, Bindings } from "../http/types.js";
import { threadPersistenceLogger } from "../logging.js";
import { publishRealtimeInvalidation } from "../realtime/publication.js";
import { recordAdmittedThreadSubmission } from "./activity.js";
import {
  deliverInitialDispatch,
  type InitialDispatchOutcome,
  type PendingInitialDispatch,
  readPendingInitialDispatch,
  sweepInitialDispatches,
} from "./initial-dispatch.js";

/** Delivery of stored first messages to DxAgent; see `initial-dispatch.ts`. */
const initialDispatchDelivery = (bindings: Bindings) => {
  const db = bindings.DB as D1Database;
  return {
    db,
    dispatch: (request: Parameters<typeof dispatch>[1]) =>
      dispatch(DxAgent, request),
    linkAttachments: (pending: {
      readonly threadId: ThreadId;
      readonly senderUserId: string;
      readonly attachmentIds: ReadonlyArray<string>;
    }) =>
      linkMessageAttachments(db, {
        threadId: pending.threadId,
        senderUserId: pending.senderUserId,
        rows: pending.attachmentIds.map((id) => ({ id })),
      }),
    invalidate: (threadId: ThreadId) =>
      publishRealtimeInvalidation(bindings, threadId, "thread.invalidated"),
    recordAdmission: (
      admitted: Parameters<typeof recordAdmittedThreadSubmission>[1],
    ) => recordAdmittedThreadSubmission(bindings, admitted),
  };
};

/**
 * The cron's pass over first messages no request finished delivering.
 */
export const sweepPendingInitialDispatches = (
  bindings: Bindings,
  now: number,
) => sweepInitialDispatches(initialDispatchDelivery(bindings), now);

/**
 * A send that would create the Thread's agent (`uid: null`) while the
 * Thread's first message is still on its way delivers that message first,
 * so the first message stays first; one that failed to start is dropped,
 * since the person sent this message instead of pressing Retry. Only
 * creating sends read the row: a client that knows the agent exists
 * conditions on its uid, and a send with neither a uid nor creation data
 * cannot create the agent.
 */
export const deliverFirstMessageBeforeCreatingSend: MiddlewareHandler<
  AppEnv
> = async (context, next) => {
  if (context.req.method !== "POST") return next();
  const body = (await context.req.raw
    .clone()
    .json()
    .catch(() => undefined)) as { readonly uid?: unknown } | undefined;
  if (body?.uid !== null) return next();
  // Best effort: a failure here never refuses the send itself.
  try {
    const delivery = initialDispatchDelivery(context.env);
    const threadId = context.req.param("threadId") as ThreadId;
    const [pending] = await Promise.all([
      readPendingInitialDispatch(delivery.db, threadId).catch(() => undefined),
      // A message sent instead of Retry replaces a first message that
      // failed.
      delivery.db
        .prepare(
          "DELETE FROM thread_initial_dispatch WHERE thread_id = ? AND state = 'failed'",
        )
        .bind(threadId)
        .run()
        .catch(() => undefined),
    ]);
    if (pending !== undefined)
      await deliverInitialDispatch(
        { ...delivery, retryDelaysMs: [250] },
        pending,
      ).catch(() => undefined);
  } catch {
    // The send goes on; the sweep still delivers a pending first message.
  }
  return next();
};

/** What answers a read of the Thread's agent: Flue's router. */
type AgentReader = Pick<Hono<AppEnv>, "fetch">;

/** The Thread's first message: on its way, failed, or gone (delivered). */
const firstMessageState = async (db: D1Database, threadId: ThreadId) =>
  (
    await db
      .prepare("SELECT state FROM thread_initial_dispatch WHERE thread_id = ?")
      .bind(threadId)
      .first<{ state: "pending" | "failed" }>()
  )?.state;

/** Flue holds an agent for the Thread: its first message was admitted. */
const agentExists = async (threadId: ThreadId) =>
  (await getAgentInstance(DxAgent, threadId)) !== null;

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A read of a new Thread's agent while its first message is still on its
 * way (#1626). Creation answers before the agent holds the message, so Flue
 * would answer the page's first history read with a 404 that the browser
 * logs: before the agent admits the first message, and for a moment after,
 * until the conversation is readable. When Flue answers a read 404 while
 * the Thread's first message is pending, or while its agent exists but its
 * conversation is not readable yet, the read waits: it asks Flue again
 * every `pollMs` and answers with Flue's real answer. Once waiting, it
 * waits until Flue answers, the first message is marked failed, or `waitMs`
 * passes: the delivery deleting the row means the message was admitted, so
 * the conversation is about to be readable (#1626, seen on staging). The
 * read delivers nothing: whoever reads, viewers included, starts no run.
 * Only a 404 looks further, so other reads cost nothing. A Thread with
 * neither (made without a first message, or whose first message failed)
 * gets Flue's 404 at once.
 */
export const answerReadsWhileFirstMessagePending =
  (
    flue: AgentReader,
    {
      pollMs = 250,
      waitMs = 15_000,
      agentStarted = agentExists,
    }: {
      pollMs?: number;
      waitMs?: number;
      /** Whether Flue holds an agent for the Thread. */
      agentStarted?: (threadId: ThreadId) => Promise<boolean>;
    } = {},
  ): MiddlewareHandler<AppEnv> =>
  async (context, next) => {
    // Read before `next()`: afterwards Hono resolves params against Flue's
    // own route, which names the Thread `:id`, so `threadId` is gone.
    const threadId = context.req.param("threadId") as ThreadId | undefined;
    await next();
    if (context.req.method !== "GET" || context.res.status !== 404) return;
    if (threadId === undefined) return;
    const startedAt = Date.now();
    let state: "pending" | "failed" | undefined;
    let agent: boolean | "error" | undefined;
    let attempts = 0;
    // One line per read Flue answered 404, so a read that still ends 404 says why.
    const report = (outcome: string, cause?: unknown) =>
      threadPersistenceLogger.info("A new Thread's agent read waited.", {
        event: "agent_read_first_message_wait",
        threadId,
        outcome,
        state: state ?? "none",
        agent: agent === undefined ? "unchecked" : String(agent),
        attempts,
        waitedMs: Date.now() - startedAt,
        ...(cause === undefined
          ? {}
          : {
              code: cause instanceof Error ? cause.name : "UNKNOWN",
              detail: cause instanceof Error ? cause.message.slice(0, 200) : "",
            }),
      });
    try {
      const db = context.env.DB as D1Database;
      state = await firstMessageState(db, threadId);
      // An agent that exists waits only on the conversation read itself
      // (history or live, both at the Thread's own path): any other 404 on
      // an established Thread, such as a missing attachment, is final
      // (#2398).
      const conversationRead = context.req.path.endsWith(`/${threadId}`);
      if (state === undefined && conversationRead)
        agent = await agentStarted(threadId).catch(() => "error" as const);
      // A failed lookup is not a reason to wait.
      const waiting = state === "pending" || agent === true;
      if (!waiting) {
        // No conversation and none on its way, as a new Space before anyone
        // writes: the page that asks hears so without an error status.
        if (
          state === undefined &&
          agent === false &&
          context.req.query("view") === "history" &&
          conversationRead &&
          context.req.header(ABSENT_CONVERSATION_REQUEST_HEADER) !== undefined
        ) {
          context.res = undefined;
          context.res = new Response(null, {
            status: 204,
            headers: {
              [ABSENT_CONVERSATION_RESPONSE_HEADER]: "absent",
              "cache-control": "no-store",
            },
          });
          return report("absent");
        }
        return report("not-waiting");
      }
      // The same read again: Flue's router serves its own paths from the
      // Thread ID on.
      const url = new URL(context.req.url);
      url.pathname = context.req.path.slice(
        context.req.path.indexOf(`/${threadId}`),
      );
      const executionContext = (() => {
        try {
          return context.executionCtx;
        } catch {
          return undefined;
        }
      })();
      const read = () =>
        flue.fetch(
          new Request(url, context.req.raw),
          context.env,
          executionContext,
        );
      const deadline = Date.now() + waitMs;
      for (attempts = 1; Date.now() < deadline; attempts++) {
        if (context.req.raw.signal.aborted) return report("aborted");
        await pause(pollMs);
        const answer = await read();
        if (answer.status !== 404) {
          context.res = undefined;
          context.res = answer;
          return report(`answered-${answer.status}`);
        }
        await answer.body?.cancel().catch(() => undefined);
        // About once a second: a message that failed stops the wait. One
        // delivered (row gone) or still on its way keeps it.
        if (
          attempts % Math.max(1, Math.round(1_000 / pollMs)) === 0 &&
          (await firstMessageState(db, threadId).catch(() => undefined)) ===
            "failed"
        )
          return report("failed");
      }
      report("timed-out");
    } catch (cause) {
      // Flue's answer stands; the page reads again.
      report("error", cause);
    }
  };

/**
 * A send that cannot create the Thread's agent (no `uid`, no creation data)
 * while the Thread's first message is still on its way. Core's own senders
 * (a plugin's `threads.post`, mail, automations, Spaces, another Thread)
 * send this way, and a Thread opened a moment before has no agent yet, so
 * Flue refuses the send as `invalid_request`: it would create the agent
 * without its creation data. When Flue refuses such a send this way, the
 * Thread's pending first message is delivered (it stays first), and the
 * send goes to Flue once more. Flue admitted nothing the first time, and the
 * send keeps its idempotency key. A send Flue admits costs nothing here; a
 * first message that failed to start keeps the refusal.
 */
export const answerSendsWhileFirstMessagePending =
  (
    flue: AgentReader,
    {
      deliver = async (bindings: Bindings, pending: PendingInitialDispatch) =>
        deliverInitialDispatch(
          { ...initialDispatchDelivery(bindings), retryDelaysMs: [250, 1_000] },
          pending,
        ),
    }: {
      /** Delivers the Thread's pending first message to its agent. */
      deliver?: (
        bindings: Bindings,
        pending: PendingInitialDispatch,
      ) => Promise<InitialDispatchOutcome>;
    } = {},
  ): MiddlewareHandler<AppEnv> =>
  async (context, next) => {
    // Read before `next()`: afterwards the params belong to Flue's route.
    const threadId = context.req.param("threadId") as ThreadId | undefined;
    if (context.req.method !== "POST" || threadId === undefined) return next();
    // The body as admission rewrote it, kept to send again.
    const sent = await context.req.raw.clone().text();
    await next();
    if (context.res.status !== 400) return;
    let delivered: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(sent);
      delivered =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : undefined;
    } catch {
      return;
    }
    if (
      delivered === undefined ||
      "uid" in delivered ||
      "initialData" in delivered ||
      (delivered.kind !== "user" && delivered.kind !== "chat")
    )
      return;
    const refusal = (await context.res
      .clone()
      .json()
      .catch(() => undefined)) as
      | { readonly error?: { readonly type?: unknown } }
      | undefined;
    if (refusal?.error?.type !== "invalid_request") return;
    const db = context.env.DB as D1Database;
    const report = (outcome: string, cause?: unknown) =>
      threadPersistenceLogger.info(
        "A send waited for a new Thread's first message.",
        {
          event: "agent_send_first_message_wait",
          threadId,
          outcome,
          ...(cause === undefined
            ? {}
            : { code: cause instanceof Error ? cause.name : "UNKNOWN" }),
        },
      );
    try {
      const state = await firstMessageState(db, threadId);
      // Not a new Thread's first message: Flue's refusal stands.
      if (state === "failed") return report("first-message-failed");
      if (state === "pending") {
        const pending = await readPendingInitialDispatch(db, threadId);
        if (pending !== undefined) {
          const outcome = await deliver(context.env, pending);
          if (outcome.kind !== "admitted")
            return report(`first-message-${outcome.kind}`);
        }
      }
      // Pending and now delivered, or delivered by the creating request
      // since Flue answered: the agent exists, so the send goes again.
      const url = new URL(context.req.url);
      url.pathname = `/${threadId}`;
      const executionContext = (() => {
        try {
          return context.executionCtx;
        } catch {
          return undefined;
        }
      })();
      const answer = await flue.fetch(
        new Request(url, {
          method: "POST",
          headers: context.req.raw.headers,
          body: sent,
        }),
        context.env,
        executionContext,
      );
      context.res = undefined;
      context.res = answer;
      report(`answered-${answer.status}`);
    } catch (cause) {
      // Flue's refusal stands.
      report("error", cause);
    }
  };

/**
 * Delivers the Thread's first message when it is still on its way, so a
 * message sent next lands after it. `none` when there is nothing pending
 * (delivered already, or the Thread had none); `failed` when the first
 * message failed to start, now or before.
 */
export const deliverPendingFirstMessage = async (
  bindings: Bindings,
  threadId: ThreadId,
): Promise<"none" | "admitted" | "pending" | "failed"> => {
  const db = bindings.DB as D1Database;
  const state = await firstMessageState(db, threadId);
  if (state === undefined) return "none";
  if (state === "failed") return "failed";
  const pending = await readPendingInitialDispatch(db, threadId);
  // Delivered since the state was read.
  if (pending === undefined) return "none";
  // One attempt: a sender retries its own message, and every attempt
  // counts toward the few the first message gets before it fails.
  const outcome = await deliverInitialDispatch(
    initialDispatchDelivery(bindings),
    pending,
  );
  return outcome.kind;
};

/**
 * Whether a conversation read that found nothing should wait for the
 * Thread's first message (#1626): it is still on its way, or its agent
 * exists and the conversation is about to be readable. `failed` stops the
 * wait; a lookup that fails is not a reason to wait. The agent route's reads
 * and `Threads.read` both ask this.
 */
export const conversationOnItsWay = async (
  db: D1Database,
  threadId: ThreadId,
  agentStarted: (threadId: ThreadId) => Promise<boolean> = agentExists,
): Promise<boolean> => {
  const state = await firstMessageState(db, threadId);
  if (state !== undefined) return state === "pending";
  return agentStarted(threadId).catch(() => false);
};

/** The Thread's first message failed to start. */
export const firstMessageFailed = async (db: D1Database, threadId: ThreadId) =>
  (await firstMessageState(db, threadId).catch(() => undefined)) === "failed";
