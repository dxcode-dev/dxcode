import type {
  FirstPartyPluginId,
  FirstPartyPluginTools,
  PluginCapabilityId,
  PluginProviderId,
  PluginScope,
} from "@dx/domain";
import { Effect, Redacted } from "effect";
import type { Bindings } from "../http/types.js";
import { loadConfigEncryptionKeyring } from "../settings/config-encryption.js";
import { recordMeteredCallSafely } from "./metering.js";
import { findProvider, isLocalRuntime } from "./registry.js";
import {
  type ResolvedCapabilities,
  resolveCapabilities,
  resolveThreadCapabilities,
} from "./resolution.js";
import { decryptPluginCredential } from "./settings-store-d1.js";
import type { DeploymentSpeechUpstream } from "./speech/deployment-speech.js";
import { registeredDeploymentSpeech } from "./speech/deployment-speech-registration.js";

export type ThreadPlugin = FirstPartyPluginTools;

/** The submission a plugin tool call belongs to. */
export interface PluginSubmission {
  readonly threadId: string;
  /** Null only outside a prompt submission. */
  readonly submissionId: string | null;
}

export interface AdmittedConfiguration {
  readonly providerId: PluginProviderId;
  readonly scope: PluginScope;
  /** Undefined for fixture and built-in providers. */
  readonly credential: Redacted.Redacted<string> | undefined;
  /** For a source-served provider (dx speech): the upstream it calls. */
  readonly upstream?: DeploymentSpeechUpstream;
}

export type PluginCallAdmission =
  | { readonly admitted: true; readonly configuration: AdmittedConfiguration }
  | {
      readonly admitted: false;
      readonly reason:
        | "thread-unavailable"
        | "not-installed"
        | "disabled"
        | "no-provider"
        | "capability-unavailable"
        | "credential-unavailable";
    }
  | {
      readonly admitted: false;
      /** The deployment's billing refused the call; `message` says why. */
      readonly reason: "balance-exhausted";
      readonly message: string;
    };

export interface PluginHostContext {
  readonly db: D1Database;
  readonly bindings: Bindings;
}

/**
 * Call-time admission. The Thread snapshot only says which tools exist; the
 * provider, credential, and credential scope are the user's current effective
 * configuration, resolved here on every call with installation, enablement,
 * and workspace policy rechecked. Switching provider or key therefore applies
 * to the next call in existing Threads. A call uses exactly the configuration
 * resolved here: if that provider fails, the host never retries the call on
 * another scope or provider.
 */
export const admitPluginCall = async (
  context: PluginHostContext,
  threadId: string,
  threadPlugin: ThreadPlugin,
  capability: PluginCapabilityId,
): Promise<PluginCallAdmission> => {
  // The Thread and everything its owner's resolution reads, in one round trip.
  const resolved = await resolveThreadCapabilities(threadId, context);
  if (resolved === undefined)
    return { admitted: false, reason: "thread-unavailable" };
  const admission = await admitResolved(
    context,
    resolved,
    threadPlugin.pluginId,
    capability,
  );
  return admission.admitted && !threadPlugin.capabilities.includes(capability)
    ? { admitted: false, reason: "capability-unavailable" }
    : admission;
};

/**
 * Call-time admission for one user outside a Thread, such as composer
 * dictation: the same per-call resolution of provider, credential, and scope.
 */
export const admitUserPluginCall = async (
  context: PluginHostContext,
  userId: string,
  pluginId: FirstPartyPluginId,
  capability: PluginCapabilityId,
): Promise<PluginCallAdmission> =>
  admitResolved(
    context,
    await resolveCapabilities({ userId }, context),
    pluginId,
    capability,
  );

const admitResolved = async (
  context: PluginHostContext,
  resolved: ResolvedCapabilities,
  pluginId: FirstPartyPluginId,
  capability: PluginCapabilityId,
): Promise<PluginCallAdmission> => {
  const state = resolved.plugins.find(({ plugin }) => plugin.id === pluginId);
  if (state === undefined) return { admitted: false, reason: "not-installed" };
  const resolution = state.resolution;
  if (resolution.status === "disabled")
    return { admitted: false, reason: "disabled" };
  if (resolution.status !== "active")
    return { admitted: false, reason: "no-provider" };
  if (!resolution.capabilities.includes(capability))
    return { admitted: false, reason: "capability-unavailable" };
  const { providerId, scope } = resolution.provider;
  if (scope === "deployment") {
    if (providerId === "fixture" || providerId === "quickjs")
      return {
        admitted: true,
        configuration: { providerId, scope, credential: undefined },
      };
    const provider = findProvider(state.plugin, providerId);
    if (provider?.deploymentSource === true)
      return admitSourced(context, resolved.userId, providerId);
    const secret =
      provider?.deploymentSecret !== undefined
        ? (context.bindings[provider.deploymentSecret] ?? "").trim()
        : "";
    return secret === ""
      ? { admitted: false, reason: "credential-unavailable" }
      : {
          admitted: true,
          configuration: {
            providerId,
            scope,
            credential: Redacted.make(secret),
          },
        };
  }
  const setting =
    scope === "personal" ? state.personalSetting : state.workspaceSetting;
  const configuration = setting?.configuration;
  if (setting === undefined || configuration == null)
    return { admitted: false, reason: "credential-unavailable" };
  try {
    const keyring = await Effect.runPromise(
      loadConfigEncryptionKeyring(context.bindings),
    );
    const credential = await decryptPluginCredential(keyring, {
      ...setting,
      configuration,
    });
    return {
      admitted: true,
      configuration: {
        providerId,
        scope,
        credential: Redacted.make(credential),
      },
    };
  } catch {
    return { admitted: false, reason: "credential-unavailable" };
  }
};

/**
 * A source-served deployment provider (dx speech): the serving upstream,
 * its key, and the deployment's billing admission, read now, so a change
 * an admin makes applies to the next call.
 */
const admitSourced = async (
  context: PluginHostContext,
  userId: string,
  providerId: PluginProviderId,
): Promise<PluginCallAdmission> => {
  const source = registeredDeploymentSpeech;
  const upstream = await source.load(context.db).catch(() => undefined);
  if (upstream === undefined)
    return { admitted: false, reason: "credential-unavailable" };
  const admission = await source.admit(context.db, userId);
  if ("reason" in admission)
    return {
      admitted: false,
      reason: "balance-exhausted",
      message: admission.reason,
    };
  const key = await source
    .key(context.db, context.bindings, upstream.id)
    .catch(() => undefined);
  return key === undefined
    ? { admitted: false, reason: "credential-unavailable" }
    : {
        admitted: true,
        configuration: {
          providerId,
          scope: "deployment",
          credential: Redacted.make(key),
          upstream,
        },
      };
};

/** Counts provider requests for one call; providers report into it. */
export interface PluginCallMeter {
  readonly add: (units: number) => void;
}

/**
 * Runs one provider call for an admitted configuration and records a
 * metered row when the provider was actually reached (units > 0), whether
 * the call succeeded or failed.
 */
export const meterPluginCall = async <T>(
  context: PluginHostContext,
  threadId: string,
  submissionId: string | null,
  threadPlugin: ThreadPlugin,
  capability: PluginCapabilityId,
  configuration: AdmittedConfiguration,
  run: (meter: PluginCallMeter) => Promise<T>,
): Promise<T> => {
  let units = 0;
  const startedAt = Date.now();
  // Local runtime substitutes fixtures for external providers only.
  const providerId =
    isLocalRuntime(context.bindings) && configuration.providerId !== "quickjs"
      ? "fixture"
      : configuration.providerId;
  const record = (outcome: "success" | "error") =>
    units === 0
      ? Promise.resolve()
      : recordMeteredCallSafely(context.db, threadId, {
          pluginId: threadPlugin.pluginId,
          providerId,
          capability,
          credentialScope: configuration.scope,
          unit: "request",
          units,
          outcome,
          durationMs: Math.max(0, Date.now() - startedAt),
          submissionId,
        });
  try {
    const value = await run({
      add: (count) => {
        units += count;
      },
    });
    await record("success");
    return value;
  } catch (error) {
    await record("error");
    throw error;
  }
};
