import type { DeclaredChannelData, StartAccountLinkData } from "@dx/api";
import type { UserId } from "@dx/domain";
import { Context, Effect, Layer, Schema } from "effect";
import type { Bindings } from "../http/types.js";
import { notificationLogger } from "../logging.js";
import {
  declaredChannels,
  type ProviderRow,
  personalProviders,
  providerName,
  runProviderEvent,
} from "./channels/plugin-channel.js";

/**
 * Linked accounts: a person's identity on an outside service, the address
 * of a channel kind on `account` (wiki/plugin-api-design.md, "`people` and
 * `accounts`"). Each half is vouched for by the side that can:
 *
 * - dx: a link completes only for a `linkId` dx made when the person
 *   pressed Connect in their signed-in session, for the one install that
 *   provides the kind for them, within 15 minutes. A plugin cannot attach
 *   an identity to anyone who did not ask.
 * - the plugin: the outside service told it who signed in, or who sent the
 *   code. dx takes its word for the identity.
 *
 * An identity is one person's per install that vouched for it (owner,
 * 2026-12-02): two installs may each link `T1:U42`, so a stranger's own
 * plugin cannot take an identity from anyone else's. Only the install that
 * linked an account delivers to it, and only while it runs for the person;
 * a link whose install stopped running stays listed, so the person can
 * remove it. The identity is stored as the person's address of that kind
 * (`person_address`, migration 0255), confirmed when linked.
 *
 * Example: Arjun presses Connect Slack. dx makes `lnk_…` and asks the
 * Slack plugin (`account.link`), which answers with its sign-in URL. Slack
 * sends Arjun back to the plugin's trigger, which calls
 * `ctx.accounts.complete({ linkId, externalId: "T1:U42", label: "@arjun" })`
 * and redirects him to Settings, where Slack now reads "@arjun".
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
  readonly label: string | null;
  readonly confirmed_at: string;
  readonly linked_by_plugin_id: string | null;
}

/**
 * The person's linked accounts, each with whether the install that linked
 * it still runs for them, which is when it delivers.
 */
const linkedAccounts = async (
  db: D1Database,
  userId: UserId,
): Promise<ReadonlyArray<LinkedRow & { readonly active: boolean }>> => {
  const rows = (
    await db
      .prepare(
        `SELECT kind, label, confirmed_at, linked_by_plugin_id
           FROM person_address
          WHERE user_id = ?1 AND address = 'account' AND value IS NOT NULL`,
      )
      .bind(userId)
      .all<LinkedRow>()
  ).results;
  const providers = await Promise.all(
    rows.map(({ kind }) => personalProviders(db, kind, userId)),
  );
  return rows.map((row, index) => ({
    ...row,
    active: (providers[index] ?? []).some(
      ({ id }) => id === row.linked_by_plugin_id,
    ),
  }));
};

/** The kinds whose linked account an install still delivers to. */
const linkedKinds = async (
  db: D1Database,
  userId: UserId,
): Promise<ReadonlySet<string>> =>
  new Set(
    (await linkedAccounts(db, userId))
      .filter(({ active }) => active)
      .map(({ kind }) => kind),
  );

/**
 * What the person sees for each kind declared for them, and for each
 * account they linked through an install that no longer declares its kind
 * for them, so they can remove it.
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
  const linked = new Map(accounts.map((row) => [row.kind, row]));
  const accountOf = (row: LinkedRow & { readonly active: boolean }) => ({
    account: {
      ...(row.label === null ? {} : { label: row.label }),
      linkedAt: row.confirmed_at,
      active: row.active,
    },
  });
  const listed = declared.map((channel, index) => {
    const account =
      channel.address === "account" ? linked.get(channel.kind) : undefined;
    return {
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
      })),
      ...(account === undefined ? {} : accountOf(account)),
    };
  });
  const orphaned = accounts
    .filter((row) => !declared.some(({ kind }) => kind === row.kind))
    .map((row) => ({
      kind: row.kind,
      title: row.kind,
      address: "account" as const,
      providers: [],
      ...accountOf(row),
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
 * The person pressed Connect for `kind`: dx records the request, then asks
 * the install that provides the kind for them how the person signs in.
 */
const startAccountLink = async (
  { db, runEvent, local }: AccountHandles,
  input: {
    readonly userId: UserId;
    readonly kind: string;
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
      : (await personalProviders(db, kind, userId))[0];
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
 * The identity becomes their confirmed address of the kind, replacing one
 * they linked before.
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
      `SELECT 1 FROM person_address
        WHERE kind = ?1 AND address = 'account' AND value = ?2
          AND user_id <> ?3 AND linked_by_plugin_id = ?4`,
    )
    .bind(request.kind, externalId, request.user_id, input.pluginId)
    .first();
  if (taken !== null) return { linked: false, refused: "account_taken" };
  // The link this one replaces, whose install should forget it.
  const replaced = await db
    .prepare(
      `SELECT value, linked_by_plugin_id FROM person_address
        WHERE user_id = ?1 AND kind = ?2 AND address = 'account'
          AND value IS NOT NULL`,
    )
    .bind(request.user_id, request.kind)
    .first<{ value: string; linked_by_plugin_id: string | null }>();
  const at = now.toISOString();
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO person_address
             (user_id, kind, address, value, label, linked_by_plugin_id,
              confirmed_at, updated_at)
           VALUES (?1, ?2, 'account', ?3, ?4, ?5, ?6, ?6)
           ON CONFLICT (user_id, kind) DO UPDATE SET
             address = 'account', value = excluded.value,
             label = excluded.label,
             linked_by_plugin_id = excluded.linked_by_plugin_id,
             tested_at = NULL, confirmed_at = excluded.confirmed_at,
             updated_at = excluded.updated_at`,
        )
        .bind(
          request.user_id,
          request.kind,
          externalId,
          label ?? null,
          input.pluginId,
          at,
        ),
      db
        .prepare(
          `UPDATE account_link_request SET completed_at = ?2, external_id = ?3
            WHERE id = ?1`,
        )
        .bind(input.linkId, at, externalId),
    ]);
  } catch (cause) {
    // Another person linked the same identity a moment ago.
    if (String(cause).includes("UNIQUE"))
      return { linked: false, refused: "account_taken" };
    throw cause;
  }
  notificationLogger.info("Account linked.", {
    event: "account_linked",
    pluginId: input.pluginId,
    kind: request.kind,
  });
  // Connecting again replaced an earlier link: its install hears that it
  // was removed, as it would from Remove.
  if (
    replaced !== null &&
    replaced.linked_by_plugin_id !== null &&
    (replaced.linked_by_plugin_id !== input.pluginId ||
      replaced.value !== externalId)
  )
    await tellUnlinked(runEvent, db, request.user_id, request.kind, {
      externalId: replaced.value,
      pluginId: replaced.linked_by_plugin_id,
    });
  return { linked: true, kind: request.kind };
};

/**
 * The person removes the account they linked for `kind`. The install that
 * linked it hears `account.unlinked`, when it still runs for them, so it
 * can forget its tokens. Returns the work of telling it, to run after the
 * response.
 */
const removeAccountLink = async (
  { db, runEvent }: AccountHandles,
  userId: UserId,
  kind: string,
  now = new Date(),
): Promise<Promise<void> | undefined> => {
  const linked = await db
    .prepare(
      `SELECT value, linked_by_plugin_id FROM person_address
        WHERE user_id = ?1 AND kind = ?2 AND address = 'account'
          AND value IS NOT NULL`,
    )
    .bind(userId, kind)
    .first<{ value: string; linked_by_plugin_id: string | null }>();
  if (linked === null) return undefined;
  // Only the identity read above: a link completed meanwhile stays.
  const removed = await db
    .prepare(
      `UPDATE person_address
          SET value = NULL, label = NULL, confirmed_at = NULL,
              linked_by_plugin_id = NULL, updated_at = ?4
        WHERE user_id = ?1 AND kind = ?2 AND address = 'account'
          AND value = ?3`,
    )
    .bind(userId, kind, linked.value, now.toISOString())
    .run();
  const { value: externalId, linked_by_plugin_id: pluginId } = linked;
  if (removed.meta.changes === 0) return undefined;
  // The requests that linked it keep no copy of the identity.
  await db
    .prepare(
      `DELETE FROM account_link_request
        WHERE user_id = ?1 AND kind = ?2 AND completed_at IS NOT NULL`,
    )
    .bind(userId, kind)
    .run();
  if (pluginId === null) return undefined;
  return tellUnlinked(runEvent, db, userId, kind, { externalId, pluginId });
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
  /** The kinds whose linked account an install still delivers to. */
  readonly activeKinds: (
    userId: UserId,
  ) => Effect.Effect<ReadonlySet<string>, LinkedAccountsUnavailable>;
  /** Connect: records the request and asks the provider how to sign in. */
  readonly start: (
    input: Parameters<typeof startAccountLink>[1],
  ) => Effect.Effect<StartLinkOutcome, LinkedAccountsUnavailable>;
  /** `ctx.accounts.complete` from the install dx asked. */
  readonly complete: (
    input: Parameters<typeof completeAccountLink>[1],
  ) => Effect.Effect<CompleteLinkResult, LinkedAccountsUnavailable>;
  /**
   * Removes the person's link for `kind`. Returns the work of telling the
   * install that linked it, to run after the response, or undefined.
   */
  readonly remove: (
    userId: UserId,
    kind: string,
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
        remove: (userId, kind) =>
          attempt("LinkedAccounts.remove", () =>
            removeAccountLink(handles, userId, kind),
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
