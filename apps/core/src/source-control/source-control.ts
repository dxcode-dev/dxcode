import type { SourceWorkspaceRepository } from "@dx/domain";
import { Context, Effect, Layer } from "effect";
import type { Context as HonoContext } from "hono";
import type { AppEnv, Bindings } from "../http/types.js";
import { sourceControlLogger } from "../logging.js";
import {
  type AdmissionHandles,
  type AuthorizedSource,
  authorizeProjectSource,
  authorizeRunStart,
  authorizeSource,
  type ProjectSourceInput,
  type ReadFilesRequest,
  readProjectRepository,
  type SourceOwner,
} from "./admission.js";
import {
  bindingGrantLive,
  type GrantAuthorityValues,
  type MemberGrantValues,
  memberGrantLive,
  projectGrantLive,
} from "./authority-sql.js";
import { loadSourceWorkspaceConfiguration } from "./configuration.js";
import { connectedProviders } from "./connected.js";
import type {
  GitProviderClient,
  ProviderRepository,
  ProviderTokenSet,
  SettingsConnection,
} from "./connection.js";
import { IntegrationProviderRequestFailed } from "./connection.js";
import {
  providerDeploymentSettings,
  sourceControlDeployments,
  sourceControlReadinessCategories,
} from "./deployments.js";
import {
  defaultSourceControlProvider,
  issueItemUrl,
  issueRowsDefaultProvider,
  issueToolProviders,
  linkedSourceControlFacts,
  publicFilesProvider,
  repositoryUrlProvider,
  sourceControlDescriptors,
  sourceControlFacts,
} from "./descriptors.js";
import {
  ownerlessGitHosts,
  type ThreadGitHost,
  threadGitHosts,
} from "./git-hosts.js";
import { githubToken } from "./github/issue-events.js";
import type { IssueEvents } from "./issue-events.js";
import type {
  GitCredential,
  ProviderErrorDescription,
  SourceControlProvider,
  SourceThread,
  SourceThreadRead,
} from "./provider.js";
import {
  createSourceControlRegistry,
  type SourceControlHandles,
  settingsConnectionFor,
  workspaceDeletionStatements,
} from "./provider-registry.js";
import type { RepositoryReader } from "./repository-reader.js";
import {
  SourceAuthorizationPolicyLive,
  type SourceRuntimeBrokerShape,
} from "./runtime.js";
import { sourceRuntimeBroker } from "./runtime-broker.js";
import { SourceWorkspaceRepositoryD1 } from "./source-workspace-repository-d1.js";
import type { ExecuteSourcePushInput, executeSourcePush } from "./tools.js";

/**
 * What source control reads from a deployment's env: D1, each provider's
 * configuration, the key that encrypts their tokens, and the token objects.
 */
export type SourceControlEnv = Pick<Bindings, "DB"> &
  SourceControlHandles["env"];

/** Keeps follow-up work running, as an ExecutionContext does. */
export interface SourceControlRun {
  /** A provider token revoked after an answer is revoked here. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * The fetch every provider call goes through, handed to each adapter when
   * it is built; the global `fetch` when absent. Tests pass their fake here.
   */
  readonly fetcher?: typeof fetch;
}

/** What a Project's repository is to a viewer, from their own connection. */
export type ViewerSourceAccess =
  | "available"
  | "no-repository-access"
  | "connect";

/** A provider's own error, described, with the provider it came from. */
export interface SourceControlErrorDescription
  extends ProviderErrorDescription {
  readonly provider: string;
}

/**
 * What callers outside `source-control/` ask of it. Every answer comes from
 * the adapter of the provider the stored data names; nothing here names a
 * provider.
 */
export interface SourceControlShape {
  /** Resolves a repository through a grant (`SourceControlProvider.authorize`). */
  readonly authorizeSource: (input: {
    readonly owner: SourceOwner;
    readonly grantId: string;
    readonly repositoryId: string;
    readonly provider: string;
    readonly workspaceId?: string;
    readonly readFiles?: ReadFilesRequest;
    readonly fetcher?: typeof fetch;
  }) => Promise<AuthorizedSource>;
  /**
   * What a Project's repository is to a person (absent, an anonymous Git
   * locator, or authorized through their connection), after one heal onto
   * their live connection.
   */
  readonly authorizeProjectSource: (
    input: ProjectSourceInput & { readonly readFiles?: ReadFilesRequest },
  ) => ReturnType<typeof authorizeProjectSource>;
  /**
   * Refreshes the person's `provider` grants that come from someone else's
   * connection (`SourceControlProvider.refreshMemberGrants`); nothing for a
   * provider without such grants. `missing` is true when the person has none.
   * Example: GitHub matches the person's collaborator grants, at most once a
   * minute unless `missing`. Answers whether the provider has such grants,
   * so a caller reads access again only when a refresh could change it.
   */
  readonly refreshMemberGrants: (input: {
    readonly provider: string;
    readonly userId: string;
    readonly missing: boolean;
  }) => Promise<boolean>;
  /**
   * Admits a run at Orb start from D1 alone. `thread` is the caller's read
   * of the Thread, in flight beside source control's own: its owner and
   * Project when it is active, else undefined, which refuses the run.
   */
  readonly authorizeRunStart: (
    threadId: string,
    thread: Promise<SourceThreadRead | undefined>,
  ) => Promise<void>;
  /** Reads a Project's connected repository through the viewer's own grant. */
  readonly readProjectRepository: <A>(
    input: ProjectSourceInput & {
      readonly read: (reader: RepositoryReader) => Promise<A>;
    },
  ) => ReturnType<typeof readProjectRepository<A>>;
  /**
   * The broker for credentialed source commands in any Thread, handing each
   * to the broker of the Thread's provider.
   */
  readonly runtimeBroker: () => SourceRuntimeBrokerShape;
  /** A Git credential for the Thread owner's own connection to `host`. */
  /**
   * A Git credential for the Thread owner's own connection to `host`. The
   * caller has checked, in this same call, that the Thread is active, and
   * refuses the answer otherwise.
   */
  readonly nativeGitCredential: (input: {
    /** The caller's read of the Thread, active. */
    readonly read: SourceThreadRead;
    readonly host: string;
    readonly path?: string;
  }) => Promise<GitCredential | undefined>;
  /**
   * The providers with a command-line tool that the user connected, every
   * provider asked at once.
   */
  readonly connectedClis: (userId: string) => Promise<ReadonlyArray<string>>;
  /** The provider's command-line tool, as dx installs it. */
  readonly cli: (provider: string) =>
    | (NonNullable<SourceControlProvider["cli"]> & {
        readonly displayName: string;
      })
    | undefined;
  /**
   * Every provider's Git hosts as they apply to the Thread's owner. `owner`
   * answers the owner where the caller keeps it (a Thread's owner never
   * changes), asked only when a provider's hosts depend on it.
   */
  readonly gitHosts: (
    owner: () => Promise<string | undefined>,
  ) => Promise<ReadonlyArray<ThreadGitHost>>;
  /** The Thread's source from D1, with this service's adapters. */
  readonly sourceWorkspaceRepository: Layer.Layer<SourceWorkspaceRepository>;
  /** Every provider's Git hosts for an Orb without a Thread owner. */
  readonly ownerlessGitHosts: () => ReadonlyArray<ThreadGitHost>;
  /** Cloning a Project's additional repository as the Thread's owner. */
  readonly ownerClone: (
    provider: string,
  ) => SourceControlProvider["ownerClone"] | undefined;
  /**
   * The viewer's own reader of a public repository on a provider's host, as
   * `SourceControlProvider.viewerReader` declares it.
   */
  readonly viewerReader: (
    host: string,
    fullName: string,
  ) => SourceControlProvider["viewerReader"] | undefined;
  /** A provider's own error, described; `undefined` for any other value. */
  readonly describeError: (
    cause: unknown,
  ) => SourceControlErrorDescription | undefined;
  /** How this deployment prepares a Thread's source workspace. */
  readonly workspaceConfiguration: ReturnType<
    typeof loadSourceWorkspaceConfiguration
  >;
  /** Pushes the Thread's commit through its provider's push policy. */
  readonly push: (
    input: ExecuteSourcePushInput,
  ) => ReturnType<typeof executeSourcePush>;
  /**
   * Every enabled provider whose connection Settings offers, in registry
   * order, each with its OAuth client, which calls the provider with the
   * service's fetch.
   * Example: `[{ descriptor: GitHub's, client }]`, with `client` undefined
   * while the GitHub App is not configured.
   */
  readonly connections: () => ReadonlyArray<SettingsConnection>;
  /**
   * The minute cron's renewal of every provider's due tokens; a provider's
   * failure is logged, never thrown.
   */
  readonly renewTokens: (scheduledTime: number) => Promise<void>;
  /**
   * What each of `repositoryIds` is to the viewer `userId` through their own
   * connection to `provider`, from the provider's own tables: `available`,
   * `no-repository-access` (connected, not reaching it), or `connect`. One
   * read per provider. Example: `viewerAccess({ provider: "github", userId,
   * repositoryIds: ["123"] })` → `Map { "123" => "available" }`.
   *
   * With `decidedOnly`, a reach dx's tables cannot decide is asked of the
   * provider with the viewer's own token (`viewerReaches`' `ask`, which
   * needs each repository's provider workspace in `workspaces`), waiting at
   * most `deadlineMs`; one it still cannot decide, or got no answer for, is
   * not `available`. The Project picker and create_thread ask this way, so
   * the picker makes a provider call for another member's Bitbucket
   * binding, all of them at once, within its own short deadline, and each
   * answer is kept (bitbucket/reach.ts).
   */
  readonly viewerAccess: (input: {
    readonly provider: string;
    readonly userId: string;
    readonly repositoryIds: ReadonlyArray<string>;
    readonly decidedOnly?: boolean;
    readonly workspaces?: ReadonlyMap<string, string>;
    readonly deadlineMs?: number;
  }) => Promise<ReadonlyMap<string, ViewerSourceAccess>>;
  /**
   * The reads a provider's issue tools make as a Thread's owner; undefined
   * for a provider with none or not enabled. Example: `issueEvents("github")`.
   */
  readonly issueEvents: (provider: string) => IssueEvents | undefined;
}

/** A D1 that refuses every use, for an env without one. */
const missingDatabase = (): D1Database => {
  const refuse = () => {
    throw new Error("D1 is not bound.");
  };
  return {
    prepare: refuse,
    batch: refuse,
    exec: refuse,
    dump: refuse,
    withSession: refuse,
  } as unknown as D1Database;
};

const shape = (
  env: SourceControlEnv,
  run: SourceControlRun,
): SourceControlShape => {
  const db = env.DB ?? missingDatabase();
  const registry = createSourceControlRegistry({
    db,
    env,
    ...(run.fetcher === undefined ? {} : { fetcher: run.fetcher }),
  });
  const handles: AdmissionHandles = { db, registry };
  const waitUntil =
    run.waitUntil === undefined ? {} : { waitUntil: run.waitUntil };
  const withCli = registry.adapters.flatMap((adapter) =>
    adapter.cli === undefined ? [] : [adapter.descriptor.provider],
  );
  return {
    authorizeSource: (input) =>
      authorizeSource(handles, { ...waitUntil, ...input }),
    authorizeProjectSource: (input) =>
      authorizeProjectSource(handles, { ...waitUntil, ...input }),
    refreshMemberGrants: async ({ provider, userId, missing }) => {
      const refresh = registry.adapterFor(provider)?.refreshMemberGrants;
      if (refresh === undefined) return false;
      await refresh({ userId, missing });
      return true;
    },
    authorizeRunStart: (threadId, thread) =>
      authorizeRunStart(db, threadId, thread, registry),
    readProjectRepository: (input) =>
      readProjectRepository(handles, { ...waitUntil, ...input }),
    runtimeBroker: () =>
      sourceRuntimeBroker({
        db,
        registry,
        authorizationPolicy: SourceAuthorizationPolicyLive,
      }),
    nativeGitCredential: async (input) => {
      for (const adapter of registry.adapters) {
        const credential = await adapter.nativeGitCredential(input);
        if (credential !== undefined) return credential;
      }
      return undefined;
    },
    connectedClis: (userId) =>
      withCli.length === 0
        ? Promise.resolve([])
        : connectedProviders(registry, userId, withCli),
    cli: (provider) => {
      const adapter = registry.adapterFor(provider);
      return adapter?.cli === undefined
        ? undefined
        : { ...adapter.cli, displayName: adapter.descriptor.displayName };
    },
    gitHosts: (owner) => threadGitHosts(registry, owner),
    sourceWorkspaceRepository: SourceWorkspaceRepositoryD1(db, registry),
    ownerlessGitHosts,
    ownerClone: (provider) => registry.adapterFor(provider)?.ownerClone,
    viewerReader: (host, fullName) =>
      registry.adapters
        .map((adapter) => adapter.viewerReader)
        .find(
          (reader) =>
            reader !== undefined &&
            reader.host === host &&
            reader.accepts(fullName),
        ),
    describeError: (cause) => {
      for (const adapter of registry.adapters) {
        const description = adapter.describeError(cause);
        if (description !== undefined)
          return { provider: adapter.descriptor.provider, ...description };
      }
      return undefined;
    },
    workspaceConfiguration: loadSourceWorkspaceConfiguration(env),
    // Loaded on use: the push runs on the deployment's Workers runtime.
    connections: () =>
      registry.adapters.flatMap((adapter) => {
        const connection = settingsConnectionFor(adapter.descriptor.provider);
        return connection === undefined
          ? []
          : [
              {
                descriptor: adapter.descriptor,
                client: connection(env, run.fetcher),
              },
            ];
      }),
    issueEvents: (provider) => registry.adapterFor(provider)?.issueEvents,
    viewerAccess: async ({
      provider,
      userId,
      repositoryIds,
      decidedOnly,
      workspaces,
      deadlineMs,
    }) => {
      const reaches = registry.adapterFor(provider)?.viewerReaches;
      if (reaches === undefined)
        return new Map(
          repositoryIds.map((id) => [
            id,
            decidedOnly === true
              ? ("no-repository-access" as const)
              : ("available" as const),
          ]),
        );
      const reach = await reaches(
        userId,
        repositoryIds,
        decidedOnly === true
          ? {
              ask: {
                workspaces: workspaces ?? new Map(),
                ...(deadlineMs === undefined ? {} : { deadlineMs }),
              },
            }
          : undefined,
      );
      return new Map(
        repositoryIds.map((id) => [
          id,
          reach.reaches.has(id) && (reach.decided || decidedOnly !== true)
            ? ("available" as const)
            : reach.connected
              ? ("no-repository-access" as const)
              : ("connect" as const),
        ]),
      );
    },
    push: async (input) =>
      (await import("./tools.js")).executeSourcePush(input, { db, registry }),
    renewTokens: async (scheduledTime) => {
      if (env.DB === undefined) return;
      await Promise.all(
        registry.adapters.map((adapter) =>
          adapter.tokenRenewal?.sweep(scheduledTime).catch((cause) =>
            sourceControlLogger.error(
              `${adapter.descriptor.displayName} renewal sweep failed.`,
              {
                event: `${adapter.descriptor.provider}_token_renewal_sweep_failed`,
                cause,
              },
            ),
          ),
        ),
      );
    },
  };
};

export class SourceControl extends Context.Service<
  SourceControl,
  SourceControlShape
>()("@dx/core/source-control/SourceControl") {
  /**
   * The one place the service is built from `env` (owner, 2026-12-02): each
   * Worker request, cron run, and Durable Object builds it once and hands it
   * to the code that needs it. It builds every enabled provider's adapter
   * once, from only the handles source control reads.
   */
  static readonly fromEnv = (
    env: SourceControlEnv,
    run: SourceControlRun = {},
  ): Layer.Layer<SourceControl> =>
    Layer.succeed(SourceControl, SourceControl.of(shape(env, run)));
}

/** The service as code receives it: built once where its work starts. */
export type SourceControlLayer = Layer.Layer<SourceControl>;

/**
 * The service's calls from code that is not an Effect. The layer needs
 * nothing, so this answers at once.
 */
export const sourceControlOf = (
  layer: SourceControlLayer,
): SourceControlShape =>
  Effect.runSync(
    Effect.gen(function* () {
      return yield* SourceControl;
    }).pipe(Effect.provide(layer)),
  );

/** The request's `waitUntil`, where it has an ExecutionContext. */
const requestWaitUntil = (context: HonoContext<AppEnv>) => {
  try {
    const execution = context.executionCtx;
    return (promise: Promise<unknown>) => execution.waitUntil(promise);
  } catch {
    return undefined;
  }
};

/**
 * The request's source-control service, built from its `env` on first use
 * and kept for the rest of the request. Built after the request's D1 session
 * replaced `env.DB`, so its reads follow the session's bookmark.
 */
export const requestSourceControl = (
  context: HonoContext<AppEnv>,
): SourceControlShape => {
  const built = context.get("sourceControl");
  if (built !== undefined) return built;
  const waitUntil = requestWaitUntil(context);
  const service = sourceControlOf(
    SourceControl.fromEnv(
      context.env,
      waitUntil === undefined ? {} : { waitUntil },
    ),
  );
  context.set("sourceControl", service);
  return service;
};

/**
 * The request's service as the Worker built it where the request entered
 * (`provideThreads` builds it with the request's Threads). It never builds
 * one: a route mounted without the app's middleware, as a test mounts one,
 * gets it from its own middleware.
 */
export const builtSourceControl = (
  context: HonoContext<AppEnv>,
): SourceControlShape => {
  const built = context.get("sourceControl");
  if (built === undefined)
    throw new Error("The request's source-control service was not built.");
  return built;
};

export type {
  DeploymentSettings,
  ProviderDeployment,
  SourceControlReadinessCategory,
} from "./deployments.js";
export type { SourceControlBindings } from "./descriptors.js";
export type {
  CiDetail,
  FilterKind,
  Happening,
  IssueEvents,
  IssueReader,
  IssueToolFacts,
  IssueToolField,
  IssueToolProvider,
  ItemKind,
  ItemSubject,
  ProviderWebhookChanges,
  SourceEvent,
  SubscriptionFilter,
  WebhookChanges,
} from "./issue-events.js";
export { FILTER_KINDS } from "./issue-events.js";
export type {
  AuthorizedSource,
  GitCredential,
  GitProviderClient,
  GrantAuthorityValues,
  MemberGrantValues,
  ProviderRepository,
  ProviderTokenSet,
  SettingsConnection,
  SourceOwner,
  SourceThread,
  SourceThreadRead,
  ThreadGitHost,
};
export {
  bindingGrantLive,
  defaultSourceControlProvider,
  githubToken,
  IntegrationProviderRequestFailed,
  issueItemUrl,
  issueRowsDefaultProvider,
  issueToolProviders,
  linkedSourceControlFacts,
  memberGrantLive,
  projectGrantLive,
  providerDeploymentSettings,
  publicFilesProvider,
  repositoryUrlProvider,
  sourceControlDeployments,
  sourceControlDescriptors,
  sourceControlFacts,
  sourceControlReadinessCategories,
  workspaceDeletionStatements,
};
