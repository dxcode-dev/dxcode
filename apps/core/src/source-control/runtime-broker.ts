import { PersistenceUnavailable } from "@dx/domain";
import { type Config, Effect, type Layer } from "effect";
import { sourceControlLogger } from "../logging.js";
import { SourceAudit, SourceAuditD1 } from "./audit.js";
import { sourceAccessDenied } from "./authority.js";
import type { SourceControlRegistry } from "./provider-registry.js";
import {
  type SourceAuthorizationPolicy,
  SourceRuntimeBroker,
  type SourceRuntimeBrokerShape,
} from "./runtime.js";

/**
 * The broker for credentialed source commands in any Thread: it reads the
 * provider of the Thread's source and hands the command to that provider's
 * broker. A Thread without a connected source is refused.
 */
export const sourceRuntimeBroker = (input: {
  readonly db: D1Database;
  readonly registry: SourceControlRegistry;
  readonly authorizationPolicy: Layer.Layer<
    SourceAuthorizationPolicy,
    Config.ConfigError
  >;
}): SourceRuntimeBrokerShape => {
  const brokers = new Map<string, SourceRuntimeBrokerShape>();
  return SourceRuntimeBroker.of({
    withCommandEnvironment: (
      read,
      request,
      callback,
      targetProviderRepositoryId,
    ) =>
      Effect.gen(function* () {
        const { threadId, ownerUserId: actorUserId } = read.thread;
        const source = yield* Effect.tryPromise({
          try: () =>
            input.db
              .prepare(
                "SELECT provider FROM thread_source_snapshot WHERE thread_id = ?",
              )
              .bind(threadId)
              .first<{ provider: string }>(),
          catch: (cause) =>
            PersistenceUnavailable.new(
              { operation: "source-control.runtime-broker.provider" },
              cause,
            ),
        });
        const adapter =
          source === null
            ? undefined
            : input.registry.adapterFor(source.provider);
        if (adapter === undefined) {
          // A Thread without a connected source (none, or a public `git`
          // locator) has no authority to lease from. It is refused and
          // audited as the broker refuses any command without authority.
          const denial = sourceAccessDenied("stale-snapshot", "rebind");
          const record = {
            operationId: `sco_${crypto.randomUUID()}`,
            occurredAt: new Date().toISOString(),
            actorUserId,
            threadId,
            requestedCapabilities: [request.operation],
            credentialClass: "none" as const,
            invocationSource: request.invocationSource,
            outcome: "denied" as const,
            reason: denial.reason,
            durationMs: 0,
          };
          sourceControlLogger.info("Source-control operation settled.", {
            operationId: record.operationId,
            actorUserId,
            threadId,
            requestedCapabilities: record.requestedCapabilities,
            credentialClass: record.credentialClass,
            invocationSource: record.invocationSource,
            outcome: record.outcome,
            reason: record.reason,
            durationMs: record.durationMs,
          });
          yield* Effect.gen(function* () {
            yield* (yield* SourceAudit).record(record);
          }).pipe(Effect.provide(SourceAuditD1(input.db)));
          return yield* denial;
        }
        let broker = brokers.get(adapter.descriptor.provider);
        if (broker === undefined) {
          broker = adapter.runtimeBroker(input.authorizationPolicy);
          brokers.set(adapter.descriptor.provider, broker);
        }
        return yield* broker.withCommandEnvironment(
          read,
          request,
          callback,
          targetProviderRepositoryId,
        );
      }),
  });
};
