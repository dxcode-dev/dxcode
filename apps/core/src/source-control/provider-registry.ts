import type { ProviderAuthoritySql } from "./authority-sql.js";
import { bitbucketAuthoritySql } from "./bitbucket/authority-sql.js";
import type { BitbucketEnv } from "./bitbucket/configuration.js";
import { bitbucketSourceControlProvider } from "./bitbucket/source.js";
import type { GitProviderClient } from "./connection.js";
import type { ContractTakesValues } from "./contract-takes-values.js";
import {
  type SourceControlDescriptors,
  SourceControlRegistryInvalid,
  sourceControlDescriptors,
} from "./descriptors.js";
import { githubAuthoritySql } from "./github/authority-sql.js";
import type { GitHubEnv } from "./github/configuration.js";
import { githubConnectionClient } from "./github/connection-client.js";
import { githubSourceControlProvider } from "./github/source.js";
import { githubWorkspaceDeletion } from "./github/workspace-deletion.js";
import type { SourceControlProvider } from "./provider.js";

/**
 * What the registry builds every adapter from, once: the D1 handle, the
 * part of a deployment's env the providers read (each adapter takes its own
 * part of it), and the fetch every provider call goes through (the global
 * `fetch` when absent; a test's fake otherwise). No contract member takes a
 * fetch: an adapter holds it, as it holds its D1.
 */
export interface SourceControlHandles {
  readonly db: D1Database;
  readonly env: GitHubEnv & BitbucketEnv;
  readonly fetcher?: typeof fetch;
}

/**
 * Each enabled provider's adapter, built from the registry's handles. The
 * type checks the contract it registers: a member that takes a database or
 * bindings, answers a statement, or is SQL fails to compile here.
 */
const builders: Readonly<
  Record<
    string,
    (
      handles: SourceControlHandles,
    ) => ContractTakesValues<SourceControlProvider, "SourceControlProvider">
  >
> = {
  github: githubSourceControlProvider,
  bitbucket: bitbucketSourceControlProvider,
};

/**
 * Each built-in provider's statements that end a deleted workspace's access
 * to it, run inside the workspace's one D1 deletion batch so a deletion is
 * all or nothing. Core-only, beside the adapters and outside the contract:
 * a provider that is a plugin keeps no D1 tables, so it has none. A provider
 * whose connections are only personal (Bitbucket) lists nothing.
 */
const workspaceDeletions: Readonly<
  Record<
    string,
    (
      db: D1Database,
      workspaceId: string,
      now: string,
    ) => ReadonlyArray<D1PreparedStatement>
  >
> = {
  github: githubWorkspaceDeletion,
};

/**
 * Each built-in provider's SQL over its own tables that Projects and Threads
 * put inside their own statements, keyed by provider id (`authority-sql.ts`).
 * Core-only, beside the adapters and outside the contract, as
 * `workspaceDeletions` is.
 */
export const authoritySqlRegistrations: Readonly<
  Record<string, ProviderAuthoritySql>
> = {
  github: githubAuthoritySql,
  bitbucket: bitbucketAuthoritySql,
};

/** Every built-in provider's workspace deletion statements, in order. */
export const workspaceDeletionStatements = (
  db: D1Database,
  workspaceId: string,
  now: string,
): ReadonlyArray<D1PreparedStatement> =>
  Object.values(workspaceDeletions).flatMap((statements) =>
    statements(db, workspaceId, now),
  );

/**
 * Each built-in provider's OAuth client for a person's Settings connection,
 * built from the deployment's env with `fetcher` (the global `fetch` when
 * absent); `undefined` while the deployment has not configured it. Core-only,
 * beside the adapters and outside the contract: the client's type names
 * dx's own providers, and a provider that is a plugin connects through its
 * install. A provider absent here (Bitbucket) is not listed in Settings.
 * Example: GitHub's answers the GitHub App's user OAuth client.
 */
const settingsConnections: Readonly<
  Record<
    string,
    (
      env: SourceControlHandles["env"],
      fetcher?: typeof fetch,
    ) => GitProviderClient | undefined
  >
> = {
  github: githubConnectionClient,
};

/** A built-in provider's Settings connection client builder, if it has one. */
export const settingsConnectionFor = (provider: string) =>
  settingsConnections[provider];

export interface SourceControlRegistry {
  readonly descriptors: SourceControlDescriptors;
  /** Every enabled adapter, in registry order. */
  readonly adapters: ReadonlyArray<SourceControlProvider>;
  /** The enabled adapter for `provider`; `undefined` for any other value. */
  readonly adapterFor: (provider: string) => SourceControlProvider | undefined;
}

/**
 * Builds every enabled provider's adapter once from `handles`. A new
 * provider is one folder beside `github/`, its descriptor in
 * `descriptors.ts`, and its builder here (with its workspace deletion
 * statements when it keeps workspace rows, its Settings connection when
 * Settings offers one, and its authority SQL when it keeps grants in D1).
 */
export const createSourceControlRegistry = (
  handles: SourceControlHandles,
  descriptors: SourceControlDescriptors = sourceControlDescriptors,
): SourceControlRegistry => {
  const adapters = descriptors.enabledDescriptors.map((descriptor) => {
    const build = builders[descriptor.provider];
    if (build === undefined)
      throw new SourceControlRegistryInvalid({
        reason: "provider-not-enabled",
      });
    const adapter = build(handles);
    if (adapter.descriptor.provider !== descriptor.provider)
      throw new SourceControlRegistryInvalid({ reason: "duplicate-provider" });
    return adapter;
  });
  const byProvider = new Map(
    adapters.map((adapter) => [adapter.descriptor.provider, adapter] as const),
  );
  return {
    descriptors,
    adapters,
    adapterFor: (provider) => byProvider.get(provider as never),
  };
};
