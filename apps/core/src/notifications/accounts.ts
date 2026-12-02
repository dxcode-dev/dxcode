import type { DeclaredChannelData, StartAccountLinkData } from "@dx/api";
import type { UserId } from "@dx/domain";
import { Context, Effect, Layer, Schema } from "effect";
import { CHANNEL_THREAD_NOTICE } from "../conversations/sharing.js";
import type { Bindings } from "../http/types.js";
import { notificationLogger } from "../logging.js";
import {
  declaredChannels,
  type ProviderRow,
  personalProviders,
  providerName,
  providerReceives,
  runProviderEvent,
} from "./channels/plugin-channel.js";

/**
 * Linked accounts: a person's identity on an outside service, the address
 * of a channel kind on `account` (wiki/plugin-api-design.md, "`people` and
 * `accounts`"). Each half is vouched for by the side that can:
 *
 * - dx: a link completes only for a `linkId` dx made when the person
 *   pressed Connect in their signed-in session, for the install they
 *   chose among those that provide the kind for them, within 15 minutes.
 *   A plugin cannot attach an identity to anyone who did not ask.
 * - the plugin: the outside service told it who signed in, or who sent the
 *   code. dx takes its word for the identity.
 *
 * An identity is one person's per install that vouched for it (owner,
 * 2026-12-02): two installs may each link `T1:U42`, so a stranger's own
 * plugin cannot take an identity from anyone else's. A person holds one
 * link per install and kind (`linked_account`, migration 0256), so someone
 * in two workspaces that each run Slack links once through each. Only the
 * install that linked an account delivers to it, and only while it runs
 * for the person; a link whose install stopped running stays listed, so
 * the person can remove it.
 *
 * Example: Arjun presses Connect on Acme's Slack. dx makes `lnk_…` and asks
 * that install (`account.link`), which answers with its sign-in URL. Slack
 * sends Arjun back to the plugin's trigger, which calls
 * `ctx.accounts.complete({ linkId, externalId: "T1:U42", label: "@arjun" })`
 * and redirects him to Settings, where Acme's Slack now reads "@arjun".
 * Connecting Beta's Slack later adds a second link; Acme's stays.
 */

/**
 * What linked accounts read: D1, and a way to run a provider install's
 * `account.link` or `account.unlinked` handler. Built from `env` at one
 * place, `LinkedAccounts.fromEnv`; nothing below takes `Bindings`.
 */
export interface AccountHandles {
  readonly db: D1Database;
  readonly runEvent: (
    provider: ProviderRow,
    event: "account.link" | "account.unlinked",
    payload: unknown,
    timeoutMs?: number,
  ) => Promise<unknown>;
  /** Local development: a plugin may send people to an http sign-in. */
  readonly local: boolean;
}

/** How long a person has to finish a link. */
const LINK_TTL_MS = 15 * 60_000;
/** How many links a person may have open at once. */
const MAX_OPEN_LINKS = 5;
/** How long the plugin has to say how to link. */
const LINK_TIMEOUT_MS = 20_000;

interface LinkedRow {
  readonly kind: string;
  readonly plugin_id: string;
  readonly label: string | null;
  readonly linked_at: string;
}

type Linked = LinkedRow & {
  readonly active: boolean;
  /** The install's name while it runs for the person. */
  readonly name?: string;
};

/**
 * The person's linked accounts, each with whether the install that linked
 * it still runs for them, which is when it delivers.
 */
const linkedAccounts = async (
  db: D1Database,
  userId: UserId,
): Promise<ReadonlyArray<Linked>> => {
  const rows = (
    await db
      .prepare(
        `SELECT kind, plugin_id, label, linked_at FROM linked_account
          WHERE user_id = ?1 ORDER BY kind, linked_at, plugin_id`,
      )
      .bind(userId)
      .all<LinkedRow>()
  ).results;
  const kinds = [...new Set(rows.map(({ kind }) => kind))];
  const providers = new Map(
    await Promise.all(
      kinds.map(
        async (kind) =>
          [kind, await personalProviders(db, kind, userId)] as const,
      ),
    ),
  );
  return rows.map((row) => {
    const by = providers.get(row.kind)?.find(({ id }) => id === row.plugin_id);
    return by === undefined
      ? { ...row, active: false }
      : { ...row, active: true, name: providerName(by) };
  });
};

/** The kinds with a linked account an install still delivers to. */
const linkedKinds = async (
  db: D1Database,
  userId: UserId,
): Promise<ReadonlySet<string>> =>
  new Set(
    (await linkedAccounts(db, userId))
      .filter(({ active }) => active)
      .map(({ kind }) => kind),
  );

/** A linked account as Settings lists it. */
const accountData = (row: Linked) => ({
  pluginId: row.plugin_id,
  ...(row.name === undefined ? {} : { name: row.name }),
  ...(row.label === null ? {} : { label: row.label }),
  linkedAt: row.linked_at,
  active: row.active,
});

/**
 * What the person sees for each kind declared for them, with every account
 * they linked for it, one per install, and for each kind they linked
 * through installs that no longer declare it for them, so they can remove
 * those links.
 */
const channelsState = async (
  db: D1Database,
  userId: UserId,
): Promise<ReadonlyArray<DeclaredChannelData>> => {
  const declared = await declaredChannels(db, userId);
  const [providers, accounts] = await Promise.all([
    Promise.all(
      declared.map(({ kind }) => personalProviders(db, kind, userId)),
    ),
    linkedAccounts(db, userId),
  ]);
  const linkedOf = (kind: string) =>
    accounts.filter((row) => row.kind === kind).map(accountData);
  const listed = declared.map((channel, index) => ({
    ...channel,
    providers: (providers[index] ?? []).map((provider) => ({
      pluginId: provider.id,
      name: providerName(provider),
      scope:
        provider.scope === "workspace"
          ? ("workspace" as const)
          : ("personal" as const),
      ...(provider.workspace_name === null
        ? {}
        : { workspaceName: provider.workspace_name.slice(0, 256) }),
      // Told once, here: a channel's Thread is shared with the workspace.
      ...(channel.address === "account" &&
      provider.scope === "workspace" &&
      providerReceives(provider, channel.kind)
        ? { conversationNotice: CHANNEL_THREAD_NOTICE }
        : {}),
    })),
    ...(channel.address === "account"
      ? { accounts: linkedOf(channel.kind) }
      : {}),
  }));
  const orphaned = [
    ...new Set(
      accounts
        .map(({ kind }) => kind)
        .filter((kind) => !declared.some((channel) => channel.kind === kind)),
    ),
  ].map((kind) => ({
    kind,
    title: kind,
    address: "account" as const,
    providers: [],
    accounts: linkedOf(kind),
  }));
  return [...listed, ...orphaned];
};

export type StartLinkOutcome =
  | { readonly ok: true; readonly data: StartAccountLinkData }
  | {
      readonly ok: false;
      readonly refused: "unavailable" | "too_many" | "failed";
    };

/**
 * The person pressed Connect for `kind` on one install: dx records the
 * request, then asks that install how the person signs in. The install
 * must provide the kind for them now, so no one links through a workspace
 * they left.
 */
const startAccountLink = async (
  { db, runEvent, local }: AccountHandles,
  input: {
    readonly userId: UserId;
    readonly kind: string;
    /** The install to link through, one of the kind's providers. */
    readonly pluginId: string;
    readonly name: string;
    /** Where the plugin sends the person back to, such as Settings. */
    readonly returnUrl: string;
  },
  now = new Date(),
): Promise<StartLinkOutcome> => {
  const { userId, kind } = input;
  const declared = (await declaredChannels(db, userId)).find(
    (channel) => channel.kind === kind && channel.address === "account",
  );
  const provider =
    declared === undefined
      ? undefined
      : (await personalProviders(db, kind, userId)).find(
          ({ id }) => id === input.pluginId,
        );
  if (provider === undefined) return { ok: false, refused: "unavailable" };
  const linkId = `lnk_${crypto.randomUUID().replaceAll("-", "")}`;
  const expiresAt = new Date(now.getTime() + LINK_TTL_MS).toISOString();
  // A finished or lapsed request is kept no longer than the next start, and
  // the new one is recorded only while fewer than five are open, in one
  // statement, so starts at once cannot pass the cap together.
  const [, inserted] = await db.batch([
    db
      .prepare(
        `DELETE FROM account_link_request
          WHERE user_id = ?1 AND (completed_at IS NOT NULL OR expires_at <= ?2)`,
      )
      .bind(userId, now.toISOString()),
    db
      .prepare(
        `INSERT INTO account_link_request
           (id, user_id, kind, plugin_id, created_at, expires_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6
          WHERE (SELECT COUNT(*) FROM account_link_request
                  WHERE user_id = ?2) < ?7`,
      )
      .bind(
        linkId,
        userId,
        kind,
        provider.id,
        now.toISOString(),
        expiresAt,
        MAX_OPEN_LINKS,
      ),
  ]);
  if ((inserted?.meta.changes ?? 0) === 0)
    return { ok: false, refused: "too_many" };
  let answer: unknown;
  try {
    answer = await runEvent(
      provider,
      "account.link",
      {
        linkId,
        kind,
        person: { name: input.name },
        returnUrl: input.returnUrl,
        expiresAt,
      },
      LINK_TIMEOUT_MS,
    );
  } catch (cause) {
    notificationLogger.warn("A plugin did not say how to link an account.", {
      event: "account_link_threw",
      pluginId: provider.id,
      kind,
      reason: (cause instanceof Error ? cause.message : String(cause)).slice(
        0,
        300,
      ),
    });
  }
  const how = linkAnswer(answer, local);
  if (how === undefined) {
    await db
      .prepare("DELETE FROM account_link_request WHERE id = ?1")
      .bind(linkId)
      .run();
    return { ok: false, refused: "failed" };
  }
  return { ok: true, data: { ...how, expiresAt } };
};

/**
 * The plugin's answer to `account.link`: an https URL to send the person
 * to, or a code and what to do with it. Anything else is a failure.
 */
const linkAnswer = (
  answer: unknown,
  local: boolean,
):
  | { readonly redirect: string }
  | { readonly code: string; readonly instructions: string }
  | undefined => {
  if (typeof answer !== "object" || answer === null) return undefined;
  const value = answer as Record<string, unknown>;
  if (typeof value.redirect === "string" && value.redirect.length <= 2048) {
    try {
      const url = new URL(value.redirect);
      if (url.protocol === "https:" || (local && url.protocol === "http:"))
        return { redirect: url.href };
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (
    typeof value.code === "string" &&
    value.code.length >= 1 &&
    value.code.length <= 64 &&
    typeof value.instructions === "string" &&
    value.instructions.trim().length >= 1 &&
    value.instructions.length <= 300
  )
    return { code: value.code, instructions: value.instructions.trim() };
  return undefined;
};

export type CompleteLinkResult =
  | { readonly linked: true; readonly kind: string }
  | {
      readonly linked: false;
      readonly refused: "link_not_found" | "link_expired" | "account_taken";
    };

/**
 * `ctx.accounts.complete`: the install dx asked confirms who the person is.
 * The identity becomes their link of the kind through that install,
 * replacing one they linked through it before. Links through other
 * installs stay.
 */
const completeAccountLink = async (
  { db, runEvent }: AccountHandles,
  input: {
    readonly pluginId: string;
    readonly linkId: string;
    readonly externalId: string;
    readonly label?: string | undefined;
  },
  now = new Date(),
): Promise<CompleteLinkResult> => {
  const externalId = input.externalId.trim();
  const label = input.label?.trim().slice(0, 128) || undefined;
  if (
    externalId.length === 0 ||
    externalId.length > 256 ||
    !/^lnk_[0-9a-f]{32}$/.test(input.linkId)
  )
    return { linked: false, refused: "link_not_found" };
  const request = await db
    .prepare(
      `SELECT user_id, kind, expires_at, completed_at, external_id
         FROM account_link_request WHERE id = ?1 AND plugin_id = ?2`,
    )
    .bind(input.linkId, input.pluginId)
    .first<{
      user_id: UserId;
      kind: string;
      expires_at: string;
      completed_at: string | null;
      external_id: string | null;
    }>();
  if (request === null) return { linked: false, refused: "link_not_found" };
  // The same link again, as a retried callback sends it, changes nothing.
  if (request.completed_at !== null)
    return request.external_id === externalId
      ? { linked: true, kind: request.kind }
      : { linked: false, refused: "link_not_found" };
  if (request.expires_at <= now.toISOString())
    return { linked: false, refused: "link_expired" };
  const taken = await db
    .prepare(
      `SELECT 1 FROM linked_account
        WHERE plugin_id = ?1 AND kind = ?2 AND external_id = ?3
          AND user_id <> ?4`,
    )
    .bind(input.pluginId, request.kind, externalId, request.user_id)
    .first();
  if (taken !== null) return { linked: false, refused: "account_taken" };
  const at = now.toISOString();
  // One transaction: claim the request while it is still open, read the
  // link through this install that this one replaces, then write the link
  // only if the claim was this call's. Two completes of one request write
  // once; two links through one install that finish together each see the
  // one before, so the install hears every identity it lost.
  let claimed: D1Result | undefined;
  let previous: D1Result<{ external_id: string }> | undefined;
  try {
    [claimed, previous] = (await db.batch([
      db
        .prepare(
          `UPDATE account_link_request SET completed_at = ?2, external_id = ?3
            WHERE id = ?1 AND completed_at IS NULL`,
        )
        .bind(input.linkId, at, externalId),
      db
        .prepare(
          `SELECT external_id FROM linked_account
            WHERE user_id = ?1 AND plugin_id = ?2 AND kind = ?3`,
        )
        .bind(request.user_id, input.pluginId, request.kind),
      db
        .prepare(
          `INSERT INTO linked_account
             (user_id, plugin_id, kind, external_id, label, linked_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6
            WHERE EXISTS (SELECT 1 FROM account_link_request
                           WHERE id = ?7 AND completed_at = ?6
                             AND external_id = ?4)
           ON CONFLICT (user_id, plugin_id, kind) DO UPDATE SET
             external_id = excluded.external_id, label = excluded.label,
             linked_at = excluded.linked_at`,
        )
        .bind(
          request.user_id,
          input.pluginId,
          request.kind,
          externalId,
          label ?? null,
          at,
          input.linkId,
        ),
    ])) as [D1Result, D1Result<{ external_id: string }>, D1Result];
  } catch (cause) {
    // Another person linked the same identity a moment ago; the request
    // stays open, as the whole batch rolled back.
    if (String(cause).includes("UNIQUE"))
      return { linked: false, refused: "account_taken" };
    throw cause;
  }
  if ((claimed?.meta.changes ?? 0) === 0) {
    // Another complete of this request won: the same identity is linked.
    const done = await db
      .prepare("SELECT external_id FROM account_link_request WHERE id = ?1")
      .bind(input.linkId)
      .first<{ external_id: string | null }>();
    return done?.external_id === externalId
      ? { linked: true, kind: request.kind }
      : { linked: false, refused: "link_not_found" };
  }
  const replaced = previous?.results[0] ?? null;
  notificationLogger.info("Account linked.", {
    event: "account_linked",
    pluginId: input.pluginId,
    kind: request.kind,
  });
  // Connecting again through the same install replaced an earlier
  // identity: the install hears that it was removed, as it would from
  // Remove.
  if (replaced !== null && replaced.external_id !== externalId)
    await tellUnlinked(runEvent, db, request.user_id, request.kind, {
      externalId: replaced.external_id,
      pluginId: input.pluginId,
    });
  return { linked: true, kind: request.kind };
};

/**
 * The person removes the account they linked for `kind` through one
 * install. That install hears `account.unlinked`, when it still runs for
 * them, so it can forget its tokens. Returns the work of telling it, to
 * run after the response.
 */
const removeAccountLink = async (
  { db, runEvent }: AccountHandles,
  userId: UserId,
  kind: string,
  pluginId: string,
): Promise<Promise<void> | undefined> => {
  // The identity deleted, read in the same statement, so a link completed
  // meanwhile is the one removed and the install hears the right one.
  const removed = await db
    .prepare(
      `DELETE FROM linked_account
        WHERE user_id = ?1 AND plugin_id = ?2 AND kind = ?3
        RETURNING external_id`,
    )
    .bind(userId, pluginId, kind)
    .first<{ external_id: string }>();
  if (removed === null) return undefined;
  // The requests that linked it keep no copy of the identity.
  await db
    .prepare(
      `DELETE FROM account_link_request
        WHERE user_id = ?1 AND plugin_id = ?2 AND kind = ?3
          AND completed_at IS NOT NULL`,
    )
    .bind(userId, pluginId, kind)
    .run();
  return tellUnlinked(runEvent, db, userId, kind, {
    externalId: removed.external_id,
    pluginId,
  });
};

/**
 * Whether `pluginId` runs for the person and provides `kind` for them now:
 * the install that linked an account acts for it only then.
 */
const installReaches = async (
  db: D1Database,
  input: {
    readonly pluginId: string;
    readonly kind: string;
    readonly userId: UserId;
  },
): Promise<boolean> =>
  (await personalProviders(db, input.kind, input.userId)).some(
    ({ id }) => id === input.pluginId,
  );

/**
 * The person who linked `externalId` for `kind` through `pluginId`, while
 * that install still runs for them; otherwise undefined. The install is the
 * caller's own, never one a plugin names: another install's link of the
 * same identity is never read (linked_account_identity_idx).
 */
const linkedPerson = async (
  db: D1Database,
  input: {
    readonly pluginId: string;
    readonly kind: string;
    readonly externalId: string;
  },
): Promise<UserId | undefined> => {
  const linked = await db
    .prepare(
      `SELECT user_id FROM linked_account
        WHERE plugin_id = ?1 AND kind = ?2 AND external_id = ?3`,
    )
    .bind(input.pluginId, input.kind, input.externalId)
    .first<{ user_id: UserId }>();
  if (linked === null) return undefined;
  return (await installReaches(db, {
    pluginId: input.pluginId,
    kind: input.kind,
    userId: linked.user_id,
  }))
    ? linked.user_id
    : undefined;
};

/** Linked accounts could not be read or written: no D1, or a store failure. */
export class LinkedAccountsUnavailable extends Schema.TaggedError<LinkedAccountsUnavailable>()(
  "LinkedAccountsUnavailable",
  { cause: Schema.Defect() },
) {}

export interface LinkedAccountsShape {
  /** Each kind declared for the person, with their linked accounts. */
  readonly state: (
    userId: UserId,
  ) => Effect.Effect<
    ReadonlyArray<DeclaredChannelData>,
    LinkedAccountsUnavailable
  >;
  /** The kinds with a linked account an install still delivers to. */
  readonly activeKinds: (
    userId: UserId,
  ) => Effect.Effect<ReadonlySet<string>, LinkedAccountsUnavailable>;
  /** Connect: records the request and asks the install how to sign in. */
  readonly start: (
    input: Parameters<typeof startAccountLink>[1],
  ) => Effect.Effect<StartLinkOutcome, LinkedAccountsUnavailable>;
  /** `ctx.accounts.complete` from the install dx asked. */
  readonly complete: (
    input: Parameters<typeof completeAccountLink>[1],
  ) => Effect.Effect<CompleteLinkResult, LinkedAccountsUnavailable>;
  /**
   * The person who linked an outside identity through this install, while
   * it still runs for them (`conversations.receive`).
   */
  readonly personFor: (
    input: Parameters<typeof linkedPerson>[1],
  ) => Effect.Effect<UserId | undefined, LinkedAccountsUnavailable>;
  /** Whether an install still runs for the person and provides the kind. */
  readonly reaches: (
    input: Parameters<typeof installReaches>[1],
  ) => Effect.Effect<boolean, LinkedAccountsUnavailable>;
  /**
   * Removes the person's link for `kind` through one install. Returns the
   * work of telling that install, to run after the response, or undefined.
   */
  readonly remove: (
    userId: UserId,
    kind: string,
    pluginId: string,
  ) => Effect.Effect<Promise<void> | undefined, LinkedAccountsUnavailable>;
}

const attempt = <A>(name: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new LinkedAccountsUnavailable({ cause }),
  }).pipe(Effect.withSpan(name));

/**
 * Linked accounts, Core's one way in: Settings' routes and a plugin's
 * `ctx.accounts.complete` reach them here.
 */
export class LinkedAccounts extends Context.Service<
  LinkedAccounts,
  LinkedAccountsShape
>()("@dx/core/notifications/LinkedAccounts") {
  /** Takes only the handles it reads. */
  static readonly layer = (handles: AccountHandles) =>
    Layer.succeed(
      LinkedAccounts,
      LinkedAccounts.of({
        state: (userId) =>
          attempt("LinkedAccounts.state", () =>
            channelsState(handles.db, userId),
          ),
        activeKinds: (userId) =>
          attempt("LinkedAccounts.activeKinds", () =>
            linkedKinds(handles.db, userId),
          ),
        start: (input) =>
          attempt("LinkedAccounts.start", () =>
            startAccountLink(handles, input),
          ),
        complete: (input) =>
          attempt("LinkedAccounts.complete", () =>
            completeAccountLink(handles, input),
          ),
        personFor: (input) =>
          attempt("LinkedAccounts.personFor", () =>
            linkedPerson(handles.db, input),
          ),
        reaches: (input) =>
          attempt("LinkedAccounts.reaches", () =>
            installReaches(handles.db, input),
          ),
        remove: (userId, kind, pluginId) =>
          attempt("LinkedAccounts.remove", () =>
            removeAccountLink(handles, userId, kind, pluginId),
          ),
      }),
    );

  /**
   * The one place the layer is built from `env`: D1, the plugin host that
   * runs a provider's handler, and whether this is local development.
   */
  static readonly fromEnv = (env: Bindings) =>
    env.DB === undefined
      ? Layer.succeed(
          LinkedAccounts,
          LinkedAccounts.of({
            state: () => unavailable,
            activeKinds: () => unavailable,
            start: () => unavailable,
            complete: () => unavailable,
            personFor: () => unavailable,
            reaches: () => unavailable,
            remove: () => unavailable,
          }),
        )
      : LinkedAccounts.layer({
          db: env.DB,
          runEvent: (provider, event, payload, timeoutMs) =>
            runProviderEvent(
              env,
              env.DB as D1Database,
              provider,
              event,
              payload,
              timeoutMs,
            ),
          local: env.DX_RUNTIME_MODE === "local",
        });
}

const unavailable = Effect.fail(
  new LinkedAccountsUnavailable({ cause: new Error("No D1 binding.") }),
);

/** Asks linked accounts one question from async code. */
export const askLinkedAccounts = <A>(
  layer: Layer.Layer<LinkedAccounts>,
  question: (
    accounts: LinkedAccountsShape,
  ) => Effect.Effect<A, LinkedAccountsUnavailable>,
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* question(yield* LinkedAccounts);
    }).pipe(Effect.provide(layer)),
  );

/**
 * Tells the install that linked an account it is no longer linked, when it
 * still runs for the person. Never throws.
 */
const tellUnlinked = async (
  runEvent: AccountHandles["runEvent"],
  db: D1Database,
  userId: UserId,
  kind: string,
  link: { readonly externalId: string; readonly pluginId: string },
): Promise<void> => {
  const provider = (await personalProviders(db, kind, userId)).find(
    ({ id }) => id === link.pluginId,
  );
  if (provider === undefined) return;
  await runEvent(provider, "account.unlinked", {
    kind,
    externalId: link.externalId,
  }).then(
    () => undefined,
    (cause) =>
      notificationLogger.warn("A plugin did not hear an account removed.", {
        event: "account_unlinked_threw",
        pluginId: link.pluginId,
        kind,
        reason: (cause instanceof Error ? cause.message : String(cause)).slice(
          0,
          300,
        ),
      }),
  );
};
