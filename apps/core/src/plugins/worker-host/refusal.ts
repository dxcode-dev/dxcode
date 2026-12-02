import { PLUGIN_REFUSALS, type PluginRefusal } from "@dxcode/plugin-api";
import type { ThreadPostRefusal } from "../../threads/post-refusals.js";
import type { ThreadOpenRefusal } from "../../threads/start.js";

/**
 * An expected failure of a plugin operation: one of the operation's
 * `refusals` in the table (`@dxcode/plugin-api`), with the message a person
 * reads. The dispatcher answers it as `{ refused, message }`, a program as
 * its HTTP refusal, and the plugin's code receives an `Error` whose `code`
 * is the refusal.
 */
export class PluginRefused extends Error {
  constructor(
    readonly code: PluginRefusal,
    message: string,
    /**
     * The status and code DX_API's paths answered with before operations
     * had refusals, kept so a program built against a path sees no change.
     */
    readonly path?: { readonly status: number; readonly code: string },
    /**
     * What the call's audit row records beyond the refusal, such as the
     * model a plugin asked for; never message text or secrets.
     */
    readonly audit?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "PluginRefused";
  }
}

export const refused = (
  code: PluginRefusal,
  message: string,
  path?: { readonly status: number; readonly code: string },
  audit?: Readonly<Record<string, unknown>>,
) => new PluginRefused(code, message, path, audit);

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
 * `Threads.open`'s refusal, by its tag, as the plugin refusal
 * `threads.create` answers with; every one is on its `refusals`.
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
  InitialMessageTooLarge: "too_large",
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
} as const satisfies Record<ThreadOpenRefusal["_tag"], PluginRefusal>;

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
export const refusalOfHostReason = (reason: string): PluginRefusal =>
  reason === "not-declared"
    ? "not_found"
    : reason === "unavailable"
      ? "unavailable"
      : reason === "quota"
        ? "busy"
        : "call_failed";

/** Why a Thread could not be reached or posted into (thread-access.ts). */
export const refusalOfThreadAccess = (reason: string): PluginRefusal =>
  (
    ({
      not_granted: "not_granted",
      no_thread: "no_thread",
      invalid_id: "bad_input",
      invalid_options: "bad_input",
      invalid_body: "bad_input",
      too_long: "too_large",
      out_of_reach: "thread_not_found",
      shared_family: "thread_not_found",
      view_only: "read_only",
      archived: "thread_archived",
      plugin_turn: "wrong_context",
      call_limit: "limit_reached",
      rate_limit: "rate_limited",
    }) as Readonly<Record<string, PluginRefusal>>
  )[reason] ?? "failed";

/** A dx route's refusal by its HTTP status, `failed` for any other. */
export const refusalOfStatus = (status: number): PluginRefusal =>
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
export const refusalOfModelCode = (code: string): PluginRefusal =>
  code === "COMPLETION_IN_FLIGHT"
    ? "busy"
    : code === "CREDENTIAL_UNAVAILABLE"
      ? "unavailable"
      : code.startsWith("MODEL_CANNOT_READ")
        ? "bad_input"
        : "failed";
