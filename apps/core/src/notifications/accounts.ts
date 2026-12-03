import {
  type AccountLinkRefusal,
  CHANNEL_THREAD_NOTICE,
  type ConfirmAccountLinkData,
  type DeclaredChannelData,
  type PresentAccountLinkData,
  type StartAccountLinkData,
} from "@dx/api";
import type { UserId } from "@dx/domain";
import { Context, Effect, Layer, Schema } from "effect";
import type { Context as HonoContext, MiddlewareHandler } from "hono";
import type { AppEnv, Bindings } from "../http/types.js";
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
 * Example: Arjun presses Connect on Acme's Slack. dx makes `lnk_…`, sets a
 * one-time cookie for it in his browser, and asks that install
 * (`account.link`), which answers with its sign-in URL. Slack sends Arjun
 * back to the plugin's trigger, which calls
 * `ctx.accounts.complete({ linkId, externalId: "T1:U42", label: "@arjun" })`
 * and gets a confirm URL; its page sends his browser there. dx shows "Link
 * Slack account @arjun to dx account arjun@acme.com?" only to the browser
 * holding the cookie, signed in as Arjun, and links when he presses
 * Confirm. Connecting Beta's Slack later adds a second link; Acme's stays.
 *
 * Why the confirm step: the plugin cannot tie its sign-in to the browser
 * that pressed Connect (a trigger's reply sets no cookie, and requests
 * carry none). Without it, Cara presses Connect, gets Arjun to open her
 * sign-in URL, and Arjun's Slack identity becomes hers: his messages to dx
 * land in her Threads. The confirm URL holds a token only the browser that
 * finished the sign-in receives, and the cookie only Cara's browser holds,
 * so neither alone opens the screen; the first time dx is shown the URL
 * uses it up, so Arjun's refused attempt cannot be pasted into Cara's
 * browser. A code sent to the plugin's bot has no browser round trip: it
 * links at once, and the bot names the dx account to the sender first.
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
  /** The deployment's own URL, which confirm URLs start with. */
  readonly origin: string | undefined;
}

/**
 * The cookie Connect sets in the browser that pressed it, one per link so
 * links started at once in one browser each keep theirs. It is sent only to
 * the confirm screen's routes.
 */
export const accountLinkCookie = (linkId: string) =>
  `__Secure-dx_link_${linkId.slice("lnk_".length)}`;
export const ACCOUNT_LINK_COOKIE_PATH = "/v1/notifications/account-links";
/** The web route of the confirm screen; its last segment is the token. */
const CONFIRM_PATH = "/link-account/";

/**
 * Whether `value` is exactly a confirm URL as `accounts.complete` answers
 * it on this deployment: `<origin>/link-account/<64 hex>`, with nothing
 * else. A direct trigger may redirect the browser there and nowhere else.
 */
/**
 * The deployment's origin from `DX_AUTH_URL`, as the URL standard writes it
 * (a lower-case host, no default port, no path), so a confirm URL built from
 * it is the one `isAccountLinkConfirmUrl` accepts.
 */
const deploymentOrigin = (value: string | undefined) => {
  try {
    return value?.trim() ? new URL(value.trim()).origin : undefined;
  } catch {
    return undefined;
  }
};

export const isAccountLinkConfirmUrl = (
  value: string,
  origin: string | undefined,
) => {
  if (origin === undefined) return false;
  const pattern = /^\/link-account\/[0-9a-f]{64}$/;
  try {
    const url = new URL(value);
    return (
      url.origin === new URL(origin).origin &&
      pattern.test(url.pathname) &&
      url.search === "" &&
      url.hash === "" &&
      url.username === "" &&
      url.password === "" &&
      value === `${url.origin}${url.pathname}` &&
      url.pathname.startsWith(CONFIRM_PATH)
    );
  } catch {
    return false;
  }
};

export { LINK_TTL_MS } from "./link-ttl.js";

/** The link's minutes, which an expired refusal states. */
const LINK_MINUTES = Math.round(LINK_TTL_MS / 60_000);

import { LINK_TTL_MS } from "./link-ttl.js";

/** How many links a person may have open at once. */
const MAX_OPEN_LINKS = 5;
/** How long the plugin has to say how to link. */
const LINK_TIMEOUT_MS = 20_000;

const hex = (bytes: Uint8Array) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** A random hex string of 32 bytes: a cookie value, a confirm token. */
const secret = () => hex(crypto.getRandomValues(new Uint8Array(32)));

/** What dx keeps of a secret: its SHA-256, in hex. */
const sha256 = async (value: string) =>
  hex(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
  );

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
  | {
      readonly ok: true;
      readonly data: StartAccountLinkData;
      /** The cookie's value for this browser, `accountLinkCookie(linkId)`. */
      readonly cookie: { readonly name: string; readonly value: string };
    }
  | {
      readonly ok: false;
      readonly refused:
        | "unavailable"
        | "too_many"
        | "failed"
        | "code_not_allowed";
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
  // The browser that pressed Connect gets the value; the request keeps its
  // hash, which confirming the link checks.
  const browserValue = secret();
  // A finished or lapsed request is kept no longer than the next start, and
  // the new one is recorded only while fewer than five are open, in one
  // statement, so starts at once cannot pass the cap together.
  const [, inserted] = await db.batch([
    db
      .prepare(
        `DELETE FROM account_link_request
          WHERE user_id = ?1 AND (completed_at IS NOT NULL OR expires_at <= ?2
                                  OR presented = 'refused')`,
      )
      .bind(userId, now.toISOString()),
    db
      .prepare(
        `INSERT INTO account_link_request
           (id, user_id, kind, plugin_id, created_at, expires_at, browser_hash)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?8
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
        await sha256(browserValue),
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
  // A code is taken only for a kind that only sends: the bot can name the
  // dx account only by a display name its owner edits, so for a kind whose
  // messages run as the person, a forwarded code would hand them over.
  const codeRefused =
    how !== undefined && "code" in how && providerReceives(provider, kind);
  if (how === undefined || codeRefused) {
    await db
      .prepare("DELETE FROM account_link_request WHERE id = ?1")
      .bind(linkId)
      .run();
    if (codeRefused)
      notificationLogger.warn(
        "A plugin offered a code for a kind it receives.",
        {
          event: "account_link_code_refused",
          pluginId: provider.id,
          kind,
        },
      );
    return { ok: false, refused: codeRefused ? "code_not_allowed" : "failed" };
  }
  // How the plugin links decides whether the person confirms in dx.
  await db
    .prepare("UPDATE account_link_request SET answer = ?2 WHERE id = ?1")
    .bind(linkId, "redirect" in how ? "redirect" : "code")
    .run();
  return {
    ok: true,
    data: { ...how, expiresAt },
    cookie: { name: accountLinkCookie(linkId), value: browserValue },
  };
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
  | { readonly linked: false; readonly confirmUrl: string }
  | {
      readonly linked: false;
      readonly refused:
        | "link_not_found"
        | "link_expired"
        | "account_taken"
        | "code_not_allowed";
    };

interface RequestRow {
  readonly id: string;
  readonly user_id: UserId;
  readonly kind: string;
  readonly plugin_id: string;
  readonly expires_at: string;
  readonly completed_at: string | null;
  readonly external_id: string | null;
  readonly label: string | null;
  readonly answer: "redirect" | "code" | null;
  readonly browser_hash: string | null;
  readonly presented: "shown" | "refused" | null;
}

const REQUEST_COLUMNS = `id, user_id, kind, plugin_id, expires_at, completed_at,
  external_id, label, answer, browser_hash, presented`;

/** Whether another person linked `externalId` through this install. */
const takenByOther = async (
  db: D1Database,
  request: RequestRow,
  externalId: string,
) =>
  (await db
    .prepare(
      `SELECT 1 FROM linked_account
        WHERE plugin_id = ?1 AND kind = ?2 AND external_id = ?3
          AND user_id <> ?4`,
    )
    .bind(request.plugin_id, request.kind, externalId, request.user_id)
    .first()) !== null;

/**
 * Writes the person's link through the request's install, in one
 * transaction with `claim`, the statement that marks the request completed
 * at `at` with `externalId` only while it is still open. The link is
 * written only if the claim was this call's: two writes of one request
 * write once, and two links through one install that finish together each
 * see the one before, so the install hears every identity it lost.
 * Answers `claimed: false` when another write won, or `taken` when another
 * person linked the identity a moment ago (the batch rolled back).
 */
const writeLink = async (
  { db, runEvent }: AccountHandles,
  request: RequestRow,
  link: {
    readonly externalId: string;
    readonly label: string | null;
    readonly at: string;
    /**
     * The person confirmed it on dx's screen (`confirmAccountLink`): only
     * then may the link name them as a message's sender.
     */
    readonly confirmed: boolean;
  },
  claim: D1PreparedStatement,
): Promise<"linked" | "lost" | "taken"> => {
  let claimed: D1Result | undefined;
  let previous: D1Result<{ external_id: string }> | undefined;
  try {
    [claimed, previous] = (await db.batch([
      claim,
      db
        .prepare(
          `SELECT external_id FROM linked_account
            WHERE user_id = ?1 AND plugin_id = ?2 AND kind = ?3`,
        )
        .bind(request.user_id, request.plugin_id, request.kind),
      db
        .prepare(
          `INSERT INTO linked_account
             (user_id, plugin_id, kind, external_id, label, linked_at,
              confirmed_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?8
            WHERE EXISTS (SELECT 1 FROM account_link_request
                           WHERE id = ?7 AND completed_at = ?6
                             AND external_id = ?4)
           ON CONFLICT (user_id, plugin_id, kind) DO UPDATE SET
             external_id = excluded.external_id, label = excluded.label,
             linked_at = excluded.linked_at,
             confirmed_at = excluded.confirmed_at`,
        )
        .bind(
          request.user_id,
          request.plugin_id,
          request.kind,
          link.externalId,
          link.label,
          link.at,
          request.id,
          link.confirmed ? link.at : null,
        ),
    ])) as [D1Result, D1Result<{ external_id: string }>, D1Result];
  } catch (cause) {
    if (String(cause).includes("UNIQUE")) return "taken";
    throw cause;
  }
  if ((claimed?.meta.changes ?? 0) === 0) return "lost";
  const replaced = previous?.results[0] ?? null;
  notificationLogger.info("Account linked.", {
    event: "account_linked",
    pluginId: request.plugin_id,
    kind: request.kind,
  });
  // Connecting again through the same install replaced an earlier
  // identity: the install hears that it was removed, as it would from
  // Remove.
  if (replaced !== null && replaced.external_id !== link.externalId)
    await tellUnlinked(runEvent, db, request.user_id, request.kind, {
      externalId: replaced.external_id,
      pluginId: request.plugin_id,
    });
  return "linked";
};

/**
 * `ctx.accounts.complete`: the install dx asked confirms who the person is.
 *
 * - After a code (`answer` 'code'), the identity becomes their link of the
 *   kind through that install at once, replacing one they linked through
 *   it before. Links through other installs stay.
 * - After a sign-in page, dx keeps the identity on the request and answers
 *   a confirm URL with a fresh token; the link waits for the person to
 *   confirm it (`confirmAccountLink`). Rows started before migration 0271
 *   have no answer and take this path; with no cookie hash, they never
 *   confirm, and the person presses Connect again.
 */
const completeAccountLink = async (
  handles: AccountHandles,
  input: {
    readonly pluginId: string;
    readonly linkId: string;
    readonly externalId: string;
    readonly label?: string | undefined;
  },
  now = new Date(),
): Promise<CompleteLinkResult> => {
  const { db } = handles;
  const externalId = input.externalId.trim();
  const label = input.label?.trim().slice(0, 128) || null;
  if (
    externalId.length === 0 ||
    externalId.length > 256 ||
    !/^lnk_[0-9a-f]{32}$/.test(input.linkId)
  )
    return { linked: false, refused: "link_not_found" };
  const request = await db
    .prepare(
      `SELECT ${REQUEST_COLUMNS} FROM account_link_request
        WHERE id = ?1 AND plugin_id = ?2`,
    )
    .bind(input.linkId, input.pluginId)
    .first<RequestRow>();
  if (request === null) return { linked: false, refused: "link_not_found" };
  // The same link again, as a retried callback sends it, changes nothing.
  if (request.completed_at !== null)
    return request.external_id === externalId
      ? { linked: true, kind: request.kind }
      : { linked: false, refused: "link_not_found" };
  // A confirm page dx was shown is used up, passed or refused. A request
  // with no answer yet is one the plugin is still answering, or one a
  // Worker before migration 0271 started: neither links.
  if (request.presented !== null || request.answer === null)
    return { linked: false, refused: "link_not_found" };
  if (request.expires_at <= now.toISOString())
    return { linked: false, refused: "link_expired" };
  if (await takenByOther(db, request, externalId))
    return { linked: false, refused: "account_taken" };
  const at = now.toISOString();
  if (request.answer === "code") {
    // Checked again here: the install may have gained `receive` since, or
    // stopped running for the person, when it links nothing.
    const provider = (
      await personalProviders(db, request.kind, request.user_id)
    ).find(({ id }) => id === request.plugin_id);
    if (provider === undefined)
      return { linked: false, refused: "link_not_found" };
    if (providerReceives(provider, request.kind))
      return { linked: false, refused: "code_not_allowed" };
    const written = await writeLink(
      handles,
      request,
      { externalId, label, at, confirmed: false },
      db
        .prepare(
          `UPDATE account_link_request SET completed_at = ?2, external_id = ?3
            WHERE id = ?1 AND completed_at IS NULL`,
        )
        .bind(input.linkId, at, externalId),
    );
    if (written === "taken") return { linked: false, refused: "account_taken" };
    if (written === "linked") return { linked: true, kind: request.kind };
    // Another complete of this request won: the same identity is linked.
    const done = await db
      .prepare("SELECT external_id FROM account_link_request WHERE id = ?1")
      .bind(input.linkId)
      .first<{ external_id: string | null }>();
    return done?.external_id === externalId
      ? { linked: true, kind: request.kind }
      : { linked: false, refused: "link_not_found" };
  }
  if (handles.origin === undefined)
    throw new Error("No deployment URL (DX_AUTH_URL) for the confirm page.");
  // A fresh token each call: a retried callback gets a working URL, and the
  // one before stops working. The identity, once proven, stays.
  const token = secret();
  const proven = await db
    .prepare(
      `UPDATE account_link_request
          SET external_id = ?2, label = ?3, proven_at = COALESCE(proven_at, ?4),
              confirm_hash = ?5
        WHERE id = ?1 AND completed_at IS NULL AND presented IS NULL
          AND (external_id IS NULL OR external_id = ?2)`,
    )
    .bind(input.linkId, externalId, label, at, await sha256(token))
    .run();
  if ((proven.meta.changes ?? 0) === 0)
    return { linked: false, refused: "link_not_found" };
  notificationLogger.info("Account link waits for the person to confirm.", {
    event: "account_link_proven",
    pluginId: input.pluginId,
    kind: request.kind,
  });
  return {
    linked: false,
    confirmUrl: `${handles.origin}${CONFIRM_PATH}${token}`,
  };
};

/** The request a confirm URL's token names, or null. */
const requestByToken = async (db: D1Database, token: string) =>
  /^[0-9a-f]{64}$/.test(token)
    ? db
        .prepare(
          `SELECT ${REQUEST_COLUMNS} FROM account_link_request
            WHERE confirm_hash = ?1`,
        )
        .bind(await sha256(token))
        .first<RequestRow>()
    : null;

/** The email of a dx account, as the confirm screen names it. */
const emailOf = async (db: D1Database, userId: UserId) =>
  (
    await db
      .prepare('SELECT email FROM "user" WHERE id = ?1')
      .bind(userId)
      .first<{ email: string }>()
  )?.email ?? "";

type Refused = Extract<PresentAccountLinkData, { state: "refused" }>;

/** What the confirm screen is asked about, once its checks passed. */
interface Passed {
  readonly service: string;
  readonly install: string;
  /** Whether the install brings messages from the account into dx. */
  readonly receives: boolean;
}

/**
 * The checks the confirm screen and Confirm each make, in this order:
 * unexpired; this browser holds the cookie Connect set for the request;
 * the session's person is the one who pressed Connect, else they are told
 * who did (only a browser holding the cookie learns it); the install still
 * provides the kind for them.
 */
const checkRequest = async (
  db: D1Database,
  request: RequestRow,
  input: ScreenInput,
  now: Date,
): Promise<Passed | Refused> => {
  const refused = (reason: AccountLinkRefusal): Refused => ({
    state: "refused",
    reason,
  });
  if (request.expires_at <= now.toISOString())
    return { ...refused("expired"), minutes: LINK_MINUTES };
  const cookie = input.browserValue(request.id);
  if (
    request.browser_hash === null ||
    cookie === undefined ||
    (await sha256(cookie)) !== request.browser_hash
  )
    return refused("wrong_browser");
  if (request.user_id !== input.userId)
    return {
      ...refused("wrong_account"),
      account: (await emailOf(db, request.user_id)).slice(0, 320),
    };
  const provider = (
    await personalProviders(db, request.kind, request.user_id)
  ).find(({ id }) => id === request.plugin_id);
  if (provider === undefined) return refused("unavailable");
  const declared = (await declaredChannels(db, request.user_id)).find(
    ({ kind }) => kind === request.kind,
  );
  return {
    service: (declared?.title ?? request.kind).slice(0, 48),
    install: providerName(provider).slice(0, 128),
    receives: providerReceives(provider, request.kind),
  };
};

interface ScreenInput {
  /** The signed-in person. */
  readonly userId: UserId;
  /** The confirm URL's token. */
  readonly token: string;
  /** This browser's value of a link's cookie, if it holds one. */
  readonly browserValue: (linkId: string) => string | undefined;
}

const logRefused = (request: RequestRow, step: string, reason: string) =>
  notificationLogger.info("Account link refused.", {
    event: "account_link_refused",
    step,
    reason,
    pluginId: request.plugin_id,
    kind: request.kind,
  });

/**
 * The confirm screen opened: the first time dx is shown a request's
 * confirm URL uses it up, pass or fail, so a URL refused in one browser
 * cannot be pasted into another. Only a pass lets Confirm link it.
 */
const presentAccountLink = async (
  { db }: AccountHandles,
  input: ScreenInput,
  now = new Date(),
): Promise<PresentAccountLinkData> => {
  const request = await requestByToken(db, input.token);
  if (request === null) return { state: "refused", reason: "not_found" };
  if (request.presented !== null || request.completed_at !== null) {
    logRefused(request, "present", "used");
    return { state: "refused", reason: "used" };
  }
  const verdict = await checkRequest(db, request, input, now);
  const claimed = await db
    .prepare(
      `UPDATE account_link_request SET presented = ?2, presented_at = ?3
        WHERE id = ?1 AND presented IS NULL AND completed_at IS NULL
          AND confirm_hash = ?4`,
    )
    .bind(
      request.id,
      "state" in verdict ? "refused" : "shown",
      now.toISOString(),
      await sha256(input.token),
    )
    .run();
  if ((claimed.meta.changes ?? 0) === 0) {
    logRefused(request, "present", "used");
    return { state: "refused", reason: "used" };
  }
  if ("state" in verdict) {
    logRefused(request, "present", verdict.reason);
    return verdict;
  }
  return {
    state: "confirm",
    kind: request.kind,
    service: verdict.service,
    install: verdict.install,
    label: (request.label ?? request.external_id ?? "").slice(0, 256),
    receives: verdict.receives,
    account: (await emailOf(db, input.userId)).slice(0, 320),
  };
};

export type SignedOutCheck = Refused | { readonly state: "sign_in" };

/**
 * The confirm URL opened in a browser signed out of dx. A browser without
 * the cookie Connect set uses the request up, as a signed-in one would, so
 * someone who never had a dx session cannot pass the URL on to the person
 * who pressed Connect. The browser that holds the cookie only learns to
 * sign in: the request stays open for the screen after sign-in.
 */
const checkSignedOut = async (
  { db }: AccountHandles,
  input: Omit<ScreenInput, "userId">,
  now = new Date(),
): Promise<SignedOutCheck> => {
  const request = await requestByToken(db, input.token);
  if (request === null) return { state: "refused", reason: "not_found" };
  if (request.presented !== null || request.completed_at !== null) {
    logRefused(request, "signed_out", "used");
    return { state: "refused", reason: "used" };
  }
  const cookie = input.browserValue(request.id);
  const reason: AccountLinkRefusal | undefined =
    request.expires_at <= now.toISOString()
      ? "expired"
      : request.browser_hash === null ||
          cookie === undefined ||
          (await sha256(cookie)) !== request.browser_hash
        ? "wrong_browser"
        : undefined;
  if (reason === undefined) return { state: "sign_in" };
  const claimed = await db
    .prepare(
      `UPDATE account_link_request SET presented = 'refused', presented_at = ?2
        WHERE id = ?1 AND presented IS NULL AND completed_at IS NULL`,
    )
    .bind(request.id, now.toISOString())
    .run();
  const outcome = (claimed.meta.changes ?? 0) === 0 ? "used" : reason;
  logRefused(request, "signed_out", outcome);
  return outcome === "expired"
    ? { state: "refused", reason: outcome, minutes: LINK_MINUTES }
    : { state: "refused", reason: outcome };
};

/**
 * Confirm on the screen just shown: the same checks again, then the link.
 * Any refusal uses the request up.
 */
const confirmAccountLink = async (
  handles: AccountHandles,
  input: ScreenInput,
  now = new Date(),
): Promise<ConfirmAccountLinkData> => {
  const { db } = handles;
  const request = await requestByToken(db, input.token);
  if (request === null) return { state: "refused", reason: "not_found" };
  const useUp = async (reason: AccountLinkRefusal, from: "shown" | null) => {
    const marked = await db
      .prepare(
        `UPDATE account_link_request SET presented = 'refused',
                presented_at = COALESCE(presented_at, ?2)
          WHERE id = ?1 AND completed_at IS NULL AND presented IS ?3`,
      )
      .bind(request.id, now.toISOString(), from)
      .run();
    const outcome = (marked.meta.changes ?? 0) === 0 ? "used" : reason;
    logRefused(request, "confirm", outcome);
    return outcome;
  };
  if (request.completed_at !== null || request.presented === "refused") {
    logRefused(request, "confirm", "used");
    return { state: "refused", reason: "used" };
  }
  if (request.presented === null)
    return { state: "refused", reason: await useUp("not_presented", null) };
  const verdict = await checkRequest(db, request, input, now);
  if ("state" in verdict) {
    const reason = await useUp(verdict.reason, "shown");
    return reason === verdict.reason ? verdict : { state: "refused", reason };
  }
  const externalId = request.external_id ?? "";
  const at = now.toISOString();
  const written = await writeLink(
    handles,
    request,
    { externalId, label: request.label, at, confirmed: true },
    db
      .prepare(
        `UPDATE account_link_request SET completed_at = ?2
          WHERE id = ?1 AND completed_at IS NULL AND presented = 'shown'
            AND external_id = ?3`,
      )
      .bind(request.id, at, externalId),
  );
  if (written === "taken")
    return { state: "refused", reason: await useUp("account_taken", "shown") };
  if (written === "lost") {
    logRefused(request, "confirm", "used");
    return { state: "refused", reason: "used" };
  }
  return {
    state: "linked",
    kind: request.kind,
    service: verdict.service,
    label: (request.label ?? externalId).slice(0, 256),
  };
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
 * that install still runs for them, by a link they confirmed on dx's
 * screen (decided by the owner on 2026-12-03); otherwise undefined. A code
 * link, or one an older Worker wrote, still receives notifications but
 * never names a sender. The install is the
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
        WHERE plugin_id = ?1 AND kind = ?2 AND external_id = ?3
          AND confirmed_at IS NOT NULL`,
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
  /** The confirm screen opened: shown once, to the browser that asked. */
  readonly present: (
    input: ScreenInput,
  ) => Effect.Effect<PresentAccountLinkData, LinkedAccountsUnavailable>;
  /** The confirm URL in a browser signed out of dx. */
  readonly checkSignedOut: (
    input: Omit<ScreenInput, "userId">,
  ) => Effect.Effect<SignedOutCheck, LinkedAccountsUnavailable>;
  /** Confirm on that screen: the link is written only now. */
  readonly confirm: (
    input: ScreenInput,
  ) => Effect.Effect<ConfirmAccountLinkData, LinkedAccountsUnavailable>;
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
        present: (input) =>
          attempt("LinkedAccounts.present", () =>
            presentAccountLink(handles, input),
          ),
        confirm: (input) =>
          attempt("LinkedAccounts.confirm", () =>
            confirmAccountLink(handles, input),
          ),
        checkSignedOut: (input) =>
          attempt("LinkedAccounts.checkSignedOut", () =>
            checkSignedOut(handles, input),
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
            present: () => unavailable,
            confirm: () => unavailable,
            checkSignedOut: () => unavailable,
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
          origin: deploymentOrigin(env.DX_AUTH_URL),
        });
}

export type LinkedAccountsLayer = Layer.Layer<LinkedAccounts>;

/** The request's build of linked accounts, from its `env`. */
const requestLinkedAccounts = (context: HonoContext<AppEnv>) =>
  LinkedAccounts.fromEnv(context.env);

/**
 * Builds linked accounts once where a request enters the Worker; routes
 * take it with `linkedAccountsOf`.
 */
export const provideLinkedAccounts: MiddlewareHandler<AppEnv> = async (
  context,
  next,
) => {
  context.set("linkedAccounts", requestLinkedAccounts(context));
  await next();
};

/**
 * The request's linked accounts, as `provideLinkedAccounts` built them.
 * Throws where it did not run: a route never builds its own.
 */
export const linkedAccountsOf = (
  context: HonoContext<AppEnv>,
): LinkedAccountsLayer => {
  const accounts = context.get("linkedAccounts") as
    | LinkedAccountsLayer
    | undefined;
  if (accounts === undefined)
    throw new Error("provideLinkedAccounts did not run for this request.");
  return accounts;
};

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
