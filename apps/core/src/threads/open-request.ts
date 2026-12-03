import { InitialThreadMessageSchema, RunnerMachineId } from "@dx/api";
import {
  ModelConnectionId,
  PluginThreadTypeRef,
  ProjectId,
  RunnerProfileId,
  ThreadId,
  ThreadModelSelection,
  ThreadTitle,
  ThreadVisibility,
} from "@dx/domain";
import { Schema } from "effect";

/**
 * What opens a Thread, as `openThread` reads it: Core's own input, not the
 * web request. `POST /v1/threads` maps its request to it, and `Threads.open`
 * decodes its options into it, so every opener is checked by the same
 * rules.
 */
export const ThreadOpenRequest = Schema.Struct({
  /** The id to open it under; needed with a first message. */
  threadId: Schema.optional(ThreadId),
  projectId: Schema.optional(ProjectId),
  runnerProfileId: Schema.optional(RunnerProfileId),
  /** The person's paired machine a runner Thread runs on. */
  runnerMachineId: Schema.optional(RunnerMachineId),
  /** The named Orb connection the Thread runs on. */
  orbConnectionId: Schema.optional(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(64),
      Schema.isPattern(/^[a-z0-9][a-z0-9_-]*$/),
    ),
  ),
  title: Schema.optional(ThreadTitle),
  /** The title is final: no title is generated. */
  keepTitle: Schema.optional(Schema.Boolean),
  selection: Schema.optional(ThreadModelSelection),
  /** The first message, with its images. */
  message: Schema.optional(InitialThreadMessageSchema),
  /** The Thread whose agent starts this one; the child joins its family. */
  parentThreadId: Schema.optional(ThreadId),
  claudeConnectionId: Schema.optional(ModelConnectionId),
  visibility: Schema.optional(ThreadVisibility),
  /** An installed plugin's agent mode, `plugin:<plugin>/<key>`. */
  pluginAgentMode: Schema.optional(
    Schema.String.check(
      Schema.isMaxLength(300),
      Schema.isPattern(/^plugin:[a-z0-9][a-z0-9.-]*\/[a-z][a-z0-9-]{0,23}$/),
    ),
  ),
  /** An installed plugin's Thread type, `<plugin>/<type>`. */
  pluginThreadType: Schema.optional(PluginThreadTypeRef),
})
  .check(
    Schema.makeFilter((request) =>
      request.pluginAgentMode !== undefined &&
      (request.message === undefined || request.threadId === undefined)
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
      (request.message === undefined) === (request.threadId === undefined)
        ? undefined
        : {
            path: request.message === undefined ? ["message"] : ["threadId"],
            issue:
              "A first message and a stable Thread identifier come together.",
          },
    ),
  );

export type ThreadOpenRequest = typeof ThreadOpenRequest.Type;
