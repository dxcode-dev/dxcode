import type { E2BRunnerProfileConfiguration } from "@dx/domain";
import { FlueError } from "@flue/runtime";
import type { Sandbox as E2BSandbox } from "e2b";
import { Effect, Redacted } from "effect";
import type { Bindings } from "../../http/types.js";
import { executionWorkspaceLogger } from "../../logging.js";
import { stepTiming } from "../../observability/step-timing.js";
import { decodeD1Binding } from "../../persistence/d1-binding.js";
import {
  findConnection,
  recordFullSize,
} from "../../plugins/execution/connections-d1.js";
import type {
  ExecutionContext,
  ExecutionProvider,
  ExecutionWorkspaceHandle,
} from "../../plugins/execution/provider.js";
import {
  recordRunnerUsage,
  runnerResourceAttribution,
} from "../../settings/usage/recorder.js";
import {
  assertThreadActive,
  assertThreadLifecycleState,
  atDaemonInstallationStage,
} from "../activation.js";
import {
  type DaemonGuest,
  ensureDaemonInGuest,
} from "../guest/daemon-installer.js";
import {
  type DaemonReleaseBindings,
  loadDaemonRelease,
  loadDaemonReleaseMetadata,
} from "../guest/daemon-release.js";
import { parseE2BApiUrl } from "./account.js";
import { e2b } from "./adapter.js";
import { prefetchGuestBinaries } from "./guest-prefetch.js";
import {
  type E2BSettingsBindings,
  loadE2BWorkspaceSettings,
} from "./requirements.js";
import {
  connectExistingExecutionWorkspace,
  destroyExecutionWorkspace,
  type E2BResolverApi,
  type ExecutionWorkspaceResolution,
  ExecutionWorkspaceUnavailable,
  makeConnectExistingExecutionWorkspace,
  makeD1ExecutionWorkspaceCoordinator,
  makeD1ExecutionWorkspaceStateStore,
  makeDestroyExecutionWorkspace,
  makePauseExecutionWorkspace,
  makeResolveExecutionWorkspace,
  pauseExecutionWorkspace,
  resolveExecutionWorkspace,
} from "./resolver.js";

/** An E2B sandbox as the raw workspace Core's pipeline prepares. */
interface E2BWorkspaceHandle extends ExecutionWorkspaceHandle {
  readonly guest: E2BSandbox & DaemonGuest;
}

const e2bProfile = (
  profile: ExecutionContext["profile"],
): E2BRunnerProfileConfiguration => {
  if (profile.adapter !== "e2b")
    throw new Error("E2B execution requires an E2B runner profile.");
  return profile;
};

/** E2B requirements for one operation, with the context's account key. */
/**
 * What the E2B provider reads from the deployment's bindings: its workspace
 * records, its E2B configuration and key, and the dxd release. It is handed
 * them where the Thread workspaces service is built (ExecutionWorkspaces.fromEnv).
 */
export type E2BBindings = Pick<Bindings, "DB" | "E2B_API_KEY"> &
  E2BSettingsBindings &
  DaemonReleaseBindings;

const e2bRequirements = async (
  bindings: E2BBindings,
  context: ExecutionContext,
) => {
  const profile = e2bProfile(context.profile);
  const credentials =
    context.credentials === undefined
      ? undefined
      : Redacted.value(context.credentials);
  const apiKey = credentials?.apiKey;
  if (apiKey === undefined)
    throw new Error("E2B execution requires an account key.");
  const apiUrl = parseE2BApiUrl(credentials?.apiUrl);
  if (apiUrl === null)
    throw new Error("The E2B connection's API URL is invalid.");
  const requirements = await Effect.runPromise(
    loadE2BWorkspaceSettings(bindings, profile.template),
  );
  return {
    profile,
    requirements: {
      ...requirements,
      apiKey: Redacted.make(apiKey),
      ...(apiUrl === undefined ? {} : { apiUrl }),
    },
  };
};

const observeE2BResolution =
  (
    bindings: Bindings,
    id: string,
    profile: E2BRunnerProfileConfiguration,
    requirements: {
      readonly template: string;
      readonly timeoutMs: number;
    },
    credentialScope: ExecutionContext["account"]["scope"],
  ) =>
  (observation: ExecutionWorkspaceResolution) =>
    recordRunnerUsage(bindings, {
      id: `e2b:${id}:${crypto.randomUUID()}`,
      kind: "runner",
      threadId: id,
      occurredAt: new Date().toISOString(),
      outcome: observation.outcome === "success" ? "success" : "error",
      durationMs: observation.durationMs,
      provider: "e2b",
      decision: observation.decision,
      runnerId: null,
      template: requirements.template,
      activeTimeoutMs: requirements.timeoutMs,
      // Who paid: deployment usage is dx-paid; personal and workspace keys
      // are paid by their owner (phase 5 prices it).
      credentialScope,
      resources: runnerResourceAttribution(
        profile,
        {
          ...(observation.cpuCores === null
            ? {}
            : { cpuCores: observation.cpuCores }),
          ...(observation.memoryMb === null
            ? {}
            : { memoryMb: observation.memoryMb }),
        },
        1,
      ),
    });

/**
 * The account has no template for the Thread's size, as the run's error:
 * Flue would settle it as a generic internal error, and nobody could tell
 * which provider is missing what, or how to fix it (#1936).
 */
const missingTemplateRunError = (
  cause: unknown,
  scope: ExecutionContext["account"]["scope"],
) => {
  if (
    !(cause instanceof ExecutionWorkspaceUnavailable) ||
    cause.missingTemplate === undefined
  )
    return undefined;
  executionWorkspaceLogger.error("The E2B account has no Orb template.", {
    event: "e2b_template_missing",
    template: cause.missingTemplate,
    credentialScope: scope,
  });
  return new FlueError({
    type: "orb_template_missing",
    message: "E2B has no Orb template for this size.",
    details:
      scope === "deployment"
        ? `This deployment's E2B account has no template named ${cause.missingTemplate}. Start the Thread on another Orb provider, or ask the deployment's admin to redeploy dx with E2B enabled, which builds the templates.`
        : `${scope === "workspace" ? "The workspace's" : "Your"} E2B team has no template named ${cause.missingTemplate}. ${scope === "workspace" ? "A workspace admin can reconnect" : "Reconnect"} E2B in Settings so dx builds its templates there, or start the Thread on another Orb provider.`,
    dev: "",
    meta: { code: "ORB_TEMPLATE_MISSING", template: cause.missingTemplate },
  });
};

/**
 * The server had no room for the Thread's Orb, as the run's error. The
 * connection works and stays offered: its size shows as full in the Orb
 * picker for a few minutes (`recordFullSize`), and room frees up as Orbs
 * pause.
 */
const fullRunError = async (
  cause: unknown,
  db: D1Database,
  context: ExecutionContext,
  size: string,
) => {
  if (!(cause instanceof ExecutionWorkspaceUnavailable) || cause.full !== true)
    return undefined;
  const account = context.account;
  const owner =
    account.scope === "personal"
      ? { scope: "personal" as const, targetId: account.userId }
      : account.scope === "workspace"
        ? { scope: "workspace" as const, targetId: account.workspaceId }
        : undefined;
  const key =
    owner === undefined
      ? undefined
      : {
          ...owner,
          providerId: "e2b" as const,
          ...("connectionId" in account && account.connectionId !== undefined
            ? { connectionId: account.connectionId }
            : {}),
        };
  const name =
    key === undefined
      ? undefined
      : await findConnection(db, key).then(
          (found) => found?.connection.name ?? "E2B",
          () => undefined,
        );
  if (key !== undefined)
    await recordFullSize(db, key, size, new Date().toISOString())
      .run()
      .catch(() => undefined);
  executionWorkspaceLogger.warn("The E2B server had no room for an Orb.", {
    event: "e2b_orb_full",
    credentialScope: account.scope,
    size,
  });
  return new FlueError({
    type: "orb_full",
    message: `${name ?? "This Orb server"} is full for ${size}.`,
    details: `${name ?? "The server"} has no room for another ${size} Orb right now. Pick a smaller size or another connection in the Orb picker, or try again once another Orb pauses.`,
    dev: "",
    meta: { code: "ORB_FULL", size },
  });
};

/**
 * Creates (or, after the first activation, reconnects to) the Thread's
 * sandbox, or only reconnects. Every resolution records a `runner` usage row.
 */
const openE2BWorkspace = async (
  resolvers: E2BResolvers,
  context: ExecutionContext,
  threadId: string,
  options: {
    readonly bindings: E2BBindings;
    readonly waitUntil: (work: Promise<unknown>) => void;
    readonly existingOnly: boolean;
    readonly authorize: () => Promise<void>;
    readonly observeResidency?: Parameters<
      typeof resolveExecutionWorkspace
    >[0]["observeResidency"];
  },
): Promise<E2BWorkspaceHandle> => {
  const { bindings } = options;
  const timing = stepTiming(executionWorkspaceLogger, "e2b_open_timing", {
    threadId,
    existingOnly: options.existingOnly,
  });
  const startedAt = Date.now();
  const { profile, requirements } = await timing.step("requirements", () =>
    e2bRequirements(bindings, context),
  );
  const db = await Effect.runPromise(decodeD1Binding(bindings.DB));
  const resolve = options.existingOnly
    ? resolvers.connectExisting
    : resolvers.resolve;
  const stateStore = makeD1ExecutionWorkspaceStateStore(db);
  const coordination = makeD1ExecutionWorkspaceCoordinator(db);
  const observeResolution = observeE2BResolution(
    bindings,
    threadId,
    profile,
    requirements,
    context.account.scope,
  );
  const resolution = {
    id: threadId,
    requirements,
    stateStore,
    coordination,
    observeResolution,
  };
  const sandbox = await Effect.runPromise(
    resolve({
      ...resolution,
      stateStore: {
        ...stateStore,
        read: (id) => timing.step("stateRead", () => stateStore.read(id)),
        transition: (...input) =>
          timing.step("stateTransition", () => stateStore.transition(...input)),
      },
      coordination: {
        acquire: async (key) => {
          const lease = await timing.step("lease", () =>
            coordination.acquire(key),
          );
          return {
            // The lease covers the resolution, which has ended: the Thread's
            // turn does not wait for the release to land. A release that
            // fails expires with the lease.
            release: async () => {
              const released = lease.release().catch(() =>
                executionWorkspaceLogger.warn(
                  "E2B resolution lease release could not be recorded.",
                  {
                    event: "execution_workspace_resolution_lock_release_failed",
                    threadId,
                    outcome: "error",
                  },
                ),
              );
              // A request's isolate may end once it answers: keep this alive.
              options.waitUntil(released);
            },
          };
        },
      },
      // The usage row is bookkeeping, recorded beside the turn; a failure
      // is logged as the resolver logs it.
      observeResolution: (observation) => {
        timing.set("decision", observation.decision);
        const recorded = Promise.resolve(observeResolution(observation)).catch(
          () =>
            executionWorkspaceLogger.warn(
              "E2B usage observation could not be recorded.",
              {
                event: "usage_record_failed",
                source: "e2b",
                threadId,
                decision: observation.decision,
                outcome: observation.outcome,
              },
            ),
        );
        options.waitUntil(recorded);
      },
      observePhase: (phase) => timing.set(`${phase}At`, Date.now() - startedAt),
      // A new sandbox loads its disk lazily: read the first commands'
      // binaries while the rest of the open runs.
      observeCreated: (created) =>
        options.waitUntil(prefetchGuestBinaries(created, threadId)),
      authorizeResolution: () =>
        timing.step("authorize", () => options.authorize()),
      ...(options.observeResidency === undefined
        ? {}
        : {
            observeResidency: (residency) => {
              timing.set("residency", residency);
              return options.observeResidency?.(residency);
            },
          }),
    }),
  ).then(
    (resolved) => {
      timing.log("ready");
      return resolved;
    },
    async (cause: unknown) => {
      timing.log("error");
      throw (
        missingTemplateRunError(cause, context.account.scope) ??
        (await fullRunError(cause, db, context, profile.id)) ??
        cause
      );
    },
  );
  // A sandbox paused under a running Thread (E2B's session limit, or a
  // filesystem-only snapshot that cannot auto-resume) is woken again by
  // reconnecting to it; an archived Thread is never woken this way.
  const resume = async () => {
    await Effect.runPromise(
      resolvers.connectExisting({
        ...resolution,
        authorizeResolution: () => assertThreadActive(db, threadId),
      }),
    );
  };
  return {
    guest: sandbox,
    sandbox: (cwd) => e2b(sandbox, cwd, resume).createSandbox({ id: threadId }),
    setIdleDeadline: (durationMs) => sandbox.setTimeout(durationMs),
    inactivityMs: requirements.inactivityMs,
    commandTimeoutMs: requirements.timeoutMs,
  };
};

interface E2BResolvers {
  readonly resolve: typeof resolveExecutionWorkspace;
  readonly connectExisting: typeof connectExistingExecutionWorkspace;
  readonly pause: typeof pauseExecutionWorkspace;
  readonly destroy: typeof destroyExecutionWorkspace;
}

const resolversFor = (api: E2BResolverApi | undefined): E2BResolvers =>
  api === undefined
    ? {
        resolve: (options) => resolveExecutionWorkspace(options),
        connectExisting: (options) =>
          connectExistingExecutionWorkspace(options),
        pause: (options) => pauseExecutionWorkspace(options),
        destroy: (options) => destroyExecutionWorkspace(options),
      }
    : {
        resolve: makeResolveExecutionWorkspace(api),
        connectExisting: makeConnectExistingExecutionWorkspace(api),
        pause: makePauseExecutionWorkspace(api),
        destroy: makeDestroyExecutionWorkspace(api),
      };

/**
 * The first Execution provider: E2B sandboxes. It claims
 * `execution.pause-resume` (a timeout pause keeps processes and memory):
 * archiving pauses the sandbox without its memory, and destroying kills it. Tests pass a fake control-plane API.
 */
export const makeE2BExecutionProvider = (
  settings: {
    readonly bindings: E2BBindings;
    /** How work outlives its call, handed in by the platform. */
    readonly waitUntil: (work: Promise<unknown>) => void;
  },
  api?: E2BResolverApi,
): ExecutionProvider<E2BWorkspaceHandle> => {
  let memoized: E2BResolvers | undefined;
  const resolvers = () => {
    memoized ??= resolversFor(api);
    return memoized;
  };
  return {
    workspace: {
      create: (context, { threadId }, options) =>
        openE2BWorkspace(resolvers(), context, threadId, {
          bindings: settings.bindings,
          waitUntil: settings.waitUntil,
          existingOnly: false,
          authorize: options.authorize,
          observeResidency: options.observeResidency,
        }),
      // Its resolution reads the state beside `authorize`, then resumes.
      connectAuthorizes: true,
      connect: (context, { threadId }, options) =>
        openE2BWorkspace(resolvers(), context, threadId, {
          bindings: settings.bindings,
          waitUntil: settings.waitUntil,
          existingOnly: true,
          authorize: options.authorize,
        }),
      async release(context, { threadId }, mode) {
        const { bindings } = settings;
        const { requirements } = await e2bRequirements(bindings, context);
        const db = await Effect.runPromise(decodeD1Binding(bindings.DB));
        const options = {
          id: threadId,
          requirements,
          stateStore: makeD1ExecutionWorkspaceStateStore(db),
          coordination: makeD1ExecutionWorkspaceCoordinator(db),
        };
        await Effect.runPromise(
          mode === "archive"
            ? resolvers().pause({
                ...options,
                authorizePause: () =>
                  assertThreadLifecycleState(db, threadId, "archived"),
              })
            : resolvers().destroy(options),
        );
      },
    },
    residentDaemon: {
      async install(_context, handle, input) {
        const { bindings } = settings;
        const release = await atDaemonInstallationStage(
          "release",
          loadDaemonReleaseMetadata(bindings),
        );
        let releaseLoadedAt: number | undefined;
        const guest = await ensureDaemonInGuest(handle.guest, {
          threadId: input.threadId,
          endpoint: input.endpoint,
          sha256: release.sha256,
          releaseUrl: release.url,
          credential: input.credential,
          mintCredential: input.mintCredential,
          loadBinary: async () => {
            const loaded = await atDaemonInstallationStage(
              "release",
              loadDaemonRelease(bindings),
            );
            releaseLoadedAt = Date.now();
            return loaded.binary;
          },
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        return {
          guest,
          ...(releaseLoadedAt === undefined ? {} : { releaseLoadedAt }),
        };
      },
    },
  };
};
