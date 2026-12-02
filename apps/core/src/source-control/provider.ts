import type {
  SourceControlAdapterDescriptorType,
  SourceControlProviderId,
  ThreadSourceSnapshot,
} from "@dx/domain";
import type { Bindings } from "../http/types.js";
import type { SourceOwner } from "./authority.js";
import type { RepositoryReader } from "./repository-reader.js";

/**
 * What one source-control provider implements. The registry
 * (`provider-registry.ts`) lists one adapter per provider and the rest of
 * `source-control/` asks it; no shared file names a provider.
 *
 * Example: `authorizeSource` reads the Project's provider id from D1 and calls
 * `sourceControlProvider(id).authorize(...)`. GitHub answers through an App
 * installation token, Bitbucket through the person's OAuth connection.
 *
 * Every call takes ids and plain data and answers plain data, as a plugin
 * extension point does ([architecture direction](../../../../wiki/architecture-direction.md#the-source-control-example)).
 * The D1 handle and bindings are passed in because GitHub and Bitbucket keep
 * their grants in their own tables today.
 */
export interface SourceControlProvider {
  readonly descriptor: SourceControlAdapterDescriptorType & {
    readonly provider: SourceControlProviderId;
  };
  /**
   * Resolves the repository's default branch to a commit through the grant,
   * and reads the requested files at that commit. Refuses with
   * `SourceControlAccessDenied` or `SourceControlProviderFailure`.
   */
  readonly authorize: (
    input: AuthorizeSourceInput,
  ) => Promise<AuthorizedSource>;
  /**
   * Runs `read` with a read-only reader of the repository through the grant.
   * Provider errors pass through unmapped.
   */
  readonly readRepository: <A>(
    input: ReadRepositoryInput,
    read: (reader: RepositoryReader) => Promise<A>,
  ) => Promise<A>;
  /**
   * Rechecks a Thread's captured source with a provider call: still reachable,
   * at the captured epochs. Without it, admission re-authorizes the Thread's
   * Project source and compares it with the captured authority.
   */
  readonly recheckThreadSource?: (input: {
    readonly db: D1Database;
    readonly bindings: Bindings;
    readonly threadId: string;
    readonly ownerUserId: string;
    readonly fetcher?: typeof fetch;
  }) => Promise<void>;
  /**
   * Admits a run at Orb start from D1 alone: the grant the Thread captured is
   * live, reaches the repository, and is at the captured epochs.
   */
  readonly checkRunStart: (
    db: D1Database,
    run: RunStartAuthority,
  ) => Promise<void>;
  /**
   * The person's own live grant that can reach the repository, preferring
   * `preferredGrantId`. `repositoryScope: "selected"` marks a grant that
   * reaches only repositories chosen for it.
   */
  readonly memberGrant: (
    db: D1Database,
    input: GrantLookup,
  ) => Promise<MemberGrant | null>;
  /** `memberGrant` at its current epochs, for moving a binding onto it. */
  readonly liveGrant: (
    db: D1Database,
    input: GrantLookup & { readonly preferredGrantId: string },
  ) => Promise<LiveSourceGrant | undefined>;
  /** Whether the grant belongs to a workspace, so it never follows a person. */
  readonly isWorkspaceGrant: (
    db: D1Database,
    grantId: string,
  ) => Promise<boolean>;
  /**
   * Refreshes the person's grants that come from someone else's connection,
   * before `memberGrant` is asked. `missing` is true when the person has none.
   */
  readonly refreshMemberGrants?: (input: {
    readonly db: D1Database;
    readonly bindings: Bindings;
    readonly userId: string;
    readonly missing: boolean;
  }) => Promise<void>;
}

/** A provider a Thread can capture a connected source from. */
export type ConnectedSourceProviderId = Exclude<
  ThreadSourceSnapshot["provider"],
  "git"
>;

export interface AuthorizedSource {
  readonly provider: ConnectedSourceProviderId;
  readonly owner: SourceOwner;
  readonly grantId: string;
  readonly installationId?: string;
  readonly providerWorkspaceId?: string;
  readonly providerRepositoryId: string;
  readonly fullName: string;
  readonly webUrl: string;
  readonly cloneUrl: string;
  readonly defaultBranch: string;
  readonly visibility: "public" | "private" | "internal";
  readonly commitSha: string;
  readonly authorizationEpoch: number;
  readonly installationEpoch: number;
  readonly policyRevision: number;
  /** The requested `readFiles` the commit has, by path. */
  readonly files?: Readonly<Record<string, string>>;
}

/**
 * Repository files to read at the resolved commit with the same lease. Only
 * regular UTF-8 files of at most `maxBytes` bytes are read.
 */
export interface ReadFilesRequest {
  readonly paths: ReadonlyArray<string>;
  readonly maxBytes: number;
}

export interface AuthorizeSourceInput {
  readonly db: D1Database;
  readonly bindings: Bindings;
  readonly owner: SourceOwner;
  readonly grantId: string;
  readonly repositoryId: string;
  readonly workspaceId?: string;
  readonly readFiles?: ReadFilesRequest;
  readonly fetcher?: typeof fetch;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export interface ReadRepositoryInput {
  readonly db: D1Database;
  readonly bindings: Bindings;
  readonly owner: SourceOwner;
  readonly grantId: string;
  readonly repositoryId: string;
  readonly workspaceId?: string;
  readonly fetcher?: typeof fetch;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

/** A Thread's captured authority, as `checkRunStart` reads it from D1. */
export interface RunStartAuthority {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly grantId: string;
  readonly installationId: string | null;
  readonly providerRepositoryId: string;
  readonly authorizationEpoch: number;
  readonly installationEpoch: number;
  readonly policyRevision: number;
}

export interface GrantLookup {
  readonly userId: string;
  readonly repositoryId: string;
  readonly preferredGrantId?: string;
}

export interface MemberGrant {
  readonly id: string;
  readonly repositoryScope?: "installation" | "selected";
}

export interface LiveSourceGrant {
  readonly grantId: string;
  readonly installationId: string | null;
  readonly authorizationEpoch: number;
  readonly installationEpoch: number;
}
