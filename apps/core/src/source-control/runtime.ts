import {
  PersistenceUnavailable,
  SourceControlAccessDenied,
  SourceControlLeaseFailure,
  SourceControlProviderFailure,
  SourceOperationRequest,
  type SourceOperationRequestType,
  type SourceOperationType,
} from "@dx/domain";
import { Context, Effect, Layer, Schema } from "effect";
import { sourceControlLogger } from "../logging.js";
import { stepTiming } from "../observability/step-timing.js";
import { SourceAudit } from "./audit.js";
import { sourceAccessDenied } from "./authority.js";
import { sourceControlDescriptors } from "./descriptors.js";
import { GitHubRuntimeAdapter } from "./github/runtime-adapter.js";
import type { SourceThreadRead } from "./provider.js";
import {
  type RuntimeSourceAuthority,
  SourceAuthorityRepository,
} from "./runtime-authority.js";

export interface SourcePolicyDecision {
  readonly access: "read" | "write";
  readonly requestedCapabilities: ReadonlyArray<SourceOperationType>;
}

export interface SourceAuthorizationPolicyShape {
  readonly authorize: (
    authority: RuntimeSourceAuthority,
    request: SourceOperationRequestType,
  ) => Effect.Effect<SourcePolicyDecision, SourceControlAccessDenied>;
}

export class SourceAuthorizationPolicy extends Context.Service<
  SourceAuthorizationPolicy,
  SourceAuthorizationPolicyShape
>()("@dx/core/source-control/SourceAuthorizationPolicy") {}

const writeOperations = new Set<SourceOperationRequestType["operation"]>([
  "contents-push",
  "pull-request-write",
  "issue-write",
  "actions-write",
  "workflow-write",
]);

export const SourceAuthorizationPolicyLive = Layer.effect(
  SourceAuthorizationPolicy,
  Effect.gen(function* () {
    return SourceAuthorizationPolicy.of({
      authorize: (authority, request) =>
        Effect.gen(function* () {
          const access = writeOperations.has(request.operation)
            ? "write"
            : "read";
          const descriptor = sourceControlDescriptors.descriptorFor(
            authority.provider,
          );
          const requiredCapability =
            access === "write" ? "runtime-write" : "runtime-read";
          if (
            descriptor?.availability !== "enabled" ||
            !descriptor.capabilities.includes(requiredCapability)
          )
            return yield* sourceAccessDenied(
              "unsupported-capability",
              "reconfigure",
            );
          return {
            access,
            requestedCapabilities: [request.operation],
          };
        }),
    });
  }),
);

type RuntimeFailure =
  | SourceControlAccessDenied
  | SourceControlProviderFailure
  | SourceControlLeaseFailure
  | PersistenceUnavailable
  | Schema.SchemaError;

export interface SourceRuntimeBrokerShape {
  /**
   * Runs `callback` with a credential for one source operation of the
   * Thread `read` names, acting as its owner. `read` is the caller's read of
   * the Thread in this request (an agent command's preflight, activation's
   * target read, the terminal's native credential check): a Thread read
   * inactive gets no credential, and source control reads no `threads` row.
   */
  readonly withCommandEnvironment: <A, E, R>(
    read: SourceThreadRead,
    request: SourceOperationRequestType,
    callback: (
      environment: Readonly<Record<string, string>>,
    ) => Effect.Effect<A, E, R>,
    targetProviderRepositoryId?: string,
  ) => Effect.Effect<A, E | RuntimeFailure, R>;
}

export class SourceRuntimeBroker extends Context.Service<
  SourceRuntimeBroker,
  SourceRuntimeBrokerShape
>()("@dx/core/source-control/SourceRuntimeBroker") {}

export const SourceRuntimeBrokerLive = (input?: {
  readonly clock?: () => Date;
}) =>
  Layer.effect(
    SourceRuntimeBroker,
    Effect.gen(function* () {
      const authorities = yield* SourceAuthorityRepository;
      const policy = yield* SourceAuthorizationPolicy;
      const github = yield* GitHubRuntimeAdapter;
      const audit = yield* SourceAudit;
      const clock = input?.clock ?? (() => new Date());
      return SourceRuntimeBroker.of({
        withCommandEnvironment: (
          read,
          unsafeRequest,
          callback,
          targetProviderRepositoryId,
        ) =>
          Effect.suspend(() => {
            const { threadId, ownerUserId: actorUserId } = read.thread;
            const operationId = `sco_${crypto.randomUUID()}`;
            const startedAt = clock();
            const timing = stepTiming(
              sourceControlLogger,
              "source_credential_timing",
              { threadId, operation: unsafeRequest.operation },
            );
            let authority: RuntimeSourceAuthority | undefined;
            let decision: SourcePolicyDecision | undefined;
            let credentialIssued = false;
            let revokeFailed = false;
            let outcome:
              | "success"
              | "denied"
              | "provider-failed"
              | "callback-failed"
              | "interrupted" = "denied";
            let reason: string | undefined;
            const operation = Effect.gen(function* () {
              const request = yield* Schema.decodeUnknownEffect(
                SourceOperationRequest,
              )(unsafeRequest);
              authority = yield* timing.stepEffect(
                "authority",
                authorities.resolve(read, request, targetProviderRepositoryId),
              );
              decision = yield* timing.stepEffect(
                "policy",
                policy.authorize(authority, request),
              );
              const initialAuthority = authority;
              return yield* Effect.acquireUseRelease(
                timing.stepEffect(
                  "acquire",
                  github.acquire(authority, decision.requestedCapabilities, {
                    issued: () => {
                      credentialIssued = true;
                    },
                    revokeFailed: () => {
                      revokeFailed = true;
                    },
                  }),
                ),
                (credential) =>
                  Effect.gen(function* () {
                    const after = yield* timing.stepEffect(
                      "reauthority",
                      authorities.resolve(
                        read,
                        request,
                        targetProviderRepositoryId,
                      ),
                    );
                    if (after.fingerprint !== initialAuthority.fingerprint)
                      return yield* new SourceControlLeaseFailure({
                        reason: "provider-authority-changed",
                        retryable: true,
                      });
                    yield* timing.stepEffect(
                      "repolicy",
                      policy.authorize(after, request),
                    );
                    return yield* timing
                      .stepEffect("callback", callback(credential.environment))
                      .pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            outcome = "success";
                          }),
                        ),
                        Effect.tapError(() =>
                          Effect.sync(() => {
                            outcome = "callback-failed";
                            reason = "callback-failed";
                          }),
                        ),
                      );
                  }),
                (credential) =>
                  timing.stepEffect("revoke", credential.revoke).pipe(
                    Effect.catch(() =>
                      Effect.sync(() => {
                        revokeFailed = true;
                      }),
                    ),
                  ),
              );
            }).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (outcome === "callback-failed") return;
                  outcome =
                    error instanceof SourceControlProviderFailure
                      ? "provider-failed"
                      : "denied";
                  reason =
                    error instanceof SourceControlAccessDenied
                      ? error.reason
                      : error instanceof SourceControlLeaseFailure
                        ? error.reason
                        : error instanceof SourceControlProviderFailure
                          ? "provider-failed"
                          : error instanceof PersistenceUnavailable
                            ? "authority-unavailable"
                            : "invalid-operation";
                }),
              ),
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  outcome = "interrupted";
                  reason = "interrupted";
                }),
              ),
            );
            return operation.pipe(
              Effect.onExit(() => {
                const completedAt = clock();
                if (revokeFailed)
                  reason =
                    reason === undefined
                      ? "token-revoke-failed"
                      : `${reason}+token-revoke-failed`;
                const record = {
                  operationId,
                  occurredAt: startedAt.toISOString(),
                  actorUserId,
                  ...(authority === undefined
                    ? {}
                    : {
                        projectId: authority.projectId,
                        provider: authority.provider,
                        providerRepositoryId: authority.providerRepositoryId,
                      }),
                  threadId,
                  requestedCapabilities: decision?.requestedCapabilities ?? [
                    unsafeRequest.operation,
                  ],
                  credentialClass: credentialIssued
                    ? ("github-app-installation" as const)
                    : ("none" as const),
                  invocationSource: unsafeRequest.invocationSource,
                  outcome,
                  ...(reason === undefined ? {} : { reason }),
                  durationMs: Math.max(
                    0,
                    completedAt.getTime() - startedAt.getTime(),
                  ),
                };
                sourceControlLogger.info("Source-control operation settled.", {
                  operationId,
                  actorUserId,
                  projectId: record.projectId,
                  threadId,
                  provider: record.provider,
                  providerRepositoryId: record.providerRepositoryId,
                  requestedCapabilities: record.requestedCapabilities,
                  credentialClass: record.credentialClass,
                  invocationSource: record.invocationSource,
                  outcome,
                  reason,
                  durationMs: record.durationMs,
                });
                return timing
                  .stepEffect("audit", audit.record(record))
                  .pipe(
                    Effect.ensuring(Effect.sync(() => timing.log(outcome))),
                  );
              }),
            );
          }),
      });
    }),
  );
