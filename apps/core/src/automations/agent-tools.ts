import type { ThreadId, UserId } from "@dx/domain";
import { defineTool, type ToolDefinition } from "@flue/runtime";
import * as v from "valibot";
import { publishNotification } from "../notifications/notifications.js";
import {
  issueToolProviders,
  type SourceControlShape,
  type SourceThread,
} from "../source-control/source-control.js";
import { responseActor } from "../spaces/agent/response-actor.js";
import {
  NO_RESPONSE_AUTHORS,
  type ResponseAuthors,
} from "../spaces/agent/response-authors.js";
import {
  agentModeSelection,
  sha256Hex,
  type ThreadToolsContext,
  toolThreads,
} from "../threads/agent-tools.js";
import {
  type CallingThread,
  othersCanWrite,
  readCallingThread,
} from "../threads/calling-thread.js";
import { sourceThreadOf, type ThreadsLayer } from "../threads/threads.js";
import {
  type AutomationChange,
  confirmByOwner,
  noInstructionsOfItsOwn,
} from "./owner-confirm.js";
import {
  createProviderTools,
  description,
  subscribeToolName,
  text,
} from "./provider-tools.js";
import { RecurrenceInvalid } from "./recurrence.js";
import {
  deleteSchedule,
  patchSchedule,
  readSchedule,
  scheduleView,
  writeSchedule,
} from "./schedules.js";

/** What every tool of `createAutomationTools` shares. */
export interface AutomationToolScope {
  readonly callingThreadId: string;
  readonly getContext: () => ThreadToolsContext;
  /** Reads the calling Thread's owner in `context`. */
  readonly readOwner: (context: ThreadToolsContext) => Promise<CallingThread>;
  /**
   * The calling Thread's owner and Project as source control takes them,
   * kept in the isolate once read (`sourceThreadOf`).
   */
  readonly sourceThread: (
    context: ThreadToolsContext,
  ) => Promise<SourceThread | undefined>;
  /** The calling Thread's owner, with the context it was read in. */
  readonly withOwner: <T>(
    use: (context: ThreadToolsContext, owner: CallingThread) => Promise<T>,
  ) => Promise<T>;
  /** A Thread the caller may manage: the owner's own, still there. */
  readonly targetThread: (
    context: ThreadToolsContext,
    owner: CallingThread,
    threadId: string | undefined,
  ) => Promise<string>;
  /**
   * Who a create, change, or delete records as having set it up: the
   * member the response acts for, or null for the owner. Where others can
   * write in the Thread (`othersCanWrite`) and no person asked (an
   * automation's wake, the owner's own included, or a response that acts
   * for nobody), a change that makes something with instructions of its own
   * first waits on the owner's card (`confirmByOwner`); a declined or
   * unanswered card throws, and nothing changes. Stopping never waits, nor
   * does a change with no instructions of its own (`noInstructionsOfItsOwn`).
   * The card shows `change.fields`, each value in full (#3144).
   */
  readonly creator: (
    context: ThreadToolsContext,
    owner: CallingThread,
    change: AutomationChange,
  ) => Promise<string | null>;
  /** Throws with the accepted modes when the mode is unknown. */
  readonly checkAgentMode: (
    owner: CallingThread,
    agentMode: string | null | undefined,
  ) => void;
  /** The Threads service the tools' work runs with. */
  readonly threads: (context: ThreadToolsContext) => ThreadsLayer;
  /** The source control the agent's Durable Object built; absent, it throws. */
  readonly sourceControl: (context: ThreadToolsContext) => SourceControlShape;
}

/** notify_user sends at most this many per Thread per hour. */
export const NOTIFY_PER_HOUR = 10;
/** A tool call id a notification can link to: `?message=call:<id>`. */
const TOOL_CALL_LINK = /^[\w.-]{1,160}$/;

/**
 * What set_schedule says to use instead of polling a provider: each
 * provider's subscribe tool. Example: "For a GitHub CI result, PR comments,
 * or new issues, use create_github_subscription instead of polling."
 */
const instead = issueToolProviders.map(
  (provider) =>
    `For a ${provider.displayName} CI result, PR comments, or new issues, use ${subscribeToolName(provider)} instead of polling.`,
);

const threadInput = v.optional(
  text(
    128,
    "Another of the owner's Thread IDs to act on instead of this Thread. Use only when the user explicitly asks to manage that Thread's schedule in this request.",
  ),
);

/**
 * Tools for work after the turn: one schedule per Thread, each provider's
 * event subscriptions and issue links (`provider-tools.ts`), and push
 * notifications to the owner. Every call acts as
 * the calling Thread's owner and reaches only that owner's Threads (only
 * the shared family, while the calling Thread is shared). The sweep in
 * `sweep.ts` carries them out. A schedule or subscription a Contribute
 * member's message sets up records that member, and pauses once their
 * access ends (creator.ts).
 */
export const createAutomationTools = (
  callingThreadId: string,
  getContext: () => ThreadToolsContext,
  submissionId?: string,
  /**
   * Everyone whose words this response read (`useResponseRequesters`).
   */
  responseRequesters: ResponseAuthors = NO_RESPONSE_AUTHORS,
): ToolDefinition[] => {
  const creator = async (
    context: ThreadToolsContext,
    owner: CallingThread,
    change: AutomationChange,
  ): Promise<string | null> => {
    const actor = responseActor(owner.ownerUserId, responseRequesters);
    // A member's is theirs, so it pauses once their access ends.
    const recorded =
      actor !== undefined && actor !== owner.ownerUserId ? actor : null;
    // Stopping can run nothing: it never waits on the owner.
    if (change.stops === true) return recorded;
    // A person asked: their own message, or another Thread relaying one.
    if (actor !== undefined && !responseRequesters.byAutomation)
      return recorded;
    // No person asked: an automation's wake (the owner's own included),
    // a plugin's post, or another Thread that acted for nobody. Only the
    // owner writes here, or it has no instructions of its own: as asked.
    if (
      !othersCanWrite(owner) ||
      noInstructionsOfItsOwn(change.makes, callingThreadId)
    )
      return recorded;
    // Otherwise the owner's card first.
    const answer = await confirmByOwner(
      { db: context.db, bindings: context.bindings, threadId: callingThreadId },
      {
        title: "Allow this automation change?",
        message: change.describe,
        ...(change.fields === undefined ? {} : { fields: change.fields }),
      },
    );
    if (answer === "approved") return recorded;
    throw new Error(
      answer === "declined"
        ? "The owner declined this automation change on their card. Nothing changed."
        : "The owner did not answer the card for this automation change in time. Nothing changed.",
    );
  };

  const withOwner = async <T>(
    use: (context: ThreadToolsContext, owner: CallingThread) => Promise<T>,
  ) => {
    const context = getContext();
    return use(context, await readCallingThread(context.db, callingThreadId));
  };

  /** A Thread the caller may manage: the owner's own, still there. */
  const targetThread = async (
    context: ThreadToolsContext,
    owner: CallingThread,
    threadId: string | undefined,
  ) => {
    const id = threadId ?? callingThreadId;
    if (id === callingThreadId) return id;
    const row = await context.db
      .prepare(
        `SELECT id, parent_thread_id FROM threads
          WHERE id = ? AND owner_user_id = ? AND lifecycle_state != 'deleted'`,
      )
      .bind(id, owner.ownerUserId)
      .first<{ id: string; parent_thread_id: string | null }>();
    const reachable =
      row !== null &&
      (owner.sharedFamilyRoot === undefined ||
        row.id === owner.sharedFamilyRoot ||
        row.parent_thread_id === owner.sharedFamilyRoot);
    if (!reachable)
      throw new Error(
        `Thread ${id} was not found among this Thread owner's Threads.`,
      );
    return id;
  };

  const recurrence = <T>(run: () => Promise<T>) =>
    run().catch((error: unknown) => {
      if (error instanceof RecurrenceInvalid)
        throw new Error(`Invalid schedule: ${error.message}`);
      throw error;
    });

  const checkAgentMode = (
    owner: CallingThread,
    agentMode: string | null | undefined,
  ) => {
    // Throws with the accepted modes when the mode is unknown.
    if (agentMode !== undefined && agentMode !== null)
      agentModeSelection(agentMode, owner.selection);
  };

  const scope: AutomationToolScope = {
    callingThreadId,
    getContext,
    readOwner: (context) => readCallingThread(context.db, callingThreadId),
    sourceThread: (context) => sourceThreadOf(context.db, callingThreadId),
    withOwner,
    targetThread,
    creator,
    checkAgentMode,
    threads: (context) => toolThreads(context),
    // The agent's Durable Object builds it where it starts; a tool never
    // builds its own.
    sourceControl: (context): SourceControlShape => {
      if (context.sourceControl === undefined)
        throw new Error("The agent's source-control service was not built.");
      return context.sourceControl;
    },
  };

  return [
    // --- Schedules -----------------------------------------------------
    defineTool({
      name: "set_schedule",
      description: description([
        "Set and enable this Thread's one schedule (or another of the owner's Threads' with thread), replacing any it had. Each occurrence wakes the Thread with a message carrying the saved prompt, which the agent then carries out; with run_mode \"fresh\", each occurrence starts a new child Thread with the prompt and no history instead.",
        [
          "Use it only when the user explicitly asks to schedule something, follow up later, monitor, or be notified on a cadence. A request to ship, deploy, or verify does not by itself ask for a schedule. Choose a cadence no more frequent than the thing watched can meaningfully change; schedules fire at most once every 5 minutes, on the minute. To wait for something expected within five minutes, wait in this turn instead. When the awaited event is another dx Thread finishing, never schedule status checks: message that Thread with send_thread_message and ask it to reply here.",
          ...instead,
        ].join(" "),
        "Write the cadence as an RFC 5545 RRULE and a human-readable label. For one-time work use COUNT=1; it stops after its first firing. Omit DTSTART: dx anchors it at the current minute in the owner's time zone, so set BYHOUR and BYMINUTE when the clock time matters. Give DTSTART;TZID=<IANA zone>:YYYYMMDDTHHMMSS on its own line before the RRULE only when the user names a time zone or an exact start, such as a one-time run at a specific date.",
      ]),
      input: v.object({
        title: text(200, "Short schedule title."),
        prompt: text(
          32_000,
          "Durable task instructions delivered on every firing. Write them so they stand alone.",
        ),
        schedule: text(
          1_000,
          'RFC 5545 schedule such as "RRULE:FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0". Add COUNT=1 for one-time work.',
        ),
        schedule_label: text(
          200,
          'Human-readable schedule, such as "Mondays, 9:00 AM".',
        ),
        run_mode: v.optional(
          v.pipe(
            v.picklist(["existing", "fresh"]),
            v.description(
              "existing (default) wakes the Thread. fresh starts a new child Thread per firing; set it only when the user asks for a fresh or stateless run.",
            ),
          ),
        ),
        agent_mode: v.optional(
          text(
            128,
            "Mode for each fresh run, from list_agent_modes. Only with run_mode fresh; omit to use the Thread's.",
          ),
        ),
        thread: threadInput,
      }),
      run: async ({ data }) =>
        withOwner(async (context, owner) => {
          if (data.agent_mode !== undefined && data.run_mode !== "fresh")
            throw new Error('agent_mode is only for run_mode "fresh".');
          checkAgentMode(owner, data.agent_mode);
          const threadId = await targetThread(context, owner, data.thread);
          const by = await creator(context, owner, {
            describe: `Set a schedule on Thread ${threadId}, with the values below.`,
            fields: data,
            makes: { kind: "schedule" },
          });
          const row = await recurrence(() =>
            writeSchedule(
              context.db,
              threadId,
              owner.ownerUserId,
              {
                title: data.title,
                prompt: data.prompt,
                schedule: data.schedule,
                label: data.schedule_label,
                runMode: data.run_mode ?? "existing",
                agentMode: data.agent_mode ?? null,
              },
              new Date(),
              by,
            ),
          );
          return { output: row === null ? null : scheduleView(row) };
        }),
    }),
    defineTool({
      name: "get_schedule",
      description:
        "Get this Thread's schedule (or another of the owner's Threads' with thread): its prompt, rule, time zone, whether it is paused, when it fires next, and how its last firing went. Returns null when it has none.",
      input: v.object({ thread: threadInput }),
      run: async ({ data }) =>
        withOwner(async (context, owner) => {
          const row = await readSchedule(
            context.db,
            await targetThread(context, owner, data.thread),
          );
          return { output: row === null ? null : scheduleView(row) };
        }),
    }),
    defineTool({
      name: "update_schedule",
      description:
        "Change this Thread's schedule (or another of the owner's Threads' with thread). Only the fields given change. enabled false pauses it; true resumes it from now, without replaying what it missed. A new schedule rule starts counting COUNT again.",
      input: v.object({
        title: v.optional(text(200, "Replacement title.")),
        prompt: v.optional(text(32_000, "Replacement task instructions.")),
        schedule: v.optional(text(1_000, "Replacement RFC 5545 rule.")),
        schedule_label: v.optional(text(200, "Replacement label.")),
        run_mode: v.optional(v.picklist(["existing", "fresh"])),
        agent_mode: v.optional(
          v.nullable(
            text(
              128,
              "Replacement mode for fresh runs; null to use the Thread's.",
            ),
          ),
        ),
        enabled: v.optional(
          v.pipe(v.boolean(), v.description("False pauses; true resumes.")),
        ),
        thread: threadInput,
      }),
      run: async ({ data }) =>
        withOwner(async (context, owner) => {
          const threadId = await targetThread(context, owner, data.thread);
          const current = await readSchedule(context.db, threadId);
          if (current === null)
            throw new Error("This Thread has no schedule. Use set_schedule.");
          checkAgentMode(owner, data.agent_mode);
          if (
            typeof data.agent_mode === "string" &&
            (data.run_mode ?? current.run_mode) !== "fresh"
          )
            throw new Error('agent_mode is only for run_mode "fresh".');
          // Pausing (enabled false and nothing else) is stopping.
          const pauses =
            data.enabled === false &&
            Object.entries(data).every(
              ([key, value]) =>
                key === "enabled" || key === "thread" || value === undefined,
            );
          const describe = `Change the schedule "${current.title}" on Thread ${threadId}: each value below replaces the current one.`;
          const by = await creator(
            context,
            owner,
            pauses
              ? { stops: true, describe }
              : { describe, fields: data, makes: { kind: "schedule" } },
          );
          const row = await recurrence(() =>
            patchSchedule(
              context.db,
              current,
              {
                ...(data.title === undefined ? {} : { title: data.title }),
                ...(data.prompt === undefined ? {} : { prompt: data.prompt }),
                ...(data.schedule === undefined
                  ? {}
                  : { schedule: data.schedule }),
                ...(data.schedule_label === undefined
                  ? {}
                  : { label: data.schedule_label }),
                ...(data.run_mode === undefined
                  ? {}
                  : { runMode: data.run_mode }),
                ...(data.agent_mode === undefined
                  ? {}
                  : { agentMode: data.agent_mode }),
                ...(data.enabled === undefined
                  ? {}
                  : { enabled: data.enabled }),
              },
              new Date(),
              by,
            ),
          );
          return { output: row === null ? null : scheduleView(row) };
        }),
    }),
    defineTool({
      name: "clear_schedule",
      description:
        "Permanently remove this Thread's schedule (or another of the owner's Threads' with thread). Use it only when the user asks, or when the schedule's stated completion condition has been reached.",
      input: v.object({ thread: threadInput }),
      run: async ({ data }) =>
        withOwner(async (context, owner) => {
          const threadId = await targetThread(context, owner, data.thread);
          await creator(context, owner, {
            stops: true,
            describe: `Remove the schedule of Thread ${threadId}.`,
          });
          return {
            output: { cleared: await deleteSchedule(context.db, threadId) },
          };
        }),
    }),

    // --- Each provider's event subscriptions and issue links -----------
    ...issueToolProviders.flatMap((provider) =>
      createProviderTools(provider, scope),
    ),

    // --- Notifications -------------------------------------------------
    defineTool({
      name: "notify_user",
      description: description([
        "Send a push notification to this Thread's owner, on the devices where they turned on dx notifications, and an email only if they turned on agent emails. Tapping it opens this Thread at this turn.",
        'Use it when the owner asked to be told about something, such as "notify me when the deploy finishes", at the moment it happens. dx already notifies the owner when a turn ends, so never send one for that. Only the owner receives it; at most 10 per Thread per hour.',
      ]),
      input: v.object({
        title: text(
          100,
          'Short headline, at most 100 characters, such as "Deploy finished".',
        ),
        body: text(300, "What happened, at most 300 characters."),
        urgent: v.optional(
          v.pipe(
            v.boolean(),
            v.description(
              'True only when the owner asked to be interrupted for it, such as "call me if production goes down": it may also ring the phone number they confirmed. The result says, for each channel, whether it was tried or why not.',
            ),
          ),
        ),
      }),
      run: async ({ data, toolCallId }) =>
        withOwner(async (context, owner) => {
          const since = new Date(Date.now() - 60 * 60_000).toISOString();
          const sent = await context.db
            .prepare(
              `SELECT COUNT(*) AS count FROM notification
                WHERE topic = 'agent_notification' AND source_key LIKE 'agent:%'
                  AND thread_id = ? AND created_at > ?`,
            )
            .bind(callingThreadId, since)
            .first<number>("count");
          if ((sent ?? 0) >= NOTIFY_PER_HOUR)
            throw new Error(
              `This Thread already sent ${NOTIFY_PER_HOUR} notifications in the last hour. Wait, or put the update in your reply.`,
            );
          // A retried call is the same notification.
          const sourceKey = `agent:${callingThreadId}:${(
            await sha256Hex(
              toolCallId.trim() === ""
                ? crypto.randomUUID()
                : `${submissionId ?? ""}:${toolCallId}`,
            )
          ).slice(0, 32)}`;
          const published = await publishNotification(context.bindings, {
            ...(data.urgent === true ? { urgent: true } : {}),
            topic: "agent_notification",
            sourceKey,
            recipients: [owner.ownerUserId as UserId],
            threadId: callingThreadId as ThreadId,
            // Opens the Thread at this call in its transcript.
            ...(TOOL_CALL_LINK.test(toolCallId)
              ? { messageId: `call:${toolCallId}` }
              : {}),
            subject: data.title,
            excerpt: data.body,
          });
          const deliveries = (
            await context.db
              .prepare(
                `SELECT d.channel, d.status, d.error FROM notification AS n
                   JOIN notification_delivery AS d ON d.notification_id = n.id
                  WHERE n.recipient_user_id = ? AND n.source_key = ?`,
              )
              .bind(owner.ownerUserId, sourceKey)
              .all<{ channel: string; status: string; error: string | null }>()
          ).results;
          const delivered = deliveries.some(({ status }) => status === "sent");
          const reach = published.recipients[0];
          return {
            output: {
              delivered,
              deliveries,
              // An urgent one says what could not be tried, and why, so
              // the agent can say so or try another way.
              ...(data.urgent === true && reach !== undefined
                ? { notReached: reach.notReached }
                : {}),
              ...(delivered
                ? {}
                : {
                    note: "No device received it: the owner has no push device registered, or turned agent notifications off. Say it in your reply instead.",
                  }),
            },
          };
        }),
    }),
  ];
};
