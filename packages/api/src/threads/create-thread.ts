import {
  ModelConnectionId,
  PluginThreadTypeRef,
  ProjectId,
  RunnerProfileId,
  ThreadId,
  ThreadModelSelection,
  ThreadTitle,
  ThreadVisibility,
  WorkspacePolicyDenialReason,
} from "@dx/domain";
import { Schema } from "effect";
import { defineEndpoint } from "../http/endpoint.js";
import { errorResponse } from "../http/response.js";
import { MailErrorResponseSchema, MailId } from "../mail/mail.js";
import { RunnerMachineId } from "../settings/runners.js";
import {
  SourceControlDeniedResponseSchema,
  SourceControlProviderFailureResponseSchema,
} from "../source-control/errors.js";
import { ThreadIdUnavailableResponseSchema } from "./delete-thread.js";
import { ThreadDetailDataSchema } from "./thread-data.js";

// Mirrors Flue's public DeliveredAttachment contract. Flue applies this
// per-image base64 limit on every delivery surface.
export const FLUE_MAX_IMAGE_DATA_LENGTH = 14 * 1024 * 1024;
export const MAX_IMAGES_PER_MESSAGE = 10;
/**
 * The most a request carrying inline images may send, in bytes: Thread
 * creation (`POST /v1/threads`), a send (`POST /v1/agents/dx/:threadId`),
 * and every other message to the agent's route. Core buffers and decodes the
 * whole body in one isolate, so this stays well under its memory: one image
 * at Flue's per-image limit and its text fit; ten such images do not. A
 * larger body is refused before it is parsed, with 413
 * `INITIAL_MESSAGE_TOO_LARGE` at creation and 413 `MESSAGE_TOO_LARGE`
 * otherwise. Larger images go through `/v1/attachments`, named by ID.
 */
export const MAX_INLINE_IMAGE_REQUEST_BYTES = 24 * 1024 * 1024;

/** A send or agent-route message over `MAX_INLINE_IMAGE_REQUEST_BYTES`, with 413. */
export const MessageTooLargeResponseSchema = errorResponse(
  "MESSAGE_TOO_LARGE",
  "This message is too large to send.",
);
export type MessageTooLargeResponse = typeof MessageTooLargeResponseSchema.Type;

const base64Character = (code: number) =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 43 ||
  code === 47;

const base64Whitespace = (code: number) =>
  code === 9 || code === 10 || code === 12 || code === 13 || code === 32;

const validBase64ImageData = (data: string) => {
  let characters = 0;
  let padding = 0;
  for (let index = 0; index < data.length; index++) {
    const code = data.charCodeAt(index);
    if (base64Whitespace(code)) continue;
    if (code === 61) {
      padding++;
      continue;
    }
    if (padding > 0 || !base64Character(code)) return false;
    characters++;
  }
  if (padding === 0) return characters % 4 !== 1;
  return (
    padding <= 2 &&
    (characters + padding) % 4 === 0 &&
    characters % 4 === 4 - padding
  );
};

const InitialThreadImageSchema = Schema.Struct({
  type: Schema.Literal("image"),
  data: Schema.String.check(
    Schema.isMaxLength(FLUE_MAX_IMAGE_DATA_LENGTH),
    Schema.makeFilter((data) =>
      validBase64ImageData(data)
        ? undefined
        : "Image data must be base64 encoded.",
    ),
  ),
  mimeType: Schema.String,
  filename: Schema.optional(Schema.String),
});

/** Up to ten images, each within Flue's limit, all within the request cap. */
export const InitialThreadMessageSchema = Schema.Struct({
  body: Schema.String,
  attachments: Schema.Array(InitialThreadImageSchema).check(
    Schema.isMaxLength(MAX_IMAGES_PER_MESSAGE),
    Schema.makeFilter((images) =>
      images.reduce((total, image) => total + image.data.length, 0) <=
      MAX_INLINE_IMAGE_REQUEST_BYTES
        ? undefined
        : "Inline images together must fit the request cap (MAX_INLINE_IMAGE_REQUEST_BYTES); send larger ones through /v1/attachments.",
    ),
  ),
}).check(
  Schema.makeFilter((message) => {
    if (!message.body.trim() && message.attachments.length === 0)
      return {
        path: ["body"],
        issue: "Initial messages need text or an attachment.",
      };
    return undefined;
  }),
);

export const CreateThreadRequestSchema = /* @__PURE__ */ Schema.Struct({
  projectId: Schema.optional(ProjectId),
  runnerProfileId: Schema.optional(RunnerProfileId),
  /**
   * The named Orb connection the Thread runs on ("Self-hosted Mumbai ·
   * a1.medium"), from the resolved Orb set's `connectionId`. A connection
   * the person cannot use refuses the Thread. Left out, the project's
   * connection when it names one, else the first that offers the size.
   */
  orbConnectionId: Schema.optional(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(64),
      Schema.isPattern(/^[a-z0-9][a-z0-9_-]*$/),
    ),
  ),
  /**
   * The person's paired machine a runner Thread (`rn.machine`) runs on;
   * left out, their most recently seen machine.
   */
  runnerMachineId: Schema.optional(RunnerMachineId),
  title: Schema.optional(ThreadTitle),
  selection: Schema.optional(ThreadModelSelection),
  threadId: Schema.optional(ThreadId),
  initialMessage: Schema.optional(InitialThreadMessageSchema),
  /** `false` keeps `title` as given: DxTitleAgent does not replace it. */
  generateTitle: Schema.optional(Schema.Boolean),
  /**
   * The owner's Thread whose agent starts this one. A child of a child
   * records that child's parent instead, so children never nest.
   */
  parentThreadId: Schema.optional(ThreadId),
  /**
   * The Claude Pro/Max plan a Claude Code Thread runs on, for its whole life.
   * Required when the owner has more than one enabled plan.
   */
  claudeConnectionId: Schema.optional(ModelConnectionId),
  /**
   * Who can see the Thread from its start. `workspace` shares it with the
   * owner's workspace as View, as the Share dialog does; left out, it is
   * `private`. A child takes its family's sharing, so it sets none.
   */
  visibility: Schema.optional(ThreadVisibility),
  /**
   * Starts the Thread in an installed plugin's agent mode,
   * `plugin:<plugin name>/<key>`: it runs as the plugin's agent, on the
   * agent's model when it chose one. Needs `threadId` and a first message.
   */
  pluginAgentMode: Schema.optional(
    Schema.String.check(
      Schema.isMaxLength(300),
      Schema.isPattern(/^plugin:[a-z0-9][a-z0-9.-]*\/[a-z][a-z0-9-]{0,23}$/),
    ),
  ),
  /**
   * Starts the Thread as an installed plugin's Thread type,
   * `<plugin name>/<type id>`: the plugin's view draws its main area, and
   * the chat sits beside it. Set only at creation; it never changes.
   */
  pluginThreadType: Schema.optional(PluginThreadTypeRef),
})
  .check(
    Schema.makeFilter((request) =>
      request.pluginAgentMode !== undefined &&
      (request.initialMessage === undefined || request.threadId === undefined)
        ? {
            path: ["pluginAgentMode"],
            issue:
              "A plugin agent mode's Thread starts with a message and a stable Thread identifier.",
          }
        : undefined,
    ),
  )
  .check(
    Schema.makeFilter((request) =>
      request.visibility !== undefined && request.parentThreadId !== undefined
        ? {
            path: ["visibility"],
            issue: "A child Thread shares with its family.",
          }
        : undefined,
    ),
  )
  .check(
    Schema.makeFilter((request) =>
      request.initialMessage === undefined && request.threadId === undefined
        ? undefined
        : request.initialMessage !== undefined && request.threadId !== undefined
          ? undefined
          : {
              path:
                request.initialMessage === undefined
                  ? ["initialMessage"]
                  : ["threadId"],
              issue:
                "Initial message admission requires a stable Thread identifier.",
            },
    ),
  );

export const CreateThreadResponseSchema = Schema.Struct({
  status: Schema.Literal("success"),
  data: ThreadDetailDataSchema,
  initialSubmission: Schema.optional(
    Schema.Struct({
      submissionId: Schema.String.check(Schema.isMinLength(1)),
    }),
  ),
});

export const CreateThreadInvalidRequestResponseSchema = errorResponse(
  "INVALID_REQUEST",
  "Request validation failed.",
);

export const CreateThreadProjectNotFoundResponseSchema = errorResponse(
  "PROJECT_NOT_FOUND",
  "Project not found.",
);

export const CreateThreadProjectlessForbiddenResponseSchema = errorResponse(
  "PROJECT_CREATION_FORBIDDEN",
  "Workspace policy does not allow this project.",
);

export const CreateThreadRunnerUnavailableResponseSchema = errorResponse(
  "RUNNER_PROFILE_UNAVAILABLE",
  "The selected runner profile is unavailable.",
);

/**
 * The selected Orb cannot start: its account's connection is still
 * preparing or failed, or no provider the person can use offers the size.
 * Never retried on another account.
 */
export const CreateThreadOrbUnavailableResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: Schema.Literal("ORB_UNAVAILABLE"),
    message: Schema.Literal("The selected Orb is not available."),
    requestId: Schema.String,
    /**
     * `preparing`/`failed`: the account's connection is not ready.
     * `no-provider`: no provider the person can use offers the size.
     * `size-unavailable`: the account cannot run this size (its plan
     * refused it); other sizes may run.
     * `beta-provider-off`: the size is on a beta provider (#1924) the
     * person has not turned on in Experimental Features.
     * `no-runner`: a runner Thread, and the person has no paired machine
     * (or named one that is not theirs).
     */
    reason: Schema.Literals([
      "preparing",
      "failed",
      "no-provider",
      "size-unavailable",
      "beta-provider-off",
      "no-runner",
    ]),
    /** What to do, for a reason the person can fix. */
    detail: Schema.optional(Schema.String),
  }),
});

/** Workspace visibility needs the owner in an active workspace. */
export const CreateThreadSharingUnavailableResponseSchema =
  /* @__PURE__ */ errorResponse(
    "THREAD_SHARING_UNAVAILABLE",
    "Join or create a workspace to share Threads.",
  );

/** An External API App acts for its own Threads only and cannot share. */
export const CreateThreadSharingForbiddenResponseSchema =
  /* @__PURE__ */ errorResponse(
    "THREAD_SHARING_FORBIDDEN",
    "Only a signed-in person can share a Thread.",
  );

export const CreateThreadPersistenceUnavailableResponseSchema = errorResponse(
  "PERSISTENCE_UNAVAILABLE",
  "Persistence is temporarily unavailable.",
);

export const CreateThreadModelRouteUnavailableResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: Schema.Literal("MODEL_NOT_SERVED"),
    message: Schema.Literal("The selected model is not currently served."),
    requestId: Schema.String,
    model: Schema.String,
    reason: Schema.Literals(["no-connection", "disabled", "unknown-model"]),
  }),
});

/**
 * The plugin agent mode asked for is not offered: no installed plugin
 * declares and registers it for the person, or it may no longer run agents.
 */
/** The plugin Thread type asked for is not one the person may start. */
export const CreateThreadPluginThreadTypeUnavailableResponseSchema =
  Schema.Struct({
    status: Schema.Literal("error"),
    data: Schema.Struct({
      code: Schema.Literal("PLUGIN_THREAD_TYPE_UNAVAILABLE"),
      message: Schema.String,
      requestId: Schema.String,
    }),
  });

export const CreateThreadPluginAgentModeUnavailableResponseSchema =
  Schema.Struct({
    status: Schema.Literal("error"),
    data: Schema.Struct({
      code: Schema.Literal("PLUGIN_AGENT_MODE_UNAVAILABLE"),
      message: Schema.String,
      requestId: Schema.String,
    }),
  });

/** The Claude plan cannot be used, or is used up. */
export const CreateThreadClaudePlanRefusedResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: Schema.Literals(["CLAUDE_PLAN_UNAVAILABLE", "CLAUDE_PLAN_USED_UP"]),
    message: Schema.String,
    requestId: Schema.String,
    /** When a used-up plan resets. */
    resetsAt: Schema.optional(Schema.String),
  }),
});

export const CreateThreadInitialAdmissionUnavailableResponseSchema =
  errorResponse(
    "INITIAL_ADMISSION_UNAVAILABLE",
    "The initial prompt could not be accepted. Please retry.",
  );

/** Flue refused the first message itself; retrying it unchanged fails again. */
export const CreateThreadInitialMessageRejectedResponseSchema = errorResponse(
  "INITIAL_MESSAGE_REJECTED",
  "The first message could not be accepted.",
);

export const CreateThreadInitialMessageTooLargeResponseSchema = errorResponse(
  "INITIAL_MESSAGE_TOO_LARGE",
  "The first message is too large.",
);

/** The Thread's agent already holds a different first message. */
export const CreateThreadInitialSubmissionConflictResponseSchema =
  errorResponse(
    "INITIAL_SUBMISSION_CONFLICT",
    "This Thread already has a different first message.",
  );

/** The Thread's agent was already started by another request. */
export const CreateThreadAlreadyStartedResponseSchema = errorResponse(
  "THREAD_ALREADY_STARTED",
  "This Thread has already started.",
);

export const CreateThreadPolicyDeniedResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: Schema.Literal("WORKSPACE_POLICY_DENIED"),
    message: Schema.Literal("Workspace policy does not allow this Thread."),
    requestId: Schema.String,
    reason: WorkspacePolicyDenialReason,
  }),
});

export type CreateThreadResponse = typeof CreateThreadResponseSchema.Encoded;
export type CreateThreadInvalidRequestResponse =
  typeof CreateThreadInvalidRequestResponseSchema.Type;
export type CreateThreadProjectNotFoundResponse =
  typeof CreateThreadProjectNotFoundResponseSchema.Type;
export type CreateThreadPersistenceUnavailableResponse =
  typeof CreateThreadPersistenceUnavailableResponseSchema.Type;
export type InitialThreadMessage = typeof InitialThreadMessageSchema.Type;

/** Every error `POST /v1/threads` answers on purpose. */
export const CreateThreadRefusals = [
  { status: 400, schema: CreateThreadInvalidRequestResponseSchema },
  {
    status: 422,
    schema: CreateThreadPluginThreadTypeUnavailableResponseSchema,
  },
  { status: 422, schema: CreateThreadPluginAgentModeUnavailableResponseSchema },
  { status: 404, schema: CreateThreadProjectNotFoundResponseSchema },
  { status: 422, schema: CreateThreadModelRouteUnavailableResponseSchema },
  { status: 400, schema: CreateThreadClaudePlanRefusedResponseSchema },
  // CLAUDE_PLAN_USED_UP; CLAUDE_PLAN_UNAVAILABLE is 400.
  { status: 409, schema: CreateThreadClaudePlanRefusedResponseSchema },
  { status: 409, schema: ThreadIdUnavailableResponseSchema },
  {
    status: 503,
    schema: CreateThreadInitialAdmissionUnavailableResponseSchema,
  },
  { status: 422, schema: CreateThreadInitialMessageRejectedResponseSchema },
  { status: 413, schema: CreateThreadInitialMessageTooLargeResponseSchema },
  { status: 409, schema: CreateThreadInitialSubmissionConflictResponseSchema },
  { status: 409, schema: CreateThreadAlreadyStartedResponseSchema },
  { status: 403, schema: CreateThreadPolicyDeniedResponseSchema },
  { status: 403, schema: CreateThreadProjectlessForbiddenResponseSchema },
  { status: 409, schema: CreateThreadOrbUnavailableResponseSchema },
  { status: 409, schema: CreateThreadSharingUnavailableResponseSchema },
  { status: 403, schema: CreateThreadSharingForbiddenResponseSchema },
  { status: 409, schema: CreateThreadRunnerUnavailableResponseSchema },
  { status: 503, schema: CreateThreadPersistenceUnavailableResponseSchema },
  { status: 409, schema: SourceControlDeniedResponseSchema },
  { status: 503, schema: SourceControlProviderFailureResponseSchema },
];

export const CreateThreadEndpoint = defineEndpoint({
  id: "threads.create",
  summary: "Start a Thread",
  method: "POST",
  path: "/v1/threads",
  body: CreateThreadRequestSchema,
  success: CreateThreadResponseSchema,
  successStatus: 201,
  refusals: CreateThreadRefusals,
});

/** Mail's own refusals before it hands the request to `POST /v1/threads`. */
const mailStartThreadRefusals = [
  // MAIL_INVALID_REQUEST
  { status: 400, schema: MailErrorResponseSchema },
  // MAIL_FORBIDDEN
  { status: 403, schema: MailErrorResponseSchema },
  // MAIL_DISABLED, MAIL_NOT_FOUND
  { status: 404, schema: MailErrorResponseSchema },
  // MAIL_USERNAME_REQUIRED
  { status: 409, schema: MailErrorResponseSchema },
];

/**
 * Start thread on an email: the New Thread request, which Mail sends to
 * `POST /v1/threads` with the email in its first message, answering as that
 * route does.
 */
export const StartMailThreadEndpoint = defineEndpoint({
  id: "mail.startThread",
  summary: "Start a Thread from an email",
  method: "POST",
  path: "/v1/mailbox/messages/:id/start-thread",
  params: Schema.Struct({ id: MailId }),
  body: CreateThreadRequestSchema,
  success: CreateThreadResponseSchema,
  successStatus: 201,
  refusals: [...mailStartThreadRefusals, ...CreateThreadRefusals],
});
