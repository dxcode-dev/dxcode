import type { TriggerPluginCapabilityData } from "@dx/api";
import {
  DIRECT_TRIGGER_EVENT,
  EnvironmentVariableRepository,
  MAX_PLUGIN_TRIGGERS_PER_USER,
  type PluginTarget,
  PluginTriggerCapability,
  PluginTriggerCapabilityForbidden,
  PluginTriggerCapabilityHash,
  PluginTriggerConflict,
  type PluginTriggerId,
  PluginTriggerLimitExceeded,
  PluginTriggerRepository,
  type PluginTriggerStatus,
  StoredPluginTrigger,
  type UserId,
} from "@dx/domain";
import { Context, DateTime, Effect, Layer, Schema } from "effect";
import { encodeBase64Url } from "../../encoding/base64.js";
import {
  CODE_TRIGGER_EVENT,
  CodePluginTriggerCapabilities,
} from "../../plugins/worker-host/triggers.js";
import { SettingsAudit } from "../audit.js";
import { WorkspacePolicyService } from "../workspace-policy/service.js";
import { directTriggerCapability } from "./direct.js";

interface TriggerAuditContext {
  readonly requestId: string;
  readonly userId: UserId;
}

interface CreateTriggerInput {
  readonly pluginId: typeof import("@dx/domain").PluginId.Type;
  readonly pluginVersion: typeof import("@dx/domain").PluginVersion.Type;
  readonly capabilityName: typeof import("@dx/domain").PluginCapabilityName.Type;
  readonly hmacSecretReference?:
    | typeof import("@dx/domain").EnvironmentVariableConfigReference.Type
    | undefined;
}

/**
 * Triggers belong to a person or a workspace (`target`). Either way a
 * trigger runs as one person: whoever made it (`audit.userId`), or for a
 * direct trigger the installer.
 */
interface PluginTriggerServiceShape {
  readonly list: (
    target: PluginTarget,
  ) => ReturnType<typeof PluginTriggerRepository.Service.list>;
  readonly availableCapabilities: (
    target: PluginTarget,
  ) => Effect.Effect<ReadonlyArray<TriggerPluginCapabilityData>, unknown>;
  readonly create: (
    target: PluginTarget,
    input: CreateTriggerInput,
    audit: TriggerAuditContext,
  ) => Effect.Effect<
    {
      readonly trigger: typeof StoredPluginTrigger.Type;
      readonly capability: typeof PluginTriggerCapability.Type;
    },
    unknown
  >;
  readonly changeStatus: (
    target: PluginTarget,
    id: typeof PluginTriggerId.Type,
    status: Extract<PluginTriggerStatus, "active" | "paused">,
    audit: TriggerAuditContext,
  ) => Effect.Effect<typeof StoredPluginTrigger.Type, unknown>;
  readonly rotate: (
    target: PluginTarget,
    id: typeof PluginTriggerId.Type,
    audit: TriggerAuditContext,
  ) => Effect.Effect<
    {
      readonly trigger: typeof StoredPluginTrigger.Type;
      readonly capability: typeof PluginTriggerCapability.Type;
    },
    unknown
  >;
  readonly revoke: (
    target: PluginTarget,
    id: typeof PluginTriggerId.Type,
    audit: TriggerAuditContext,
  ) => Effect.Effect<void, unknown>;
}

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export const generatePluginTriggerCapability =
  (): typeof PluginTriggerCapability.Type =>
    Schema.decodeUnknownSync(PluginTriggerCapability)(
      `dxt_${encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`,
    );

export const hashPluginTriggerCapability = Effect.fn(
  "hashPluginTriggerCapability",
)(function* (capability: string) {
  const digest = yield* Effect.promise(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(capability)),
  );
  return yield* Schema.decodeUnknownEffect(PluginTriggerCapabilityHash)(
    bytesToHex(new Uint8Array(digest)),
  );
});

export const capabilityHashesEqual = (left: string, right: string): boolean => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
};

/**
 * Whether a listed capability is the one a trigger uses. A plugin with code
 * delivers to its install's active version, so its triggers match across
 * updates; a legacy plugin's trigger stays on the version it was made for.
 */
export const capabilityMatchesTrigger = (
  candidate: TriggerPluginCapabilityData,
  trigger: {
    readonly pluginId: string;
    readonly pluginVersion: string;
    readonly capabilityName: string;
    readonly event: string;
  },
) =>
  candidate.pluginId === trigger.pluginId &&
  candidate.capabilityName === trigger.capabilityName &&
  (candidate.version === trigger.pluginVersion ||
    ((trigger.event === CODE_TRIGGER_EVENT ||
      trigger.event === DIRECT_TRIGGER_EVENT) &&
      candidate.event === trigger.event));

/**
 * The deployment secret direct triggers derive their capability from
 * (direct.ts); undefined on a deployment without one, where none exist.
 */
export class DirectTriggerSecret extends Context.Service<
  DirectTriggerSecret,
  { readonly value: string | undefined }
>()("@dx/core/settings/triggers/DirectTriggerSecret") {}

export class PluginTriggerService extends Context.Service<
  PluginTriggerService,
  PluginTriggerServiceShape
>()("@dx/core/settings/triggers/PluginTriggerService") {
  static readonly layer = Layer.effect(
    PluginTriggerService,
    Effect.gen(function* () {
      const triggers = yield* PluginTriggerRepository;
      const environment = yield* EnvironmentVariableRepository;
      const settingsAudit = yield* SettingsAudit;
      const workspacePolicies = yield* WorkspacePolicyService;
      const codeCapabilities = yield* CodePluginTriggerCapabilities;
      const directSecret = yield* DirectTriggerSecret;

      const availableCapabilities = Effect.fn(
        "PluginTriggerService.availableCapabilities",
      )(function* (target: PluginTarget) {
        // A person's reachable installs, or a workspace's own.
        return yield* codeCapabilities.list(target);
      });

      const recordAudit = Effect.fn("PluginTriggerService.recordAudit")(
        function* (
          action: string,
          target: PluginTarget,
          triggerId: typeof PluginTriggerId.Type,
          context: TriggerAuditContext,
        ) {
          const createdAt = yield* DateTime.now;
          yield* triggers.recordAudit({
            auditId: `taud_${crypto.randomUUID()}`,
            triggerId,
            ownerUserId: context.userId,
            action,
            outcome: "success",
            requestId: context.requestId,
            createdAt,
          });
          yield* settingsAudit.record({
            action,
            scope: target.scope,
            ...(target.scope === "workspace" ? { workspaceId: target.id } : {}),
            outcome: "success",
            requestId: context.requestId,
            userId: context.userId,
            pluginTriggerId: triggerId,
          });
        },
      );

      return PluginTriggerService.of({
        list: triggers.list,
        availableCapabilities,
        create: Effect.fn("PluginTriggerService.create")(
          function* (target, input, audit) {
            // It runs as the person who makes it.
            const ownerUserId = audit.userId;
            const existing = yield* triggers.list(target);
            // Direct triggers come with installs, not people: they do not count.
            if (
              existing.filter(
                ({ status, deliveryMode }) =>
                  status !== "revoked" && deliveryMode !== "direct",
              ).length >= MAX_PLUGIN_TRIGGERS_PER_USER
            ) {
              return yield* new PluginTriggerLimitExceeded();
            }
            const capabilities = yield* availableCapabilities(target);
            const capability = capabilities.find(
              (candidate) =>
                candidate.pluginId === input.pluginId &&
                candidate.version === input.pluginVersion &&
                candidate.capabilityName === input.capabilityName &&
                candidate.deliveryMode !== "direct",
            );
            if (capability === undefined) {
              return yield* new PluginTriggerCapabilityForbidden();
            }
            if (input.hmacSecretReference !== undefined) {
              // A person's trigger signs with their secret, which their
              // workspace must allow; a workspace's with the workspace's.
              if (target.scope === "personal")
                yield* workspacePolicies.evaluateForUser(ownerUserId, {
                  kind: "secret.use-personal-override",
                });
              const variable = yield* environment
                .find(target, input.hmacSecretReference.id)
                .pipe(
                  Effect.catch(() =>
                    Effect.fail(new PluginTriggerCapabilityForbidden()),
                  ),
                );
              if (variable.kind !== "secret" || !variable.enabled) {
                return yield* new PluginTriggerCapabilityForbidden();
              }
            }
            const plaintext = generatePluginTriggerCapability();
            const capabilityHash =
              yield* hashPluginTriggerCapability(plaintext);
            const now = yield* DateTime.now;
            const trigger = yield* Schema.decodeUnknownEffect(
              Schema.toType(StoredPluginTrigger),
            )({
              id: `trg_${crypto.randomUUID()}`,
              ownerUserId,
              ...(target.scope === "workspace"
                ? { workspaceId: target.id }
                : {}),
              pluginId: capability.pluginId,
              pluginVersion: capability.version,
              capabilityName: capability.capabilityName,
              source: capability.source,
              event: capability.event,
              action: capability.action,
              idempotent: capability.idempotent,
              status: "active",
              capabilityHash,
              ...(input.hmacSecretReference === undefined
                ? {}
                : { hmacSecretReference: input.hmacSecretReference }),
              createdAt: now,
              updatedAt: now,
              rotatedAt: now,
            });
            yield* triggers
              .insert(trigger)
              .pipe(
                Effect.catchTag("PluginTriggerConflict", () =>
                  Effect.fail(new PluginTriggerConflict()),
                ),
              );
            yield* recordAudit(
              "plugin_trigger.create",
              target,
              trigger.id,
              audit,
            );
            return { trigger, capability: plaintext };
          },
        ),
        changeStatus: Effect.fn("PluginTriggerService.changeStatus")(
          function* (target, id, status, audit) {
            const current = yield* triggers.find(target, id);
            if (current.status === "revoked") {
              return yield* new PluginTriggerConflict();
            }
            if (current.status === status) return current;
            if (status === "active") {
              if (
                current.hmacSecretReference !== undefined &&
                target.scope === "personal"
              ) {
                yield* workspacePolicies.evaluateForUser(current.ownerUserId, {
                  kind: "secret.use-personal-override",
                });
              }
              const capabilities = yield* availableCapabilities(target);
              if (
                !capabilities.some((candidate) =>
                  capabilityMatchesTrigger(candidate, current),
                )
              ) {
                return yield* new PluginTriggerCapabilityForbidden();
              }
            }
            const now = yield* DateTime.now;
            yield* triggers.updateStatus(target, id, status, now);
            yield* recordAudit(`plugin_trigger.${status}`, target, id, audit);
            return yield* triggers.find(target, id);
          },
        ),
        rotate: Effect.fn("PluginTriggerService.rotate")(
          function* (target, id, audit) {
            const current = yield* triggers.find(target, id);
            if (current.status === "revoked")
              return yield* new PluginTriggerConflict();
            const now = yield* DateTime.now;
            // A direct trigger's capability follows from its rotation time,
            // so its plugin reads the new URL at once.
            const secret = directSecret.value;
            if (current.deliveryMode === "direct" && secret === undefined)
              return yield* new PluginTriggerConflict();
            const capability =
              current.deliveryMode === "direct" && secret !== undefined
                ? Schema.decodeUnknownSync(PluginTriggerCapability)(
                    yield* Effect.promise(() =>
                      directTriggerCapability(
                        secret,
                        id,
                        DateTime.formatIso(now),
                      ),
                    ),
                  )
                : generatePluginTriggerCapability();
            const hash = yield* hashPluginTriggerCapability(capability);
            yield* triggers.rotateCapability(target, id, hash, now);
            yield* recordAudit("plugin_trigger.rotate", target, id, audit);
            return {
              trigger: yield* triggers.find(target, id),
              capability,
            };
          },
        ),
        revoke: Effect.fn("PluginTriggerService.revoke")(
          function* (target, id, audit) {
            const current = yield* triggers.find(target, id);
            // A direct trigger goes with its install; pause it instead.
            if (
              current.status === "revoked" ||
              current.deliveryMode === "direct"
            )
              return yield* new PluginTriggerConflict();
            const now = yield* DateTime.now;
            yield* triggers.updateStatus(target, id, "revoked", now);
            yield* recordAudit("plugin_trigger.revoke", target, id, audit);
          },
        ),
      });
    }),
  );
}
