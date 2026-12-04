import type { ThreadId, UserId } from "@dx/domain";
import type { Bindings } from "../http/types.js";
import { realtimeLogger } from "../logging.js";

export const AUDIENCE_HEADER = "x-dx-realtime-audience";
export const PARTICIPANT_HEADER = "x-dx-realtime-participant";
export const CLIENT_HEADER = "x-dx-realtime-client";

export type AudienceKey = `user:${string}` | `workspace:${string}`;
export type RealtimeThreadEventType =
  | "thread.invalidated"
  | "readiness.invalidated"
  | "changes.invalidated"
  | "memory.invalidated"
  | "disk.invalidated"
  | "artifacts.invalidated"
  | "plugin-ui.invalidated"
  | "comments.invalidated"
  | "space.posts.invalidated"
  | "reactions.invalidated"
  | "artifact.invalidated"
  | "workspace.status";
export type InvalidationType = Exclude<
  RealtimeThreadEventType,
  "workspace.status" | "artifact.invalidated"
>;
export type WorkspaceStatus = "waking" | "ready";
/**
 * Who receives a Thread event: the owner and everyone viewing the Thread, or
 * every member connected to the owner's workspace (sharing changed).
 */
export type RealtimeRecipients = "thread" | "audience";

export const userAudienceKey = (userId: UserId): AudienceKey =>
  `user:${userId}`;
export const workspaceAudienceKey = (workspaceId: string): AudienceKey =>
  `workspace:${workspaceId}`;

/**
 * The workspace whose hub a person's browser listens on: the first active
 * workspace they joined, or NULL for none. `userId` is a trusted SQL
 * expression (a column or a bound placeholder). The one rule both
 * `homeAudienceForUser` and `publishPluginsInvalidation` read, so a person
 * is always told where their browser listens.
 */
const homeWorkspaceSql = (userId: string) => `(
  SELECT home.organizationId
    FROM member home
    JOIN organization home_workspace
      ON home_workspace.id = home.organizationId
   WHERE home.userId = ${userId}
     AND home_workspace.lifecycleState = 'active'
   ORDER BY home.createdAt
   LIMIT 1)`;

const homeAudienceOf = (
  userId: UserId,
  homeWorkspaceId: string | null,
): AudienceKey =>
  homeWorkspaceId === null
    ? userAudienceKey(userId)
    : workspaceAudienceKey(homeWorkspaceId);

export const homeAudienceForUser = async (
  db: D1Database,
  userId: UserId,
): Promise<AudienceKey> => {
  // The same workspace a shared Thread is shared with (see
  // thread-sharing/service.ts), so owner and members meet in one hub.
  const home = await db
    .prepare(`SELECT ${homeWorkspaceSql("?1")} AS homeWorkspaceId`)
    .bind(userId)
    .first<{ homeWorkspaceId: string | null }>();
  return homeAudienceOf(userId, home?.homeWorkspaceId ?? null);
};

const threadAudience = async (
  db: D1Database,
  threadId: ThreadId,
): Promise<
  | {
      readonly audience: AudienceKey;
      readonly ownerUserId: UserId;
      /** The Space that started the Thread, whose cards and chart show it. */
      readonly spaceThreadId: ThreadId | undefined;
    }
  | undefined
> => {
  const row = await db
    .prepare(
      `SELECT thread.owner_user_id AS ownerUserId, space.id AS spaceThreadId
         FROM threads AS thread
         LEFT JOIN threads AS space
           ON space.id = thread.parent_thread_id AND space.kind = 'space'
        WHERE thread.id = ?`,
    )
    .bind(threadId)
    .first<{ ownerUserId: UserId; spaceThreadId: ThreadId | null }>();
  if (row === null) return undefined;
  return {
    ownerUserId: row.ownerUserId,
    audience: await homeAudienceForUser(db, row.ownerUserId),
    spaceThreadId: row.spaceThreadId ?? undefined,
  };
};

/**
 * Closes the realtime sockets of people no longer members of the workspace,
 * so they stop hearing its change hints at once (#2584). The hub also checks
 * on its alarm, which covers a removal this call misses.
 */
export const closeDepartedRealtimeMembers = async (
  bindings: Pick<Bindings, "REALTIME_HUB">,
  workspaceId: string,
  departedUserId: string,
): Promise<void> => {
  if (bindings.REALTIME_HUB === undefined) return;
  const audience = workspaceAudienceKey(workspaceId);
  try {
    const response = await bindings.REALTIME_HUB.getByName(audience).fetch(
      "https://realtime.internal/members-changed",
      {
        method: "POST",
        headers: {
          [AUDIENCE_HEADER]: audience,
          [PARTICIPANT_HEADER]: departedUserId,
          [CLIENT_HEADER]: crypto.randomUUID(),
        },
      },
    );
    if (!response.ok)
      throw new Error(`Realtime hub returned ${response.status}.`);
  } catch (cause) {
    realtimeLogger.warn("Realtime membership change was not delivered.", {
      event: "realtime_membership_change_failed",
      cause,
    });
  }
};

/**
 * Who has the Thread open right now, from its hub's memory-only presence.
 * An empty set when the hub, the binding, or the Thread is unavailable: a
 * notification that cannot tell holds nobody back.
 */
export const threadPresentUsers = async (
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  threadId: ThreadId,
): Promise<ReadonlySet<UserId>> => {
  if (bindings.DB === undefined || bindings.REALTIME_HUB === undefined)
    return new Set();
  try {
    const target = await threadAudience(bindings.DB, threadId);
    if (target === undefined) return new Set();
    const response = await bindings.REALTIME_HUB.getByName(
      target.audience,
    ).fetch(
      `https://realtime.internal/presence?topic=${encodeURIComponent(`thread:${threadId}`)}`,
      {
        headers: {
          [AUDIENCE_HEADER]: target.audience,
          [PARTICIPANT_HEADER]: target.ownerUserId,
          [CLIENT_HEADER]: crypto.randomUUID(),
        },
      },
    );
    if (!response.ok)
      throw new Error(`Realtime hub returned ${response.status}.`);
    const body = (await response.json()) as {
      readonly participants?: ReadonlyArray<string>;
    };
    return new Set((body.participants ?? []) as ReadonlyArray<UserId>);
  } catch (cause) {
    realtimeLogger.warn("Realtime presence could not be read.", {
      event: "realtime_presence_read_failed",
      threadId,
      cause,
    });
    return new Set();
  }
};

export const publishRealtimeInvalidation = async (
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  threadId: ThreadId,
  type: InvalidationType,
  recipients: RealtimeRecipients = "thread",
): Promise<void> => {
  await publishRealtimeThreadEvent(bindings, threadId, {
    type,
    ...(recipients === "thread" ? {} : { recipients }),
  });
};

/**
 * Tells the Thread's viewers its Changes committed. `summaryChanged` also
 * tells their Thread lists that the totals they show moved.
 */
export const publishChangesInvalidation = async (
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  threadId: ThreadId,
  summaryChanged: boolean,
): Promise<void> => {
  await publishRealtimeThreadEvent(bindings, threadId, {
    type: "changes.invalidated",
    ...(summaryChanged ? { summaryChanged: true } : {}),
  });
};

export const publishRealtimeWorkspaceStatus = async (
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  threadId: ThreadId,
  status: WorkspaceStatus,
): Promise<void> => {
  await publishRealtimeThreadEvent(bindings, threadId, {
    type: "workspace.status",
    status,
  });
};

const publishRealtimeThreadEvent = async (
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  threadId: ThreadId,
  event:
    | {
        readonly type: InvalidationType;
        readonly recipients?: RealtimeRecipients;
        readonly summaryChanged?: true;
      }
    | { readonly type: "workspace.status"; readonly status: WorkspaceStatus },
): Promise<void> => {
  if (bindings.DB === undefined || bindings.REALTIME_HUB === undefined) return;
  try {
    const target = await threadAudience(bindings.DB, threadId);
    if (target === undefined) return;
    const response = await bindings.REALTIME_HUB.getByName(
      target.audience,
    ).fetch("https://realtime.internal/invalidate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [AUDIENCE_HEADER]: target.audience,
        [PARTICIPANT_HEADER]: target.ownerUserId,
        [CLIENT_HEADER]: crypto.randomUUID(),
      },
      body: JSON.stringify({
        ...event,
        threadId,
        ownerUserId: target.ownerUserId,
      }),
    });
    if (!response.ok)
      throw new Error(`Realtime hub returned ${response.status}.`);
    // A Space's child shows on the Space's cards, panel, and chart, and
    // its artifacts in the Space's Artifacts tab, whose viewers are present
    // on the Space, not the child: they hear it too.
    if (
      ((event.type === "thread.invalidated" &&
        event.recipients !== "audience") ||
        event.type === "artifacts.invalidated") &&
      target.spaceThreadId !== undefined
    )
      await publishRealtimeThreadEvent(bindings, target.spaceThreadId, {
        type: event.type,
      });
  } catch (cause) {
    realtimeLogger.warn("Realtime Thread event publication failed.", {
      event: "realtime_thread_event_publication_failed",
      threadId,
      type: event.type,
      cause,
    });
  }
};

/**
 * Tells everyone with a standalone artifact open that it changed: saved,
 * commented, shared, or deleted. Its owner always hears it, on their own
 * revision stream; others hear it while present on `artifact:<id>`, or
 * every member of the owner's workspace (`audience`) when sharing changed,
 * so their libraries refresh.
 */
export const publishArtifactInvalidation = async (
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  artifactId: string,
  recipients: RealtimeRecipients = "thread",
): Promise<void> => {
  if (bindings.DB === undefined || bindings.REALTIME_HUB === undefined) return;
  try {
    const ownerUserId = await bindings.DB.prepare(
      "SELECT owner_user_id FROM thread_artifact WHERE id = ? AND thread_id IS NULL",
    )
      .bind(artifactId)
      .first<UserId>("owner_user_id");
    if (ownerUserId === null) return;
    const audience = await homeAudienceForUser(bindings.DB, ownerUserId);
    const response = await bindings.REALTIME_HUB.getByName(audience).fetch(
      "https://realtime.internal/invalidate",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [AUDIENCE_HEADER]: audience,
          [PARTICIPANT_HEADER]: ownerUserId,
          [CLIENT_HEADER]: crypto.randomUUID(),
        },
        body: JSON.stringify({
          type: "artifact.invalidated",
          artifactId,
          ownerUserId,
          ...(recipients === "thread" ? {} : { recipients }),
        }),
      },
    );
    if (!response.ok)
      throw new Error(`Realtime hub returned ${response.status}.`);
  } catch (cause) {
    realtimeLogger.warn("Realtime artifact event publication failed.", {
      event: "realtime_artifact_event_publication_failed",
      artifactId,
      cause,
    });
  }
};

/** An event for one user's open apps only. */
export type UserInvalidationType =
  | "notifications.invalidated"
  | "sidebar.invalidated"
  | "mailbox.invalidated";

/**
 * Tells a user's open apps that their notification inbox or sidebar layout
 * changed. It goes only to that user, on their own revision stream in their
 * home hub.
 */
export const publishUserInvalidation = async (
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  userId: UserId,
  type: UserInvalidationType,
): Promise<void> => {
  if (bindings.DB === undefined || bindings.REALTIME_HUB === undefined) return;
  try {
    const audience = await homeAudienceForUser(bindings.DB, userId);
    const response = await bindings.REALTIME_HUB.getByName(audience).fetch(
      "https://realtime.internal/notify",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [AUDIENCE_HEADER]: audience,
          [PARTICIPANT_HEADER]: userId,
          [CLIENT_HEADER]: crypto.randomUUID(),
        },
        body: JSON.stringify({ type, userId }),
      },
    );
    if (!response.ok)
      throw new Error(`Realtime hub returned ${response.status}.`);
  } catch (cause) {
    realtimeLogger.warn("Realtime user event publication failed.", {
      event: "realtime_user_event_publication_failed",
      type,
      cause,
    });
  }
};

/** Whose installs changed: one person's own, or a workspace's. */
export interface PluginInstallTarget {
  readonly scope: "personal" | "workspace";
  readonly id: string;
}

/**
 * Tells every person an install runs for that their installs changed
 * (`plugins.invalidated`; wiki/plugin-screens-design.md, "Which version runs
 * after an update"), so Apps and every open plugin page read them again. A
 * personal install runs for its person; a workspace's for each active
 * member. Each person's browser listens in their home hub
 * (`homeAudienceForUser`), so the people are grouped by home and each home
 * hears one request: the workspace's own audience, plus each member whose
 * first workspace is another. One D1 read finds every home.
 *
 * Example: an admin of Acme updates Log Watch. Acme's hub gets one request
 * naming its members; Priya, whose first workspace is Globex, is told in
 * Globex's hub.
 */
export const publishPluginsInvalidation = async (
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  target: PluginInstallTarget,
): Promise<void> => {
  if (bindings.DB === undefined || bindings.REALTIME_HUB === undefined) return;
  const hub = bindings.REALTIME_HUB;
  try {
    // Each runner and their home, by the rule homeAudienceForUser reads.
    const rows = await bindings.DB.prepare(
      `WITH runner AS (
         SELECT ?2 AS user_id WHERE ?1 = 'personal'
         UNION
         SELECT member.userId AS user_id
           FROM member
           JOIN organization ON organization.id = member.organizationId
          WHERE ?1 = 'workspace'
            AND member.organizationId = ?2
            AND organization.lifecycleState = 'active'
       )
       SELECT runner.user_id AS userId,
              ${homeWorkspaceSql("runner.user_id")} AS homeWorkspaceId
         FROM runner`,
    )
      .bind(target.scope, target.id)
      .all<{ userId: UserId; homeWorkspaceId: string | null }>();
    const homes = new Map<AudienceKey, Array<UserId>>();
    for (const { userId, homeWorkspaceId } of rows.results) {
      const audience = homeAudienceOf(userId, homeWorkspaceId);
      const people = homes.get(audience) ?? [];
      people.push(userId);
      homes.set(audience, people);
    }
    const failed = (
      await Promise.all(
        [...homes].map(async ([audience, userIds]) => {
          const response = await hub
            .getByName(audience)
            .fetch("https://realtime.internal/notify-users", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                [AUDIENCE_HEADER]: audience,
                [PARTICIPANT_HEADER]: userIds[0] ?? "",
                [CLIENT_HEADER]: crypto.randomUUID(),
              },
              body: JSON.stringify({ type: "plugins.invalidated", userIds }),
            });
          return response.ok ? undefined : audience;
        }),
      )
    ).filter((audience) => audience !== undefined);
    if (failed.length > 0)
      throw new Error(`Realtime hub refused ${failed.join(", ")}.`);
  } catch (cause) {
    realtimeLogger.warn("Realtime plugins event publication failed.", {
      event: "realtime_plugins_event_publication_failed",
      scope: target.scope,
      cause,
    });
  }
};

export const publishNotificationsInvalidation = (
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  userId: UserId,
) => publishUserInvalidation(bindings, userId, "notifications.invalidated");

const missingExecutionContextMessage = "This context has no ExecutionContext";

export const scheduleRealtimeInvalidation = async (
  executionContext: () => {
    readonly waitUntil: (promise: Promise<unknown>) => void;
  },
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  threadId: ThreadId,
  type: InvalidationType,
  recipients: RealtimeRecipients = "thread",
): Promise<void> => {
  const publication = publishRealtimeInvalidation(
    bindings,
    threadId,
    type,
    recipients,
  );
  try {
    executionContext().waitUntil(publication);
  } catch (cause) {
    if (
      cause instanceof Error &&
      cause.message === missingExecutionContextMessage
    )
      return publication;
    throw cause;
  }
};

/** Publishes a user event after the response, or now without a context. */
export const scheduleUserInvalidation = async (
  executionContext: () => {
    readonly waitUntil: (promise: Promise<unknown>) => void;
  },
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  userId: UserId,
  type: UserInvalidationType,
): Promise<void> => {
  const publication = publishUserInvalidation(bindings, userId, type);
  try {
    executionContext().waitUntil(publication);
  } catch (cause) {
    if (
      cause instanceof Error &&
      cause.message === missingExecutionContextMessage
    )
      return publication;
    throw cause;
  }
};

/** Publishes a standalone artifact's event after the response, or now. */
export const scheduleArtifactInvalidation = async (
  executionContext: () => {
    readonly waitUntil: (promise: Promise<unknown>) => void;
  },
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  artifactId: string,
  recipients: RealtimeRecipients = "thread",
): Promise<void> => {
  const publication = publishArtifactInvalidation(
    bindings,
    artifactId,
    recipients,
  );
  try {
    executionContext().waitUntil(publication);
  } catch (cause) {
    if (
      cause instanceof Error &&
      cause.message === missingExecutionContextMessage
    )
      return publication;
    throw cause;
  }
};

/** Publishes `plugins.invalidated` after the response, or now without one. */
export const schedulePluginsInvalidation = async (
  executionContext: () => {
    readonly waitUntil: (promise: Promise<unknown>) => void;
  },
  bindings: Pick<Bindings, "DB" | "REALTIME_HUB">,
  target: PluginInstallTarget,
): Promise<void> => {
  const publication = publishPluginsInvalidation(bindings, target);
  try {
    executionContext().waitUntil(publication);
  } catch (cause) {
    if (
      cause instanceof Error &&
      cause.message === missingExecutionContextMessage
    )
      return publication;
    throw cause;
  }
};
