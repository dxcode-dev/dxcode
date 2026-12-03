import {
  type LimitRefusal,
  limitRefusal,
  PLUGIN_LIMITS,
  PLUGIN_REFUSALS,
  type PlainRefusal,
  type PluginRefusal,
} from "@dxcode/plugin-api";
import type { ThreadPostRefusal } from "../../threads/post-refusals.js";
import type { ThreadOpenRefusal } from "../../threads/start.js";

export type { PlainRefusal };

type RefusalPath = { readonly status: number; readonly code: string };
type RefusalAudit = Readonly<Record<string, unknown>>;

/**
 * An expected failure of a plugin operation: one of the operation's
 * `refusals` in the table (`@dxcode/plugin-api`), with the message a person
 * reads. The dispatcher answers it as `{ refused, message }`, a program as
 * its HTTP refusal, and the plugin's code receives an `Error` whose `code`
 * is the refusal. Example: `new PluginRefused("not_found", "No such ask.")`,
 * or for a limit `new PluginRefused(limitRefusal("too_large", ...))`.
 */
export class PluginRefused extends Error {
  readonly code: PluginRefusal;
  /**
   * The status and code DX_API's paths answered with before operations
   * had refusals, kept so a program built against a path sees no change.
   */
  readonly path: RefusalPath | undefined;
  /**
   * What the call's audit row records beyond the refusal, such as the
   * model a plugin asked for; never message text or secrets.
   */
  readonly audit: RefusalAudit | undefined;
  /** The limit's refusal it was built from, for a limit's. */
  readonly limit: LimitRefusal | undefined;
  constructor(
    code: PlainRefusal,
    message: string,
    path?: RefusalPath,
    audit?: RefusalAudit,
  );
  constructor(limit: LimitRefusal, path?: RefusalPath, audit?: RefusalAudit);
  constructor(
    first: PlainRefusal | LimitRefusal,
    second?: string | RefusalPath,
    third?: RefusalPath | RefusalAudit,
    fourth?: RefusalAudit,
  ) {
    const limit = typeof first === "object";
    super(limit ? first.message : (second as string));
    this.name = "PluginRefused";
    this.code = limit ? first.refusal : first;
    this.path = (limit ? second : third) as RefusalPath | undefined;
    this.audit = (limit ? third : fourth) as RefusalAudit | undefined;
    this.limit = limit ? first : undefined;
  }
}

export function refused(
  code: PlainRefusal,
  message: string,
  path?: RefusalPath,
  audit?: RefusalAudit,
): PluginRefused;
export function refused(
  limit: LimitRefusal,
  path?: RefusalPath,
  audit?: RefusalAudit,
): PluginRefused;
export function refused(
  first: PlainRefusal | LimitRefusal,
  second?: string | RefusalPath,
  third?: RefusalPath | RefusalAudit,
  fourth?: RefusalAudit,
): PluginRefused {
  return typeof first === "object"
    ? new PluginRefused(
        first,
        second as RefusalPath | undefined,
        third as RefusalAudit | undefined,
      )
    : new PluginRefused(
        first,
        second as string,
        third as RefusalPath | undefined,
        fourth,
      );
}

/**
 * A refusal another part of dx decided and worded, passed on to the plugin
 * as it is: a dx function's answer by its code (`refusalOfCode`), or a
 * Thread's refusal by its tag. Never a limit's: that part built it with
 * `limitRefusal` where the limit is checked and hands on the `LimitRefusal`
 * itself, which `refused` takes. Example:
 * `passOn(refusalOfCode(error.code), error.message)`.
 */
export const passOn = (
  code: PlainRefusal,
  message: string,
  path?: RefusalPath,
  audit?: RefusalAudit,
): PluginRefused => new PluginRefused(code, message, path, audit);

/**
 * A call's refusal as the dispatcher answered it, raised again where the
 * answer is relayed (the Orb host's process): a limit's from the
 * `LimitRefusal` the answer carries, any other by its code. A limit's code
 * without one is a bug, answered `failed`.
 */
export const refusedFromAnswer = (answer: {
  readonly refused: PluginRefusal;
  readonly message: string;
  readonly limit?: LimitRefusal;
}): PluginRefused =>
  answer.limit !== undefined
    ? new PluginRefused(answer.limit)
    : new PluginRefused(plainOrFailed(answer.refused), answer.message);

/** A code as a plain refusal; a limit's bare code is `failed`. */
const plainOrFailed = (code: PluginRefusal): PlainRefusal =>
  code === "limit_reached" || code === "too_large" ? "failed" : code;

/** A refusal code the program form's functions answer with, as a refusal. */
const SERVICE_CODES: Readonly<Record<string, PluginRefusal>> = {
  "not-granted": "not_granted",
  "no-owner": "wrong_context",
  "bad-body": "bad_input",
  "bad-key": "bad_input",
  "bad-title": "bad_input",
  "bad-project": "bad_input",
  "bad-path": "bad_input",
  "bad-value": "bad_input",
  "bad-input": "bad_input",
  "too-long": "too_large",
  "too-large": "too_large",
  "too-many-keys": "limit_reached",
  "rate-limited": "rate_limited",
  conflict: "conflict",
  "not-opened": "thread_not_found",
  "not-found": "not_found",
  "unknown-view": "not_found",
  denied: "denied",
  unavailable: "unavailable",
  busy: "busy",
  failed: "failed",
};

/**
 * A refusal from the code a dx function answered with: a refusal's own code
 * as itself, `failed` if unknown.
 */
export const refusalOfCode = (code: unknown): PluginRefusal =>
  typeof code !== "string"
    ? "failed"
    : Object.hasOwn(PLUGIN_REFUSALS, code)
      ? (code as PluginRefusal)
      : (SERVICE_CODES[code] ?? "failed");

/**
 * A code a dx function answered with, to pass on: one that names a limit
 * is `failed`, since a limit's refusal arrives as its `LimitRefusal` (such
 * as a view state's `limit`), never as a bare code with a sentence written
 * elsewhere. Example: `passOn(plainRefusalOfCode(error.code), message)`.
 */
export const plainRefusalOfCode = (code: unknown): PlainRefusal =>
  plainOrFailed(refusalOfCode(code));

/**
 * `Threads.open`'s refusal, by its tag, as the plugin refusal
 * `threads.create` answers with; every one is on its `refusals`. Its first
 * message too large is a limit's (`refusedThreadOpen`).
 */
export const THREAD_OPEN_REFUSAL = {
  InvalidThreadRequest: "bad_input",
  PluginThreadTypeUnavailable: "bad_input",
  PluginAgentModeUnavailable: "bad_input",
  ProjectNotFound: "not_found",
  ModelNotServed: "unavailable",
  // The owner's Claude plan is used up until it resets.
  ClaudePlanRefused: "rate_limited",
  ThreadIdUnavailable: "conflict",
  ThreadInitialAdmissionUnavailable: "unavailable",
  InitialMessageRejected: "bad_input",
  InitialSubmissionConflict: "conflict",
  ThreadAlreadyStarted: "conflict",
  WorkspacePolicyDenied: "denied",
  ProjectPolicyForbidden: "denied",
  SettingsScopeForbidden: "denied",
  OrbUnavailable: "unavailable",
  CreationSharingUnavailable: "unavailable",
  CreationSharingForbidden: "denied",
  RunnerProfileUnavailable: "unavailable",
  RunnerProfileConfigurationUnavailable: "unavailable",
  PersistenceUnavailable: "unavailable",
  SourceControlAccessDenied: "denied",
  SourceControlProviderFailure: "unavailable",
} as const satisfies Record<
  Exclude<ThreadOpenRefusal["_tag"], "InitialMessageTooLarge">,
  PlainRefusal
>;

/**
 * `Threads.open`'s refusal as `threads.create` answers it: its first
 * message too large is the prompt's limit, built with `limitRefusal`; any
 * other by its tag, with `message`.
 */
export const refusedThreadOpen = (
  tag: ThreadOpenRefusal["_tag"],
  message: string,
): PluginRefused =>
  tag === "InitialMessageTooLarge"
    ? new PluginRefused(
        limitRefusal(
          "too_large",
          PLUGIN_LIMITS["threads.create"].promptChars,
          (most) =>
            `dx could not start the Thread: its prompt, with the plugin's note, is over ${most} characters.`,
        ),
      )
    : new PluginRefused(THREAD_OPEN_REFUSAL[tag], message);

/**
 * `Threads.post`'s refusal as the plugin refusal `threads.post` and
 * `threads.append` answer with; every one of them is on both operations'
 * `refusals`.
 */
export const THREAD_POST_REFUSAL = {
  thread_not_found: "thread_not_found",
  // A plugin never learns a Thread was deleted; it is simply not there.
  thread_deleted: "thread_not_found",
  read_only: "read_only",
  thread_archived: "thread_archived",
  // Admission refused what the message holds: too long for a chat message,
  // or attachments it cannot take.
  rejected: "bad_input",
  // The Thread has no agent until its first message is retried.
  first_message_failed: "unavailable",
  unavailable: "unavailable",
} as const satisfies Record<ThreadPostRefusal, PluginRefusal>;

/** A plugin host's refusal reason (hosts/registry.ts) as a refusal. */
export const refusalOfHostReason = (reason: string): PlainRefusal =>
  reason === "not-declared"
    ? "not_found"
    : reason === "unavailable"
      ? "unavailable"
      : reason === "quota"
        ? "busy"
        : "call_failed";

/** Why a Thread could not be reached or posted into (thread-access.ts). */
export const refusalOfThreadAccess = (reason: string): PlainRefusal =>
  (
    ({
      not_granted: "not_granted",
      no_thread: "no_thread",
      invalid_id: "bad_input",
      invalid_options: "bad_input",
      invalid_body: "bad_input",
      out_of_reach: "thread_not_found",
      shared_family: "thread_not_found",
      view_only: "read_only",
      archived: "thread_archived",
      plugin_turn: "wrong_context",
      rate_limit: "rate_limited",
    }) as Readonly<Record<string, PlainRefusal>>
  )[reason] ?? "failed";

/** A dx route's refusal by its HTTP status, `failed` for any other. */
export const refusalOfStatus = (status: number): PlainRefusal =>
  status === 403
    ? "not_granted"
    : status === 404
      ? "not_found"
      : status === 409
        ? "conflict"
        : status === 429
          ? "rate_limited"
          : status === 503
            ? "unavailable"
            : "failed";

/** A model call's failure code (the credential coordinator's) as a refusal. */
export const refusalOfModelCode = (code: string): PlainRefusal =>
  code === "COMPLETION_IN_FLIGHT"
    ? "busy"
    : code === "CREDENTIAL_UNAVAILABLE"
      ? "unavailable"
      : code.startsWith("MODEL_CANNOT_READ")
        ? "bad_input"
        : "failed";
