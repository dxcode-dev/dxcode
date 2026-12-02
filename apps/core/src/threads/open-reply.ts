import {
  CreateThreadAlreadyStartedResponseSchema,
  CreateThreadClaudePlanRefusedResponseSchema,
  CreateThreadInitialAdmissionUnavailableResponseSchema,
  CreateThreadInitialMessageRejectedResponseSchema,
  CreateThreadInitialMessageTooLargeResponseSchema,
  CreateThreadInitialSubmissionConflictResponseSchema,
  CreateThreadInvalidRequestResponseSchema,
  CreateThreadModelRouteUnavailableResponseSchema,
  CreateThreadOrbUnavailableResponseSchema,
  CreateThreadPersistenceUnavailableResponseSchema,
  CreateThreadPluginAgentModeUnavailableResponseSchema,
  CreateThreadPluginThreadTypeUnavailableResponseSchema,
  CreateThreadPolicyDeniedResponseSchema,
  CreateThreadProjectlessForbiddenResponseSchema,
  CreateThreadProjectNotFoundResponseSchema,
  CreateThreadRunnerUnavailableResponseSchema,
  CreateThreadSharingForbiddenResponseSchema,
  CreateThreadSharingUnavailableResponseSchema,
  SourceControlDeniedResponseSchema,
  SourceControlProviderFailureResponseSchema,
  ThreadIdUnavailableResponseSchema,
} from "@dx/api";
import type {
  ClaudePlanRefused,
  ModelNotServed,
  WorkspacePolicyDenied,
} from "@dx/domain";
import { Match, Schema } from "effect";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  betaProviderOffDetail,
  type OrbUnavailable,
} from "../plugins/execution/orb-providers.js";
import type {
  PluginAgentModeUnavailable,
  PluginThreadTypeUnavailable,
  ThreadOpenRefusal,
} from "./start.js";

/**
 * A refused `Threads.open`, as `POST /v1/threads` answers it: the HTTP status
 * and the response body. The route answers with it, and an in-process
 * caller reads the same status and message.
 */
export const threadOpenRefusalReply = (
  failure: ThreadOpenRefusal,
  requestId: string,
): { readonly status: ContentfulStatusCode; readonly body: unknown } =>
  Match.value(failure).pipe(
    Match.tags({
      InvalidThreadRequest: () =>
        reply(
          Schema.encodeUnknownSync(CreateThreadInvalidRequestResponseSchema)({
            status: "error",
            data: {
              code: "INVALID_REQUEST",
              message: "Request validation failed.",
              requestId,
            },
          }),
          400,
        ),
      PluginThreadTypeUnavailable: (failure: PluginThreadTypeUnavailable) =>
        reply(
          Schema.encodeUnknownSync(
            CreateThreadPluginThreadTypeUnavailableResponseSchema,
          )({
            status: "error",
            data: {
              code: "PLUGIN_THREAD_TYPE_UNAVAILABLE",
              message: failure.message,
              requestId,
            },
          }),
          422,
        ),
      PluginAgentModeUnavailable: (failure: PluginAgentModeUnavailable) =>
        reply(
          Schema.encodeUnknownSync(
            CreateThreadPluginAgentModeUnavailableResponseSchema,
          )({
            status: "error",
            data: {
              code: "PLUGIN_AGENT_MODE_UNAVAILABLE",
              message: failure.message,
              requestId,
            },
          }),
          422,
        ),
      ProjectNotFound: () =>
        reply(
          Schema.encodeUnknownSync(CreateThreadProjectNotFoundResponseSchema)({
            status: "error",
            data: {
              code: "PROJECT_NOT_FOUND",
              message: "Project not found.",
              requestId,
            },
          }),
          404,
        ),
      ModelNotServed: (failure: ModelNotServed) =>
        reply(
          Schema.encodeUnknownSync(
            CreateThreadModelRouteUnavailableResponseSchema,
          )({
            status: "error",
            data: {
              code: "MODEL_NOT_SERVED",
              message: "The selected model is not currently served.",
              requestId,
              model: failure.model,
              reason: failure.reason,
            },
          }),
          422,
        ),
      ClaudePlanRefused: (failure: ClaudePlanRefused) =>
        reply(
          Schema.encodeUnknownSync(CreateThreadClaudePlanRefusedResponseSchema)(
            {
              status: "error",
              data: {
                code:
                  failure.reason === "used-up"
                    ? "CLAUDE_PLAN_USED_UP"
                    : "CLAUDE_PLAN_UNAVAILABLE",
                message: failure.message,
                requestId,
                ...(failure.resetsAt === undefined
                  ? {}
                  : {
                      resetsAt: new Date(failure.resetsAt * 1000).toISOString(),
                    }),
              },
            },
          ),
          failure.reason === "used-up" ? 409 : 400,
        ),
      ThreadIdUnavailable: () =>
        reply(
          Schema.encodeUnknownSync(ThreadIdUnavailableResponseSchema)({
            status: "error",
            data: {
              code: "THREAD_ID_UNAVAILABLE",
              message:
                "This Thread ID belonged to a deleted Thread and cannot be reused.",
              requestId,
            },
          }),
          409,
        ),
      ThreadInitialAdmissionUnavailable: () =>
        reply(
          Schema.encodeUnknownSync(
            CreateThreadInitialAdmissionUnavailableResponseSchema,
          )({
            status: "error",
            data: {
              code: "INITIAL_ADMISSION_UNAVAILABLE",
              message:
                "The initial prompt could not be accepted. Please retry.",
              requestId,
            },
          }),
          503,
        ),
      InitialMessageRejected: () =>
        reply(
          Schema.encodeUnknownSync(
            CreateThreadInitialMessageRejectedResponseSchema,
          )({
            status: "error",
            data: {
              code: "INITIAL_MESSAGE_REJECTED",
              message: "The first message could not be accepted.",
              requestId,
            },
          }),
          422,
        ),
      InitialMessageTooLarge: () =>
        reply(
          Schema.encodeUnknownSync(
            CreateThreadInitialMessageTooLargeResponseSchema,
          )({
            status: "error",
            data: {
              code: "INITIAL_MESSAGE_TOO_LARGE",
              message: "The first message is too large.",
              requestId,
            },
          }),
          413,
        ),
      InitialSubmissionConflict: () =>
        reply(
          Schema.encodeUnknownSync(
            CreateThreadInitialSubmissionConflictResponseSchema,
          )({
            status: "error",
            data: {
              code: "INITIAL_SUBMISSION_CONFLICT",
              message: "This Thread already has a different first message.",
              requestId,
            },
          }),
          409,
        ),
      ThreadAlreadyStarted: () =>
        reply(
          Schema.encodeUnknownSync(CreateThreadAlreadyStartedResponseSchema)({
            status: "error",
            data: {
              code: "THREAD_ALREADY_STARTED",
              message: "This Thread has already started.",
              requestId,
            },
          }),
          409,
        ),
      WorkspacePolicyDenied: (denial: WorkspacePolicyDenied) =>
        reply(
          Schema.encodeUnknownSync(CreateThreadPolicyDeniedResponseSchema)({
            status: "error",
            data: {
              code: "WORKSPACE_POLICY_DENIED",
              message: "Workspace policy does not allow this Thread.",
              requestId,
              reason: denial.reason,
            },
          }),
          403,
        ),
      ProjectPolicyForbidden: () =>
        reply(
          Schema.encodeUnknownSync(
            CreateThreadProjectlessForbiddenResponseSchema,
          )({
            status: "error",
            data: {
              code: "PROJECT_CREATION_FORBIDDEN",
              message: "Workspace policy does not allow this project.",
              requestId,
            },
          }),
          403,
        ),
      SettingsScopeForbidden: () =>
        reply(
          Schema.encodeUnknownSync(
            CreateThreadProjectlessForbiddenResponseSchema,
          )({
            status: "error",
            data: {
              code: "PROJECT_CREATION_FORBIDDEN",
              message: "Workspace policy does not allow this project.",
              requestId,
            },
          }),
          403,
        ),
      OrbUnavailable: (failure: OrbUnavailable) =>
        reply(
          Schema.encodeUnknownSync(CreateThreadOrbUnavailableResponseSchema)({
            status: "error",
            data: {
              code: "ORB_UNAVAILABLE",
              message: "The selected Orb is not available.",
              requestId,
              reason: failure.reason,
              ...(failure.reason === "beta-provider-off"
                ? { detail: betaProviderOffDetail(failure.provider) }
                : {}),
            },
          }),
          409,
        ),
      CreationSharingUnavailable: () =>
        reply(
          Schema.encodeUnknownSync(
            CreateThreadSharingUnavailableResponseSchema,
          )({
            status: "error",
            data: {
              code: "THREAD_SHARING_UNAVAILABLE",
              message: "Join or create a workspace to share Threads.",
              requestId,
            },
          }),
          409,
        ),
      CreationSharingForbidden: () =>
        reply(
          Schema.encodeUnknownSync(CreateThreadSharingForbiddenResponseSchema)({
            status: "error",
            data: {
              code: "THREAD_SHARING_FORBIDDEN",
              message: "Only a signed-in person can share a Thread.",
              requestId,
            },
          }),
          403,
        ),
      RunnerProfileUnavailable: () =>
        reply(
          Schema.encodeUnknownSync(CreateThreadRunnerUnavailableResponseSchema)(
            {
              status: "error",
              data: {
                code: "RUNNER_PROFILE_UNAVAILABLE",
                message: "The selected runner profile is unavailable.",
                requestId,
              },
            },
          ),
          409,
        ),
      RunnerProfileConfigurationUnavailable: () =>
        reply(
          Schema.encodeUnknownSync(
            CreateThreadPersistenceUnavailableResponseSchema,
          )({
            status: "error",
            data: {
              code: "PERSISTENCE_UNAVAILABLE",
              message: "Persistence is temporarily unavailable.",
              requestId,
            },
          }),
          503,
        ),
      PersistenceUnavailable: () =>
        reply(
          Schema.encodeUnknownSync(
            CreateThreadPersistenceUnavailableResponseSchema,
          )({
            status: "error",
            data: {
              code: "PERSISTENCE_UNAVAILABLE",
              message: "Persistence is temporarily unavailable.",
              requestId,
            },
          }),
          503,
        ),
      SourceControlAccessDenied: (failure) =>
        reply(
          Schema.encodeUnknownSync(SourceControlDeniedResponseSchema)({
            status: "error",
            data: {
              code: "SOURCE_AUTHORIZATION_DENIED",
              message:
                "Source access requires action before this operation can continue.",
              requestId,
              reason: failure.reason,
              action: failure.action,
            },
          }),
          409,
        ),
      SourceControlProviderFailure: (failure) =>
        reply(
          Schema.encodeUnknownSync(SourceControlProviderFailureResponseSchema)({
            status: "error",
            data: {
              code: "SOURCE_PROVIDER_UNAVAILABLE",
              message: "Source authorization could not be confirmed.",
              requestId,
              retryable: failure.retryable,
            },
          }),
          503,
        ),
    }),
    Match.exhaustive,
  );

const reply = (body: unknown, status: ContentfulStatusCode) => ({
  status,
  body,
});
