import { DurableObject } from "cloudflare:workers";
import { BOARD_LIVE_MAX_BYTES, BoardLivePayload } from "@dx/api";
import { ThreadId, UserId } from "@dx/domain";
import { Option, Schema } from "effect";
import { Hono } from "hono";
import {
  type BrowserSessionBinding,
  closeForEndedSession,
  enforceBrowserSessions,
  readBrowserSessionHeaders,
  sessionSocketCheckMs,
  setBrowserSessionHeaders,
} from "../auth/session-sockets.js";
import type { AppEnv, Bindings } from "../http/types.js";
import { realtimeLogger } from "../logging.js";
import { bundledPluginOffSql } from "../plugins/bundled-access.js";
import { verifyViewWatch } from "../plugins/views/watch-token.js";
import { activeMemberSql } from "../settings/members/membership-sql.js";
import {
  sharedThreadAccessSql,
  sharedThreadVisibleSql,
} from "../thread-sharing/access.js";
import { markThreadOpened } from "../threads/threads.js";
import {
  AUDIENCE_HEADER,
  type AudienceKey,
  CLIENT_HEADER,
  homeAudienceForUser,
  PARTICIPANT_HEADER,
  publishRealtimeInvalidation,
  type RealtimeRecipients,
  type RealtimeThreadEventType,
  type WorkspaceStatus,
} from "./publication.js";

const AUDIENCE_KEY = "audience";
export const PRESENCE_HEARTBEAT_TIMEOUT_MS = 30_000;

/** A Thread, or a standalone artifact (`artifact:art_…`), people have open. */
type PresenceTopic = `thread:${ThreadId}` | `artifact:${string}`;

const ARTIFACT_ID = /^art_[0-9a-f]{32}$/;

const decodeTopic = (value: unknown): PresenceTopic | undefined => {
  if (typeof value !== "string") return undefined;
  if (value.startsWith("artifact:"))
    return ARTIFACT_ID.test(value.slice("artifact:".length))
      ? (value as PresenceTopic)
      : undefined;
  if (!value.startsWith("thread:")) return undefined;
  const threadId = Schema.decodeUnknownOption(ThreadId)(
    value.slice("thread:".length),
  );
  return Option.isSome(threadId) ? `thread:${threadId.value}` : undefined;
};

interface SocketAttachment {
  readonly audience: AudienceKey;
  readonly participant: UserId;
  readonly clientId: string;
  /** The joined Thread; kept on the socket so presence survives hibernation. */
  readonly topic?: PresenceTopic;
  /** When that presence was last confirmed, so a wake does not renew it. */
  readonly heartbeatAt?: number;
  /** The participant may edit the joined Thread (owner or Contribute). */
  readonly edit?: boolean;
  /** The browser session that opened the socket; it closes when that ends. */
  readonly session?: BrowserSessionBinding;
  /** Plugin views (`<install>/<view>`) whose state changes it hears. */
  readonly views?: ReadonlyArray<string>;
}

/** One socket watches at most this many plugin views at once. */
const MAX_VIEW_WATCHES = 16;

interface PresenceEntry {
  readonly topic: PresenceTopic;
  readonly heartbeatAt: number;
  readonly edit?: boolean;
}

interface ThreadEvent {
  readonly type: RealtimeThreadEventType;
  /** Every event names a Thread, except `artifact.invalidated`'s artifact. */
  readonly threadId?: ThreadId;
  readonly artifactId?: string;
  readonly ownerUserId: UserId;
  readonly status?: WorkspaceStatus;
  readonly summaryChanged?: true;
  readonly recipients: RealtimeRecipients;
}

const ClientId = Schema.String.check(
  Schema.isPattern(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  ),
);
/** What a typing indicator is about: a commented message's id. */
const TYPING_SCOPE = /^[\w.-]{1,160}$/;
/** What live drawing is on: a board artifact's id. */
const BOARD_SCOPE = /^art_[0-9a-f]{32}$/;
const revisionKey = (userId: UserId) => `revision:${userId}`;

const readCursor = (url: URL): number | undefined => {
  const value = url.searchParams.get("cursor");
  if (value === null) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(value)) return Number.NaN;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) ? cursor : Number.NaN;
};

const copyWebSocketHeaders = (request: Request, headers: Headers) => {
  for (const name of [
    "connection",
    "sec-websocket-extensions",
    "sec-websocket-key",
    "sec-websocket-protocol",
    "sec-websocket-version",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
};

const sessionOf = (request: Request) => {
  const session = readBrowserSessionHeaders(request.headers);
  return session === undefined ? {} : { session };
};

const decodeThreadEvent = (input: unknown): ThreadEvent | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).some(
      (key) =>
        ![
          "type",
          "threadId",
          "artifactId",
          "ownerUserId",
          "status",
          "summaryChanged",
          "recipients",
        ].includes(key),
    )
  )
    return undefined;
  const ownerUserId = Schema.decodeUnknownOption(UserId)(value.ownerUserId);
  if (value.type === "artifact.invalidated")
    return typeof value.artifactId === "string" &&
      ARTIFACT_ID.test(value.artifactId) &&
      value.threadId === undefined &&
      value.status === undefined &&
      value.summaryChanged === undefined &&
      Option.isSome(ownerUserId) &&
      (value.recipients === undefined ||
        value.recipients === "thread" ||
        value.recipients === "audience")
      ? {
          type: "artifact.invalidated",
          artifactId: value.artifactId,
          ownerUserId: ownerUserId.value,
          recipients: value.recipients === "audience" ? "audience" : "thread",
        }
      : undefined;
  const threadId = Schema.decodeUnknownOption(ThreadId)(value.threadId);
  if (
    ![
      "thread.invalidated",
      "readiness.invalidated",
      "changes.invalidated",
      "memory.invalidated",
      "disk.invalidated",
      "artifacts.invalidated",
      "plugin-ui.invalidated",
      "comments.invalidated",
      "space.posts.invalidated",
      "reactions.invalidated",
      "workspace.status",
    ].includes(String(value.type)) ||
    value.artifactId !== undefined ||
    Option.isNone(threadId) ||
    Option.isNone(ownerUserId) ||
    (value.type === "workspace.status" &&
      value.status !== "waking" &&
      value.status !== "ready") ||
    (value.type !== "workspace.status" && value.status !== undefined) ||
    (value.summaryChanged !== undefined &&
      (value.type !== "changes.invalidated" ||
        value.summaryChanged !== true)) ||
    (value.recipients !== undefined &&
      value.recipients !== "thread" &&
      value.recipients !== "audience")
  )
    return undefined;
  return {
    type: value.type as RealtimeThreadEventType,
    threadId: threadId.value,
    ownerUserId: ownerUserId.value,
    recipients: value.recipients === "audience" ? "audience" : "thread",
    ...(value.type === "workspace.status"
      ? { status: value.status as WorkspaceStatus }
      : {}),
    ...(value.summaryChanged === true ? { summaryChanged: true } : {}),
  };
};

export class RealtimeHub extends DurableObject<Bindings> {
  readonly #presence = new Map<WebSocket, PresenceEntry>();
  #presenceRestored = false;

  /**
   * Hibernation drops in-memory presence while sockets stay open. Rebuild it
   * once per wake from the topic and last heartbeat each socket carries; a
   * wake is not a heartbeat, so a socket that went quiet stays expired.
   */
  #restorePresence() {
    if (this.#presenceRestored) return;
    this.#presenceRestored = true;
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as
        | SocketAttachment
        | undefined;
      if (attachment?.topic !== undefined && !this.#presence.has(socket))
        this.#presence.set(socket, {
          topic: attachment.topic,
          heartbeatAt: attachment.heartbeatAt ?? 0,
          ...(attachment.edit === true ? { edit: true } : {}),
        });
    }
  }

  #setPresence(socket: WebSocket, entry: PresenceEntry) {
    const attachment = socket.deserializeAttachment() as SocketAttachment;
    socket.serializeAttachment({
      ...attachment,
      topic: entry.topic,
      heartbeatAt: entry.heartbeatAt,
      edit: entry.edit === true,
    });
    this.#presence.set(socket, entry);
  }

  #clearPresence(socket: WebSocket) {
    this.#presence.delete(socket);
    const attachment = socket.deserializeAttachment() as
      | SocketAttachment
      | undefined;
    if (attachment?.topic === undefined) return;
    const {
      topic: _topic,
      heartbeatAt: _heartbeatAt,
      edit: _edit,
      ...rest
    } = attachment;
    try {
      socket.serializeAttachment(rest);
    } catch {
      // A closed socket has nothing left to restore.
    }
  }

  #leave(socket: WebSocket) {
    this.#restorePresence();
    const topic = this.#presence.get(socket)?.topic;
    // Clears the socket's attachment too: a closing socket can still be
    // listed after a wake, and must not come back as present.
    this.#clearPresence(socket);
    if (topic !== undefined) this.#broadcastPresence(topic);
  }

  webSocketClose(socket: WebSocket): void {
    this.#leave(socket);
  }

  webSocketError(socket: WebSocket): void {
    this.#leave(socket);
    socket.close(1011, "websocket-error");
  }

  /**
   * Closes the sockets whose browser session ended, and those of people no
   * longer members of the hub's workspace, then checks again.
   */
  async alarm(): Promise<void> {
    const db = this.env.DB;
    if (db === undefined) return;
    let watching = true;
    try {
      watching = await enforceBrowserSessions(db, this.ctx.getWebSockets(), {
        binding: (socket) =>
          (socket.deserializeAttachment() as SocketAttachment | undefined)
            ?.session,
        renew: (socket, expiresAt) => {
          const attachment = socket.deserializeAttachment() as SocketAttachment;
          if (attachment.session === undefined) return;
          socket.serializeAttachment({
            ...attachment,
            session: { ...attachment.session, expiresAt },
          });
        },
        end: (socket) => {
          closeForEndedSession(socket);
          this.#leave(socket);
        },
      });
    } catch {
      realtimeLogger.warn("Realtime session check failed.", {
        event: "realtime_session_check_failed",
      });
    }
    let members = true;
    try {
      members = await this.#closeDepartedMembers();
    } catch {
      realtimeLogger.warn("Realtime membership check failed.", {
        event: "realtime_membership_check_failed",
      });
    }
    if (watching || members)
      await this.ctx.storage.setAlarm(
        Date.now() + sessionSocketCheckMs(this.env),
      );
  }

  /**
   * A workspace hub delivers `audience` hints to every socket in it, so a
   * person removed from the workspace must not keep one open (#2584). Closes
   * their sockets; the client reconnects to its new home audience. Returns
   * whether any workspace socket is left to check.
   */
  async #closeDepartedMembers(): Promise<boolean> {
    const db = this.env.DB;
    const sockets = this.ctx.getWebSockets().flatMap((socket) => {
      const attachment = socket.deserializeAttachment() as
        | SocketAttachment
        | undefined;
      return attachment?.audience.startsWith("workspace:")
        ? [{ socket, attachment }]
        : [];
    });
    const first = sockets[0];
    if (db === undefined || first === undefined) return false;
    const participants = [
      ...new Set(sockets.map(({ attachment }) => attachment.participant)),
    ];
    const { results } = await db
      .prepare(
        `SELECT participant.value AS userId
           FROM json_each(?2) AS participant
          WHERE ${activeMemberSql("?1", "participant.value")}`,
      )
      .bind(
        first.attachment.audience.slice("workspace:".length),
        JSON.stringify(participants),
      )
      .all<{ userId: string }>();
    const members = new Set(results.map((row) => row.userId));
    let watching = false;
    for (const { socket, attachment } of sockets) {
      if (members.has(attachment.participant)) {
        watching = true;
        continue;
      }
      try {
        socket.close(4403, "membership-ended");
      } catch {
        // Already closed.
      }
      this.#leave(socket);
    }
    return watching;
  }

  async #watchSessions() {
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(
        Date.now() + sessionSocketCheckMs(this.env),
      );
  }

  async webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (typeof message !== "string") return;
    // Live drawing is the largest message; anything bigger is dropped unread.
    if (message.length > BOARD_LIVE_MAX_BYTES) return;
    let input: unknown;
    try {
      input = JSON.parse(message);
    } catch {
      return;
    }
    if (typeof input !== "object" || input === null || !("type" in input))
      return;
    if (input.type === "view.watch" || input.type === "view.unwatch") {
      await this.#watchView(socket, input);
      return;
    }
    const topic = decodeTopic("topic" in input ? input.topic : undefined);
    const now = Date.now();
    this.#restorePresence();
    this.#prunePresence(now);
    if (input.type === "presence.join" && topic !== undefined) {
      const access = await this.#authorizePresence(socket, topic);
      if (access === undefined) {
        // Denied, not "rejoin": the client would retry immediately forever.
        const previous = this.#presence.get(socket)?.topic;
        this.#clearPresence(socket);
        if (previous !== undefined) this.#broadcastPresence(previous);
        socket.send(JSON.stringify({ type: "presence.denied", topic }));
        return;
      }
      const previous = this.#presence.get(socket)?.topic;
      this.#setPresence(socket, {
        topic,
        heartbeatAt: now,
        edit: access === "edit",
      });
      if (previous !== undefined && previous !== topic)
        this.#broadcastPresence(previous);
      this.#broadcastPresence(topic);
      // Joining presence means the viewer has this Thread open and visible
      // (including returning to a backgrounded tab or reconnecting). Record
      // any unread finished turn seen so leaving later does not flash a dot.
      if (topic.startsWith("thread:") && this.env.DB !== undefined) {
        const attachment = socket.deserializeAttachment() as
          | SocketAttachment
          | undefined;
        if (attachment !== undefined) {
          const threadId = topic.slice("thread:".length) as ThreadId;
          const seen = await markThreadOpened(
            this.env.DB,
            threadId,
            attachment.participant,
            new Date(now).toISOString(),
          ).catch(() => false);
          if (seen)
            this.ctx.waitUntil(
              publishRealtimeInvalidation(
                this.env,
                threadId,
                "thread.invalidated",
              ),
            );
        }
      }
      return;
    }
    const current = this.#presence.get(socket);
    if (
      input.type === "presence.heartbeat" &&
      topic !== undefined &&
      current?.topic === topic
    ) {
      const access = await this.#authorizePresence(socket, topic);
      if (access === undefined) {
        this.#clearPresence(socket);
        this.#broadcastPresence(topic);
        socket.send(JSON.stringify({ type: "presence.denied", topic }));
        return;
      }
      this.#setPresence(socket, {
        topic,
        heartbeatAt: now,
        edit: access === "edit",
      });
      socket.send(JSON.stringify({ type: "presence.heartbeat", topic }));
      return;
    }
    if (
      input.type === "presence.leave" &&
      topic !== undefined &&
      current?.topic === topic
    ) {
      this.#clearPresence(socket);
      this.#broadcastPresence(topic);
      return;
    }
    if (
      input.type === "presence.typing" &&
      topic !== undefined &&
      current?.topic === topic
    ) {
      const scope = "scope" in input ? input.scope : undefined;
      if (typeof scope === "string" && TYPING_SCOPE.test(scope))
        this.#broadcastTyping(socket, topic, scope);
      return;
    }
    if (
      input.type === "presence.board" &&
      topic !== undefined &&
      current?.topic === topic
    ) {
      const scope = "scope" in input ? input.scope : undefined;
      const payload = Schema.decodeUnknownOption(BoardLivePayload)(
        "payload" in input ? input.payload : undefined,
      );
      if (
        typeof scope === "string" &&
        BOARD_SCOPE.test(scope) &&
        Option.isSome(payload)
      )
        this.#broadcastBoard(socket, topic, scope, payload.value, current);
      return;
    }
    if (
      (input.type === "presence.heartbeat" ||
        input.type === "presence.leave") &&
      topic !== undefined
    )
      socket.send(JSON.stringify({ type: "presence.rejoin-required", topic }));
  }

  async fetch(request: Request): Promise<Response> {
    const audience = request.headers.get(AUDIENCE_HEADER) as AudienceKey | null;
    const participant = Schema.decodeUnknownOption(UserId)(
      request.headers.get(PARTICIPANT_HEADER),
    );
    const clientId = request.headers.get(CLIENT_HEADER);
    if (
      audience === null ||
      !/^(user|workspace):[^:]+$/.test(audience) ||
      Option.isNone(participant) ||
      clientId === null ||
      Option.isNone(Schema.decodeUnknownOption(ClientId)(clientId))
    )
      return new Response(null, { status: 401 });

    const establishedAudience =
      await this.ctx.storage.get<AudienceKey>(AUDIENCE_KEY);
    if (establishedAudience !== undefined && establishedAudience !== audience)
      return new Response(null, { status: 403 });
    if (establishedAudience === undefined)
      await this.ctx.storage.put(AUDIENCE_KEY, audience);

    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/subscribe")
      return this.#subscribe(request, url, {
        audience,
        participant: participant.value,
        clientId,
        ...sessionOf(request),
      });
    if (request.method === "POST" && url.pathname === "/members-changed") {
      await this.#closeDepartedMembers();
      return new Response(null, { status: 204 });
    }
    if (request.method === "POST" && url.pathname === "/invalidate")
      return this.#publishInvalidation(request, audience);
    if (request.method === "POST" && url.pathname === "/notify")
      return this.#publishUserEvent(request, audience);
    if (request.method === "POST" && url.pathname === "/notify-users")
      return this.#publishUsersEvent(request, audience);
    if (request.method === "GET" && url.pathname === "/presence")
      return this.#readPresence(url);
    if (request.method === "POST" && url.pathname === "/view-state")
      return this.#publishViewState(request);
    return new Response(null, { status: 404 });
  }

  /**
   * Who has a Thread open right now, so a notification can leave them alone.
   * Presence is memory-only and expires with its heartbeat, so an answer is
   * a snapshot, never a promise about the next moment.
   */
  #readPresence(url: URL): Response {
    const topic = url.searchParams.get("topic") ?? "";
    this.#restorePresence();
    const now = Date.now();
    const participants = new Set<UserId>();
    for (const [socket, entry] of this.#presence) {
      if (
        entry.topic !== topic ||
        now - entry.heartbeatAt > PRESENCE_HEARTBEAT_TIMEOUT_MS
      )
        continue;
      const attachment = socket.deserializeAttachment() as
        | SocketAttachment
        | undefined;
      if (attachment !== undefined) participants.add(attachment.participant);
    }
    return Response.json({ participants: [...participants] });
  }

  async #subscribe(
    request: Request,
    url: URL,
    attachment: SocketAttachment,
  ): Promise<Response> {
    const cursor = readCursor(url);
    if (
      request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
      Number.isNaN(cursor)
    )
      return new Response(null, { status: 400 });
    const revision =
      (await this.ctx.storage.get<number>(
        revisionKey(attachment.participant),
      )) ?? 0;
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(server);
    if (
      attachment.session !== undefined ||
      attachment.audience.startsWith("workspace:")
    )
      await this.#watchSessions();
    if (cursor !== undefined && cursor !== revision) {
      server.send(
        JSON.stringify({
          type: "revision-gap",
          cursor,
          revision,
          recovery: "http-refetch",
        }),
      );
      server.close(4009, "revision-gap");
    } else {
      server.send(JSON.stringify({ type: "ready", revision }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async #publishInvalidation(
    request: Request,
    audience: AudienceKey,
  ): Promise<Response> {
    const threadEvent = decodeThreadEvent(await request.json());
    if (threadEvent === undefined) return new Response(null, { status: 400 });
    this.#restorePresence();
    // Presence that stopped heartbeating no longer receives the Thread's
    // events; a heartbeat re-checks access, so this ends a revoked share.
    this.#prunePresence(Date.now());
    const topic: PresenceTopic =
      threadEvent.artifactId === undefined
        ? `thread:${threadEvent.threadId as ThreadId}`
        : `artifact:${threadEvent.artifactId}`;
    const sockets = this.ctx.getWebSockets().flatMap((socket) => {
      const attachment = socket.deserializeAttachment() as
        | SocketAttachment
        | undefined;
      return attachment?.audience === audience ? [{ socket, attachment }] : [];
    });
    // The owner always receives Thread events. Members viewing a shared Thread
    // and, for sharing changes, every member in the workspace also receive
    // them, each on their own revision stream.
    const recipients = new Set<UserId>([threadEvent.ownerUserId]);
    for (const { socket, attachment } of sockets)
      if (
        threadEvent.recipients === "audience" ||
        this.#presence.get(socket)?.topic === topic
      )
        recipients.add(attachment.participant);
    const revisions = await this.ctx.storage.transaction(
      async (transaction) => {
        const next = new Map<UserId, number>();
        for (const participant of recipients) {
          const key = revisionKey(participant);
          const value = ((await transaction.get<number>(key)) ?? 0) + 1;
          await transaction.put(key, value);
          next.set(participant, value);
        }
        return next;
      },
    );
    for (const { socket, attachment } of sockets) {
      const revision = revisions.get(attachment.participant);
      if (revision === undefined) continue;
      try {
        socket.send(
          JSON.stringify({
            type: threadEvent.type,
            ...(threadEvent.artifactId === undefined
              ? { threadId: threadEvent.threadId }
              : { artifactId: threadEvent.artifactId }),
            ...(threadEvent.status === undefined
              ? {}
              : { status: threadEvent.status }),
            ...(threadEvent.summaryChanged === undefined
              ? {}
              : { summaryChanged: threadEvent.summaryChanged }),
            revision,
          }),
        );
      } catch {
        // The hub is a hint channel. HTTP state remains authoritative.
      }
    }
    const revision = revisions.get(threadEvent.ownerUserId) ?? 0;
    return Response.json({ revision });
  }

  /** An event for one user only: their inbox or sidebar layout changed. */
  async #publishUserEvent(
    request: Request,
    audience: AudienceKey,
  ): Promise<Response> {
    const body: unknown = await request.json().catch(() => undefined);
    const userId = Schema.decodeUnknownOption(UserId)(
      typeof body === "object" && body !== null && "userId" in body
        ? body.userId
        : undefined,
    );
    if (
      Option.isNone(userId) ||
      typeof body !== "object" ||
      body === null ||
      !("type" in body) ||
      (body.type !== "notifications.invalidated" &&
        body.type !== "sidebar.invalidated" &&
        body.type !== "mailbox.invalidated") ||
      Object.keys(body).length !== 2
    )
      return new Response(null, { status: 400 });
    const type = body.type;
    const key = revisionKey(userId.value);
    const revision = await this.ctx.storage.transaction(async (transaction) => {
      const next = ((await transaction.get<number>(key)) ?? 0) + 1;
      await transaction.put(key, next);
      return next;
    });
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as
        | SocketAttachment
        | undefined;
      if (
        attachment?.audience !== audience ||
        attachment.participant !== userId.value
      )
        continue;
      try {
        socket.send(JSON.stringify({ type, revision }));
      } catch {
        // The hub is a hint channel. HTTP state remains authoritative.
      }
    }
    return Response.json({ revision });
  }

  /**
   * One event for several users whose home is this hub, each on their own
   * revision stream: `plugins.invalidated` when an install that runs for
   * them changed. Example: an admin turns off a workspace's plugin, and
   * every member connected here hears it once.
   */
  async #publishUsersEvent(
    request: Request,
    audience: AudienceKey,
  ): Promise<Response> {
    const body: unknown = await request.json().catch(() => undefined);
    if (
      typeof body !== "object" ||
      body === null ||
      !("type" in body) ||
      body.type !== "plugins.invalidated" ||
      !("userIds" in body) ||
      !Array.isArray(body.userIds) ||
      body.userIds.length === 0 ||
      Object.keys(body).length !== 2
    )
      return new Response(null, { status: 400 });
    const type = body.type;
    const userIds = new Set<UserId>();
    for (const value of body.userIds as ReadonlyArray<unknown>) {
      const userId = Schema.decodeUnknownOption(UserId)(value);
      if (Option.isNone(userId)) return new Response(null, { status: 400 });
      userIds.add(userId.value);
    }
    const revisions = await this.ctx.storage.transaction(
      async (transaction) => {
        const next = new Map<UserId, number>();
        for (const userId of userIds) {
          const key = revisionKey(userId);
          const revision = ((await transaction.get<number>(key)) ?? 0) + 1;
          await transaction.put(key, revision);
          next.set(userId, revision);
        }
        return next;
      },
    );
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as
        | SocketAttachment
        | undefined;
      const revision =
        attachment?.audience === audience
          ? revisions.get(attachment.participant)
          : undefined;
      if (revision === undefined) continue;
      try {
        socket.send(JSON.stringify({ type, revision }));
      } catch {
        // The hub is a hint channel. HTTP state remains authoritative.
      }
    }
    return Response.json({ users: revisions.size });
  }

  /**
   * A member joins a shared Thread from the hub of their home workspace, so
   * the Thread must be shared with that workspace. This holds because a
   * person belongs to at most one workspace (creating or joining another is
   * refused), so their home workspace, the owner's, and the Thread's
   * `shared_workspace_id` coincide whenever HTTP grants access.
   */
  async #authorizePresence(
    socket: WebSocket,
    topic: PresenceTopic,
  ): Promise<"edit" | "view" | undefined> {
    if (this.env.DB === undefined) return undefined;
    const attachment = socket.deserializeAttachment() as
      | SocketAttachment
      | undefined;
    if (attachment === undefined) return undefined;
    const workspaceId = attachment.audience.startsWith("workspace:")
      ? attachment.audience.slice("workspace:".length)
      : undefined;
    if (topic.startsWith("artifact:")) {
      // A standalone artifact: its owner edits; members of the workspace it
      // is shared with, which is their home workspace, read or edit.
      const row = await this.env.DB.prepare(
        `SELECT CASE WHEN artifact.owner_user_id = ?2 THEN 'edit'
                     ELSE artifact.workspace_access END AS access
           FROM thread_artifact AS artifact
          WHERE artifact.id = ?1
            AND artifact.thread_id IS NULL
            AND artifact.deleted_at IS NULL
            -- Not while the owner's workspace has Artifacts off.
            AND NOT ${bundledPluginOffSql("artifacts", "artifact.owner_user_id")}
            AND (
              artifact.owner_user_id = ?2
              OR (
                ?3 IS NOT NULL
                AND artifact.workspace_access != 'none'
                AND artifact.shared_workspace_id = ?3
                AND ${activeMemberSql("?3", "?2")}
                AND ${activeMemberSql("?3", "artifact.owner_user_id")}
              )
            )`,
      )
        .bind(
          topic.slice("artifact:".length),
          attachment.participant,
          workspaceId ?? null,
        )
        .first<{ access: string }>();
      if (row === null) return undefined;
      return row.access === "edit" ? "edit" : "view";
    }
    const threadId = topic.slice("thread:".length);
    const row = await this.env.DB.prepare(
      `SELECT CASE WHEN thread.owner_user_id = ?2 THEN 'contribute'
                   ELSE ${sharedThreadAccessSql("thread", "?4")} END AS access
         FROM threads AS thread
         JOIN projects AS project ON project.id = thread.project_id
        WHERE thread.id = ?1
          AND thread.lifecycle_state != 'deleted'
          AND (
            thread.owner_user_id = ?2
            OR (
              ?3 IS NOT NULL
              AND thread.shared_workspace_id = ?3
              AND ${sharedThreadVisibleSql("thread", "project", "?2")}
            )
          )
        LIMIT 1`,
    )
      .bind(
        threadId,
        attachment.participant,
        workspaceId ?? null,
        new Date().toISOString(),
      )
      .first<{ access: string }>();
    if (row === null) return undefined;
    return row.access === "contribute" ? "edit" : "view";
  }

  /**
   * Starts or stops hearing one plugin view's state. A watch carries a token
   * the state route signed for this participant (`views/watch-token.ts`),
   * so the hub reads nothing to allow it. Kept on the socket, so it
   * survives hibernation; it ends with the socket.
   */
  async #watchView(socket: WebSocket, input: object) {
    const attachment = socket.deserializeAttachment() as
      | SocketAttachment
      | undefined;
    if (attachment === undefined) return;
    const watched = attachment.views ?? [];
    let next: ReadonlyArray<string>;
    if ("token" in input) {
      const claims = await verifyViewWatch(this.env, input.token);
      if (claims === undefined || claims.userId !== attachment.participant) {
        socket.send(JSON.stringify({ type: "view.denied" }));
        return;
      }
      next = [...watched.filter((key) => key !== claims.key), claims.key].slice(
        -MAX_VIEW_WATCHES,
      );
    } else {
      const key = "key" in input ? input.key : undefined;
      next = watched.filter((watchedKey) => watchedKey !== key);
    }
    try {
      socket.serializeAttachment({ ...attachment, views: next });
    } catch {
      // A closed socket hears nothing more.
    }
  }

  /** Sends a view's state change to every socket watching it. */
  async #publishViewState(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => undefined)) as
      | { key?: unknown; version?: unknown; patch?: unknown }
      | undefined;
    if (
      body === undefined ||
      typeof body.key !== "string" ||
      !Number.isSafeInteger(body.version)
    )
      return new Response(null, { status: 400 });
    const event = JSON.stringify({
      type: "plugin-view.state",
      key: body.key,
      version: body.version,
      ...(body.patch === undefined ? {} : { patch: body.patch }),
    });
    let sent = 0;
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as
        | SocketAttachment
        | undefined;
      if (attachment?.views?.includes(body.key) !== true) continue;
      try {
        socket.send(event);
        sent += 1;
      } catch {
        // The hub is a hint channel; the state route stays authoritative.
      }
    }
    return Response.json({ sent });
  }

  #prunePresence(now: number) {
    const changed = new Set<PresenceTopic>();
    for (const [socket, entry] of this.#presence) {
      if (now - entry.heartbeatAt <= PRESENCE_HEARTBEAT_TIMEOUT_MS) continue;
      this.#clearPresence(socket);
      changed.add(entry.topic);
    }
    for (const topic of changed) this.#broadcastPresence(topic);
  }

  /**
   * Someone present on the Thread is typing a comment on one of its
   * messages: everyone else present hears it. Memory only, like presence:
   * nothing is stored, and an indicator lapses unless it is repeated.
   */
  #broadcastTyping(from: WebSocket, topic: PresenceTopic, scope: string) {
    const sender = from.deserializeAttachment() as SocketAttachment;
    const event = JSON.stringify({
      type: "presence.typing",
      topic,
      userId: sender.participant,
      clientId: sender.clientId,
      scope,
    });
    for (const [socket, entry] of this.#presence) {
      if (entry.topic !== topic || socket === from) continue;
      try {
        socket.send(event);
      } catch {
        this.#presence.delete(socket);
      }
    }
  }

  /**
   * Someone is drawing on a board: everyone else present on the Thread sees
   * their pointer, selection, and, when they may edit, the elements they are
   * changing. Memory only; the editor's save is what keeps a change.
   */
  #broadcastBoard(
    from: WebSocket,
    topic: PresenceTopic,
    scope: string,
    payload: BoardLivePayload,
    sender: PresenceEntry,
  ) {
    const attachment = from.deserializeAttachment() as SocketAttachment;
    const { elements, ...rest } = payload;
    const event = JSON.stringify({
      type: "presence.board",
      topic,
      userId: attachment.participant,
      clientId: attachment.clientId,
      scope,
      payload:
        sender.edit === true && elements !== undefined
          ? { ...rest, elements }
          : rest,
    });
    for (const [socket, entry] of this.#presence) {
      if (entry.topic !== topic || socket === from) continue;
      try {
        socket.send(event);
      } catch {
        this.#presence.delete(socket);
      }
    }
  }

  #broadcastPresence(topic: PresenceTopic) {
    const participants = [...this.#presence]
      .filter(([, entry]) => entry.topic === topic)
      .map(([socket]) => socket.deserializeAttachment() as SocketAttachment)
      .map(({ participant, clientId }) => ({ userId: participant, clientId }))
      .sort((left, right) => left.clientId.localeCompare(right.clientId));
    const event = JSON.stringify({
      type: "presence.snapshot",
      topic,
      participants,
    });
    for (const [socket, entry] of this.#presence) {
      if (entry.topic !== topic) continue;
      try {
        socket.send(event);
      } catch {
        this.#presence.delete(socket);
      }
    }
  }
}

export const realtimeRoutes = new Hono<AppEnv>().get("/", async (context) => {
  const request = context.req.raw;
  const namespace = context.env.REALTIME_HUB;
  const db = context.env.DB;
  const clientId = context.req.query("clientId");
  if (
    namespace === undefined ||
    db === undefined ||
    request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
    request.headers.get("origin") !== new URL(request.url).origin ||
    clientId === undefined ||
    Option.isNone(Schema.decodeUnknownOption(ClientId)(clientId))
  )
    return context.notFound();
  const principal = context.get("principal");
  const audience = await homeAudienceForUser(db, principal.userId);
  const headers = new Headers({
    upgrade: "websocket",
    [AUDIENCE_HEADER]: audience,
    [PARTICIPANT_HEADER]: principal.userId,
    [CLIENT_HEADER]: clientId,
  });
  copyWebSocketHeaders(request, headers);
  setBrowserSessionHeaders(headers, context.get("browserSession"));
  const cursor = context.req.query("cursor");
  const search =
    cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  return namespace
    .getByName(audience)
    .fetch(
      new Request(`https://realtime.internal/subscribe${search}`, { headers }),
    );
});
