import { Schema } from "effect";
import { successResponse } from "../http/response.js";
import { NotificationChannelSchema } from "./notifications.js";

/**
 * The account-link confirm screen's data (wiki/plugin-api-design.md,
 * "`people` and `accounts`"). Apart from notifications.ts, which the inbox
 * loads first, so only the screen and Settings load these.
 */

/**
 * The path of the confirm screen's routes: the token of the confirm URL a
 * plugin got from `ctx.accounts.complete`, which only the browser that
 * finished the outside sign-in receives.
 */
export const AccountLinkTokenParamsSchema = Schema.Struct({
  token: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});

/**
 * Why the confirm screen links nothing. dx was shown the request once,
 * pass or fail, so a refused one never links (wiki/plugin-api-design.md,
 * "`people` and `accounts`").
 *
 * - `not_found`: no request has that confirm URL.
 * - `wrong_browser`: this browser did not press Connect for it.
 * - `wrong_account`: signed in to dx as someone other than who pressed
 *   Connect; `account` names who did.
 * - `expired`: past the link's time since Connect
 *   (`PLUGIN_LIMITS["accounts.complete"].linkMinutes`).
 * - `used`: shown or confirmed already.
 * - `not_presented`: Confirm sent without the screen shown first.
 * - `account_taken`: another person linked that identity meanwhile.
 * - `unavailable`: the install no longer provides the kind for them.
 */
export const AccountLinkRefusalSchema = Schema.Literals([
  "not_found",
  "wrong_browser",
  "wrong_account",
  "expired",
  "used",
  "not_presented",
  "account_taken",
  "unavailable",
]);

export type AccountLinkRefusal = typeof AccountLinkRefusalSchema.Type;

const AccountLinkRefusedSchema = Schema.Struct({
  state: Schema.Literal("refused"),
  reason: AccountLinkRefusalSchema,
  /** For `wrong_account`: the dx account the request belongs to. */
  account: Schema.optional(Schema.String.check(Schema.isMaxLength(320))),
  /** For `expired`: how many minutes from Connect a link has. */
  minutes: Schema.optional(Schema.Int),
});

/**
 * `GET /v1/notifications/account-links/:token`: the confirm screen's
 * question, "Link Chat account @arjun in Acme to dx account
 * cara@acme.com?", or why it links nothing. The first GET uses the
 * request up: a later one is `used`.
 */
export const PresentAccountLinkResponseSchema = successResponse(
  Schema.Union([
    Schema.Struct({
      state: Schema.Literal("confirm"),
      kind: NotificationChannelSchema,
      /** The kind's title: "Slack". */
      service: Schema.String.check(Schema.isMaxLength(48)),
      /** The install that proved the identity. */
      install: Schema.String.check(Schema.isMaxLength(128)),
      /**
       * The outside account: "@arjun in Acme" as the plugin named it, else
       * its identity on the service (`T1:U42`). Always shown.
       */
      label: Schema.String.check(Schema.isMaxLength(256)),
      /**
       * Whether the install brings messages from that account into dx
       * (`receive: true`): then what it writes there runs as this person.
       */
      receives: Schema.Boolean,
      /** The signed-in dx account the link is for: its email. */
      account: Schema.String.check(Schema.isMaxLength(320)),
    }),
    AccountLinkRefusedSchema,
  ]),
);

export type PresentAccountLinkData =
  (typeof PresentAccountLinkResponseSchema.Type)["data"];

/**
 * `GET /v1/notifications/account-links/:token/signed-out`, with no dx
 * session: a browser without the cookie Connect set uses the request up
 * (`wrong_browser`), as a signed-in one would; the browser holding it is
 * asked to sign in (`sign_in`), and the request stays open.
 */
export const SignedOutAccountLinkResponseSchema = successResponse(
  Schema.Union([
    Schema.Struct({ state: Schema.Literal("sign_in") }),
    AccountLinkRefusedSchema,
  ]),
);

export type SignedOutAccountLinkData =
  (typeof SignedOutAccountLinkResponseSchema.Type)["data"];

/**
 * `POST /v1/notifications/account-links/:token/confirm`: the person
 * pressed Confirm on the screen just shown. Linked, or why not.
 */
export const ConfirmAccountLinkResponseSchema = successResponse(
  Schema.Union([
    Schema.Struct({
      state: Schema.Literal("linked"),
      kind: NotificationChannelSchema,
      service: Schema.String.check(Schema.isMaxLength(48)),
      label: Schema.String.check(Schema.isMaxLength(256)),
    }),
    AccountLinkRefusedSchema,
  ]),
);

export type ConfirmAccountLinkData =
  (typeof ConfirmAccountLinkResponseSchema.Type)["data"];
