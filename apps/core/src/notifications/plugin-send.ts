import { PluginOperationRefusal, type ThreadId, type UserId } from "@dx/domain";
import {
  type LimitRefusal,
  limitRefusal,
  PLUGIN_OPERATIONS,
  type PluginLimit,
} from "@dxcode/plugin-api";
import type { Bindings } from "../http/types.js";
import { activeMemberSql } from "../settings/members/membership-sql.js";
import {
  deploymentNotificationLimits,
  effectiveLimits,
  LIMITS_COLUMNS,
  type LimitsRow,
  overridesFromRow,
} from "./limits.js";
import { type PublishResult, publishNotification } from "./publish.js";
import { reachableSql } from "./repository.js";

/**
 * `ctx.notifications.send`: a plugin with `permissions.notifications`
 * notifies people about a Thread as an `alert`, through the same publisher
 * as dx's own notifications, so each person's choices, addresses, and
 * limits apply. A workspace install reaches its workspace's members about
 * its workspace's Threads; a personal install reaches only its person. How
 * many alerts it may send one person an hour is its workspace's limit, else
 * the deployment's (limits.ts).
 * Nobody is notified about a Thread they cannot open.
 */

export interface SendingInstall {
  readonly pluginId: string;
  readonly displayName: string;
  readonly scope: "personal" | "workspace";
  /** The person (personal) or the workspace (workspace). */
  readonly targetId: string;
}

export interface PluginSendInput {
  readonly threadId: string;
  /** People by user id or `@handle`; a personal install may leave it out. */
  readonly to?: ReadonlyArray<string>;
  readonly subject: string;
  readonly message: string;
  readonly urgent?: boolean;
  /** Names the event: the same key again notifies nobody twice. */
  readonly key?: string;
  /**
   * Asks them to acknowledge (asks/asks.ts): `id` is the plugin's own name
   * for the ask, the same on every page of one incident. `deadline` fires
   * `ask.deadline` once when it passes unanswered.
   */
  readonly ask?: { readonly id: string; readonly deadline?: string };
}

export interface PluginSendResult extends PublishResult {
  /** Whom it could not notify at all, as named. */
  readonly refused: ReadonlyArray<{
    readonly to: string;
    readonly reason: string;
  }>;
}

/** Why a send is refused outright: the message says what to fix. */
/**
 * Why a plugin's send was refused, as a plugin operation's refusal code
 * (`refusal`), so the plugin dispatcher can answer it without this module.
 */
export class PluginSendError extends PluginOperationRefusal {
  readonly refusal: "bad_input" | "thread_not_found" | LimitRefusal;
  /**
   * A refusal that is not for a limit, or a limit's, built only from
   * `limitRefusal` so its sentence states the table's number.
   */
  constructor(message: string, refusal?: "bad_input" | "thread_not_found");
  constructor(limit: LimitRefusal);
  constructor(
    first: string | LimitRefusal,
    refusal: "bad_input" | "thread_not_found" = "bad_input",
  ) {
    super(typeof first === "string" ? first : first.message);
    this.refusal = typeof first === "string" ? refusal : first;
  }

  /** A limit's refusal, built from the table with `limitRefusal`. */
  static limit(limit: LimitRefusal) {
    return new PluginSendError(limit);
  }
}

/** A user id, and an @handle, as entries of `to` (each length is checked). */
const USER_ID = /^[A-Za-z0-9_-]+$/;
const HANDLE = /^@([a-z0-9][a-z0-9_-]*)$/i;

const sha256Hex = async (value: string) =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** `notifications.send`'s limits, from the operation table. */
const LIMITS = PLUGIN_OPERATIONS["notifications.send"].limits;

export const readPluginSendInput = (raw: unknown): PluginSendInput => {
  const input = (raw ?? {}) as Record<string, unknown>;
  // Lengths with no limit here (threadId) are in the operation's input
  // schema, which Core's dispatcher checked.
  const text = (name: string, max?: PluginLimit) => {
    const value = input[name];
    if (typeof value !== "string" || value.trim() === "")
      throw new PluginSendError(`${name} must be text.`);
    if (max !== undefined && value.length > max)
      throw PluginSendError.limit(
        limitRefusal(
          "too_large",
          max,
          (most) => `${name} is at most ${most} characters.`,
        ),
      );
    return value.trim();
  };
  const threadId = text("threadId");
  const to = input.to;
  if (
    to !== undefined &&
    (!Array.isArray(to) ||
      to.length > LIMITS.people ||
      to.some((item) => typeof item !== "string"))
  )
    throw new PluginSendError(
      `to lists at most ${LIMITS.people} people, by user id or @handle.`,
    );
  if (input.urgent !== undefined && typeof input.urgent !== "boolean")
    throw new PluginSendError("urgent must be true or false.");
  if (
    input.key !== undefined &&
    (typeof input.key !== "string" ||
      input.key.length > LIMITS.keyChars ||
      !/^[\w.:-]+$/.test(input.key))
  )
    throw new PluginSendError(
      `key is up to ${LIMITS.keyChars} letters, digits, and . _ : -.`,
    );
  const ask = readAsk(input.ask);
  return {
    threadId,
    ...(to === undefined ? {} : { to: to as ReadonlyArray<string> }),
    subject: text("subject", LIMITS.subjectChars),
    message: text("message", LIMITS.messageChars),
    ...(input.urgent === true ? { urgent: true } : {}),
    ...(typeof input.key === "string" ? { key: input.key } : {}),
    ...(ask === undefined ? {} : { ask }),
  };
};

/** An ask lives 24 hours (asks/store.ts); its deadline can't be later. */
const DEADLINE_LIMIT_MS = 24 * 60 * 60_000;

const readAsk = (raw: unknown): PluginSendInput["ask"] => {
  if (raw === undefined) return undefined;
  const ask = raw as Record<string, unknown> | null;
  if (
    ask === null ||
    typeof ask !== "object" ||
    typeof ask.id !== "string" ||
    // Its length is in the input schema, which the dispatcher checked.
    !/^[\w.:-]+$/.test(ask.id)
  )
    throw new PluginSendError(
      "ask.id is letters, digits, and . _ : -: the same for every page of one incident.",
    );
  if (ask.deadline === undefined) return { id: ask.id };
  const at =
    typeof ask.deadline === "string" ? Date.parse(ask.deadline) : Number.NaN;
  if (Number.isNaN(at))
    throw new PluginSendError(
      "ask.deadline is a date and time, such as 2026-12-01T10:10:00Z.",
    );
  if (at > Date.now() + DEADLINE_LIMIT_MS)
    throw new PluginSendError(
      "ask.deadline is at most 24 hours away: an ask expires then.",
    );
  // One format, so the sweep compares deadlines as text: what
  // toISOString() writes, as a sender that passed one gets it back.
  return { id: ask.id, deadline: new Date(at).toISOString() };
};

/**
 * The people `to` names whom this install may notify: members of its
 * workspace, or its own person. Each is returned once, with whom it refused.
 */
const resolveRecipients = async (
  db: D1Database,
  install: SendingInstall,
  to: ReadonlyArray<string>,
) => {
  // Each entry's length is in the operation's input schema, which Core's
  // dispatcher checked. An entry shaped as neither an id nor an @handle
  // reaches nobody and is refused for itself, as an unknown one is.
  const ids = to.filter((item) => USER_ID.test(item));
  const handles = to.flatMap((item) => {
    const match = HANDLE.exec(item);
    return match?.[1] === undefined ? [] : [match[1].toLowerCase()];
  });
  const { results } = await db
    .prepare(
      `SELECT "user".id, lower(account.username) AS handle
         FROM "user"
         LEFT JOIN personal_account AS account
                ON account.user_id = "user".id
        WHERE ("user".id IN (SELECT value FROM json_each(?1))
               OR lower(account.username) IN (SELECT value FROM json_each(?2)))
          AND ${
            install.scope === "workspace"
              ? activeMemberSql("?3", '"user".id')
              : '"user".id = ?3'
          }`,
    )
    .bind(JSON.stringify(ids), JSON.stringify(handles), install.targetId)
    .all<{ id: string; handle: string | null }>();
  const recipients: Array<UserId> = [];
  const refused: Array<{ to: string; reason: string }> = [];
  for (const item of to) {
    const handle = item.startsWith("@") ? item.slice(1).toLowerCase() : null;
    const row = results.find((found) =>
      handle === null ? found.id === item : found.handle === handle,
    );
    if (row === undefined)
      refused.push({
        to: item,
        reason:
          install.scope === "workspace"
            ? "not a member of the plugin's workspace"
            : "a personal install notifies only its own person",
      });
    else if (!recipients.includes(row.id as UserId))
      recipients.push(row.id as UserId);
  }
  return { recipients, refused };
};

/** Sends one alert for `install`; see the module comment for who may get it. */
export const sendPluginNotification = async (
  bindings: Bindings,
  db: D1Database,
  install: SendingInstall,
  input: PluginSendInput,
  now = Date.now(),
): Promise<PluginSendResult> => {
  const to =
    input.to ?? (install.scope === "personal" ? [install.targetId] : []);
  if (to.length === 0)
    throw new PluginSendError(
      "to names the people to notify: workspace members by user id or @handle.",
    );
  const thread = await db
    .prepare(
      `SELECT project.workspace_id FROM threads AS thread
         JOIN projects AS project ON project.id = thread.project_id
        WHERE thread.id = ?1 AND thread.lifecycle_state != 'deleted'`,
    )
    .bind(input.threadId)
    .first<{ workspace_id: string | null }>();
  if (
    thread === null ||
    (install.scope === "workspace" && thread.workspace_id !== install.targetId)
  )
    throw new PluginSendError(
      install.scope === "workspace"
        ? "The Thread is not in the plugin's workspace."
        : "No such Thread.",
      "thread_not_found",
    );
  const named = await resolveRecipients(db, install, to);
  const since = new Date(now - 60 * 60_000).toISOString();
  const prefix = `plugin:${install.pluginId}:`;
  // One batch of three row shapes: each read below takes its own fields.
  const [reachable, recent, limits] = await db.batch<
    { readonly user_id: string; readonly count?: number } & Partial<LimitsRow>
  >([
    db
      .prepare(
        `SELECT recipient.value AS user_id
           FROM json_each(?1) AS recipient
           JOIN threads AS thread ON thread.id = ?2
           JOIN projects AS project ON project.id = thread.project_id
          WHERE ${reachableSql("recipient.value")}`,
      )
      .bind(JSON.stringify(named.recipients), input.threadId),
    db
      .prepare(
        `SELECT recipient_user_id AS user_id, COUNT(*) AS count
           FROM notification
          WHERE recipient_user_id IN (SELECT value FROM json_each(?1))
            AND created_at > ?2 AND topic = 'alert'
            AND substr(source_key, 1, length(?3)) = ?3
          GROUP BY recipient_user_id`,
      )
      .bind(JSON.stringify(named.recipients), since, prefix),
    // The workspace that pays for its install's alerts sets their limit; a
    // personal install has the deployment's.
    ...(install.scope === "workspace"
      ? [
          db
            .prepare(
              `SELECT ${LIMITS_COLUMNS} FROM notification_limits WHERE workspace_id = ?1`,
            )
            .bind(install.targetId),
        ]
      : []),
  ]);
  const cap = effectiveLimits(
    deploymentNotificationLimits(bindings),
    install.scope === "workspace"
      ? overridesFromRow(limits?.results[0])
      : undefined,
  ).pluginAlertsPerHour;
  const canOpen = new Set(
    (reachable?.results ?? []).map(({ user_id }) => user_id),
  );
  const sent = new Map(
    (recent?.results ?? []).map(({ user_id, count }) => [
      user_id,
      Number(count ?? 0),
    ]),
  );
  const refused = [...named.refused];
  const recipients = named.recipients.filter((userId) => {
    if (!canOpen.has(userId)) {
      refused.push({ to: userId, reason: "cannot open the Thread" });
      return false;
    }
    if ((sent.get(userId) ?? 0) >= cap) {
      refused.push({
        to: userId,
        reason: `this plugin reached its limit of ${cap} an hour for them`,
      });
      return false;
    }
    return true;
  });
  if (recipients.length === 0) return { recipients: [], refused };
  const key = input.key ?? crypto.randomUUID();
  const published = await publishNotification(bindings, {
    topic: "alert",
    sourceKey: `${prefix}${(await sha256Hex(key)).slice(0, 32)}`,
    recipients,
    threadId: input.threadId as ThreadId,
    actorName: install.displayName.slice(0, 128),
    subject: input.subject,
    excerpt: input.message,
    ...(input.urgent === true ? { urgent: true } : {}),
    ...(input.ask === undefined
      ? {}
      : {
          ask: {
            sender: {
              type: "plugin" as const,
              id: install.pluginId,
              name: install.displayName.slice(0, 128),
            },
            key: input.ask.id,
            ...(input.ask.deadline === undefined
              ? {}
              : { deadline: input.ask.deadline }),
          },
        }),
  });
  return { ...published, refused };
};
