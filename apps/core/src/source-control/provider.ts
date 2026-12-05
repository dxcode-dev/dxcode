import type { CreateProjectRequestSchema } from "@dx/api";
import type {
  SourceControlAdapterDescriptorType,
  SourceControlProviderId,
  ThreadSourceSnapshot,
} from "@dx/domain";
import type { Config, Layer } from "effect";
import type { SourceOwner } from "./authority.js";
import type { IssueEvents, IssueToolFacts } from "./issue-events.js";
import type { RepositoryReader } from "./repository-reader.js";
import type {
  SourceAuthorizationPolicy,
  SourceRuntimeBrokerShape,
} from "./runtime.js";
import type { ProviderTokenRenewal } from "./token-renewal.js";

/**
 * What a provider is and declares, as data: read without building its
 * adapter, so a policy, a settings page, or a protected command's environment
 * can use it. Each provider's folder exports one (`github/facts.ts`).
 */
export interface SourceControlProviderFacts {
  readonly descriptor: SourceControlAdapterDescriptorType & {
    readonly provider: SourceControlProviderId;
  };
  /**
   * The provider's command-line tool, which dx installs in an Orb whose owner
   * `connected` the provider. Example: GitHub's `gh` wrapper.
   */
  readonly cli?: ProviderCli;
  /**
   * How dx pushes a commit for the agent. Before pushing, dx lists the paths
   * under `workflowPaths` the push changes, which also proves the remote head
   * is known locally; a change there needs `workflowOperation` (GitHub's
   * `.github/workflows` needs `workflow-write`). `lfsBeforePush`: Git LFS
   * objects are uploaded explicitly before the commit, because the host's
   * hooks are disabled.
   */
  readonly push: {
    readonly workflowPaths: ReadonlyArray<string>;
    readonly workflowOperation: "workflow-write" | "contents-push";
    readonly lfsBeforePush: boolean;
  };
  /**
   * Values for this provider's variables in dx's protected source commands,
   * so none is inherited from the agent's environment. Example: GitHub's
   * `GH_TOKEN: ""`.
   */
  readonly protectedEnvironment: Readonly<Record<string, string>>;
  /**
   * The Git hosts this provider serves, which Core sends dxd as data when it
   * writes an Orb's Git configuration. dxd names no provider, so a new
   * provider needs no dxd release.
   * Example: GitHub's `{ host: "github.com", sshToHttps: "always",
   * runnerCredentialFallback: true }` makes `git@github.com:acme/app.git`
   * fetch over HTTPS, where dx's credential helper answers.
   */
  readonly gitHosts: ReadonlyArray<GitHost>;
  /**
   * Where a credential for this provider could be left behind in an Orb, which
   * dx checks after a protected source command: files to read, and a pattern
   * (a JavaScript regular expression source) no file may match.
   */
  readonly credentialResidue?: {
    readonly files: ReadonlyArray<string>;
    readonly pattern: string;
  };
  /**
   * Whether dx initializes the private submodules a Project selected, with
   * the Thread's own source credential; the adapter's `privateSubmodules`
   * names them. Absent, every submodule stays the user's to manage.
   */
  readonly privateSubmodulesSupported?: true;
  /**
   * What the provider says about the issue and event tools dx builds under
   * its name (`issue-events.ts`). Absent, it has no such tools; present,
   * its adapter supplies `issueEvents`.
   */
  readonly issueTools?: IssueToolFacts;
  /**
   * A Project created from a repository URL on the provider's host: the
   * request's source kind, a public API literal, and the canonical locator it
   * maps a URL to (`undefined` for a URL it refuses).
   * Example: GitHub's `{ sourceKind: "github-url", locator }` turns
   * `https://github.com/acme/app.git` into `acme/app` and its clone URL.
   */
  readonly repositoryUrl?: {
    readonly sourceKind: RepositoryUrlSourceKind;
    readonly locator: (url: string) => RepositoryLocator | undefined;
  };
  /**
   * Files of a public repository on the provider's host, read without
   * credentials: the host, whether a full name is one it serves, and the URL
   * of a file on the default branch.
   * Example: GitHub's `https://raw.githubusercontent.com/acme/app/HEAD/.agents/setup`.
   */
  readonly publicFiles?: {
    readonly host: string;
    readonly accepts: (fullName: string) => boolean;
    readonly url: (fullName: string, path: string) => string;
  };
}

/**
 * The Project source kinds, as `@dx/api` defines them, that name a repository
 * by URL on one provider's host. Example: `github-url`.
 */
export type RepositoryUrlSourceKind = Exclude<
  Extract<
    NonNullable<(typeof CreateProjectRequestSchema.Type)["source"]>,
    { readonly url: string }
  >["kind"],
  "public-git-url"
>;

/** A repository on a provider's host, by name and URLs. */
export interface RepositoryLocator {
  readonly fullName: string;
  readonly webUrl: string;
  readonly cloneUrl: string;
}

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
 * The registry builds each adapter once from the handles it reads (its D1,
 * its deployment configuration, the token objects), so no call takes a
 * database or a deployment's bindings.
 * Example: `githubSourceControlProvider({ db, env })` closes over the GitHub
 * App configuration; `authorize` then takes only the grant and repository.
 */
export interface SourceControlProvider extends SourceControlProviderFacts {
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
   * Admits a run at Orb start from D1 alone: the grant the Thread captured is
   * live, reaches the repository, and is at the captured epochs.
   */
  readonly checkRunStart: (run: RunStartAuthority) => Promise<void>;
  /**
   * The person's own live grant that can reach the repository, preferring
   * `preferredGrantId`. `repositoryScope: "selected"` marks a grant that
   * reaches only repositories chosen for it.
   */
  readonly memberGrant: (input: GrantLookup) => Promise<MemberGrant | null>;
  /** `memberGrant` at its current epochs, for moving a binding onto it. */
  readonly liveGrant: (
    input: GrantLookup & { readonly preferredGrantId: string },
  ) => Promise<LiveSourceGrant | undefined>;
  /** Whether the grant belongs to a workspace, so it never follows a person. */
  readonly isWorkspaceGrant: (grantId: string) => Promise<boolean>;
  /**
   * Refreshes the person's grants that come from someone else's connection,
   * before `memberGrant` is asked. `missing` is true when the person has none.
   */
  readonly refreshMemberGrants?: (input: {
    readonly userId: string;
    readonly missing: boolean;
  }) => Promise<void>;

  /**
   * The broker for credentialed source commands in a Thread whose source is
   * this provider's: each command gets a short-lived credential for the
   * Thread's repository, rechecked before and after.
   */
  readonly runtimeBroker: (
    authorizationPolicy: Layer.Layer<
      SourceAuthorizationPolicy,
      Config.ConfigError
    >,
  ) => SourceRuntimeBrokerShape;
  /**
   * A Git credential for the Thread owner's own connection, when the Orb's Git
   * asks for `host` (and `path`). `undefined` when the host is not this
   * provider's or the owner has no connection.
   * Example: Git in the Orb pushes to github.com and GitHub's adapter answers
   * `{ username: "x-access-token", password }`.
   */
  readonly nativeGitCredential: (input: {
    /** The caller's read of the Thread, active (it asks for none else). */
    readonly read: SourceThreadRead;
    readonly host: string;
    readonly path?: string;
  }) => Promise<GitCredential | undefined>;
  /**
   * Cloning a Project's additional repository as the Thread's owner: their own
   * token, and the environment that hands it to Git for exactly that
   * repository. Without a token the repository clones anonymously.
   */
  readonly ownerClone: {
    /** Rejects when the owner has no connection. */
    readonly token: (userId: string) => Promise<string>;
    /**
     * Whether a rejected `token` means the connection stands but its token
     * could not be had just now, so an anonymous clone would fail and
     * misreport the connection as needing a reconnect.
     */
    readonly unavailable: (cause: unknown) => boolean;
    readonly environment: (
      token: string,
      repository: { readonly fullName: string; readonly cloneUrl: string },
    ) => Readonly<Record<string, string>>;
  };
  /**
   * Reads a public repository on the provider's host through the viewer's own
   * connection, which answers more than anonymous Git can. Example: a public
   * github.com repository read through GitHub's REST API with the viewer's
   * GitHub user token.
   */
  readonly viewerReader?: {
    readonly host: string;
    readonly accepts: (fullName: string) => boolean;
    readonly token: (userId: string) => Promise<string | undefined>;
    readonly reader: (input: {
      readonly fullName: string;
      readonly token: string;
    }) => RepositoryReader;
  };
  /**
   * This provider's own error, described for callers outside the adapter;
   * `undefined` for any other value.
   */
  readonly describeError: (
    cause: unknown,
  ) => ProviderErrorDescription | undefined;
  /**
   * Whether the user connected the provider, answered from the adapter's own
   * tables. The service asks every provider at once.
   * Example: Bitbucket's is true while the user has an active connection.
   */
  readonly connected: (userId: string) => Promise<boolean>;
  /**
   * Which of `repositoryIds` the person `userId` reaches through their own
   * connection, and whether they connected the provider at all, from the
   * provider's own tables (no call to the provider). Example: GitHub answers
   * the repositories an installation of the person's personal grant is
   * entitled to and selected for. Absent, every repository is available.
   *
   * With `ask`, a provider whose tables cannot decide (`decided: false`)
   * asks the provider instead, with the person's own token, as admission
   * does when they start a Thread, and keeps each answer a while; the
   * answer is then decided, and an error counts as not reached. `ask`
   * names each repository's provider workspace, which its API needs.
   * Example: Bitbucket asks `GET /2.0/repositories/{workspace}/{repo}` as
   * the person; 200 reaches, 403 or 404 does not, and anything else, or no
   * answer by `deadlineMs`, is `unanswered`.
   *
   * Required: every place that starts a Thread asks it, so a provider
   * without it would be refused by some and admitted by others.
   */
  readonly viewerReaches: (
    userId: string,
    repositoryIds: ReadonlyArray<string>,
    options?: {
      readonly ask?: {
        /** Each repository's provider workspace, by repository id. */
        readonly workspaces: ReadonlyMap<string, string>;
        /** How long to wait for the provider; unset, each call's timeout. */
        readonly deadlineMs?: number;
      };
    },
  ) => Promise<ViewerReach>;
  /**
   * Private submodules a Project selected, which dx initializes with the
   * Thread's own source credential. Absent, dx initializes none and every
   * submodule stays the user's to manage.
   */
  readonly privateSubmodules?: {
    /** The full name of a repository the grant's installation is entitled to. */
    readonly repositoryName: (input: {
      readonly installationId: string | null;
      readonly repositoryId: string;
    }) => Promise<string | undefined>;
  };
  /**
   * Renewal of the provider's rotating tokens, run one at a time per subject
   * by the shared `SourceControlTokenCoordinatorObject` and by the minute
   * cron. Absent for a provider whose tokens do not rotate.
   */
  readonly tokenRenewal?: ProviderTokenRenewal;
  /**
   * The reads the issue tools make as a Thread's owner, for a provider whose
   * facts declare `issueTools`.
   */
  readonly issueEvents?: IssueEvents;
}

/**
 * A Thread as source control is handed it, by the caller that already holds
 * it (threads/, execution/, the terminal object): values a Thread never
 * changes. Source control reads no `threads` row for them. Whether the
 * Thread is active is the caller's to check on every credential-bearing
 * call; source control never sees it.
 * Example: `{ threadId: "thr_…", ownerUserId: "usr_…", projectId: "prj_…" }`.
 */
export interface SourceThread {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly projectId: string;
}

declare const sourceThreadReadBrand: unique symbol;

/** A value a Thread read put in a `SourceThreadRead`; see below. */
type ThreadReadValue<T> = T & {
  readonly [sourceThreadReadBrand]: "threads/";
};

/**
 * A Thread as a `threads` row read it in this request: its values and
 * whether it was active then. Source control reads no `threads` row; it
 * refuses a credential, and heals nothing, for a Thread read inactive.
 *
 * Branded value by value: only a Thread read builds one
 * (`sourceThreadRead` in threads/source-thread.ts). A literal is not one,
 * and neither is a spread that writes any value itself, such as `{ ...read,
 * active: true }` or another owner, so no provider or caller can say a
 * Thread is active or name its owner. Example: an agent command's preflight
 * read of `thr_1`, active, owned by `usr_1` in `prj_1`.
 */
export interface SourceThreadRead {
  readonly thread: {
    readonly threadId: ThreadReadValue<string>;
    readonly ownerUserId: ThreadReadValue<string>;
    readonly projectId: ThreadReadValue<string>;
  };
  readonly active: ThreadReadValue<boolean>;
}

/** What a person's own connection reaches, as `viewerReaches` answers it. */
export interface ViewerReach {
  /** The repositories, by provider repository id, it reaches. */
  readonly reaches: ReadonlySet<string>;
  /**
   * Whether the person connected the provider at all: connected and not
   * reaching a repository is "no repository access", not "connect".
   */
  readonly connected: boolean;
  /**
   * Whether dx's own tables decide `reaches`. GitHub's do: an installation
   * lists the repositories it is entitled to. Bitbucket's do not: any active
   * connection counts as reaching, and only Bitbucket could say whether it
   * reads the repository. A check that must not let someone in on a guess
   * (`viewerAccess`'s `decidedOnly`) counts an undecided reach as none.
   */
  readonly decided: boolean;
  /**
   * The repositories an `ask` got no answer for: the provider was slow,
   * unavailable, or refused the person's token. They are not in `reaches`;
   * the picker and create_thread treat them as no, and source admission
   * leaves them to its own live call (503 or 409), so an outage never reads
   * as access removed.
   */
  readonly unanswered?: ReadonlySet<string>;
}

export interface GitHost {
  /** The host as Git names it in a remote, lowercase. Example: `github.com`. */
  readonly host: string;
  /**
   * When SSH remotes on the host are rewritten to HTTPS in an Orb, so dx's
   * credential helper answers them: always, or only while the Thread owner
   * is `connected`.
   */
  readonly sshToHttps: "always" | "while-connected";
  /**
   * On a runner (the person's own machine), dx's credential helper answers
   * the host after the person's own Git setup.
   */
  readonly runnerCredentialFallback: boolean;
}

export interface GitCredential {
  readonly username: string;
  readonly password: string;
}

export interface ProviderErrorDescription {
  readonly category: string;
  /** The person's own access is missing or revoked: they must reconnect. */
  readonly reconnect: boolean;
}

export interface ProviderCli {
  readonly installCommand: string;
  readonly installEnvironment: () => Readonly<Record<string, string>>;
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
  readonly owner: SourceOwner;
  readonly grantId: string;
  readonly repositoryId: string;
  readonly workspaceId?: string;
  readonly readFiles?: ReadFilesRequest;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export interface ReadRepositoryInput {
  readonly owner: SourceOwner;
  readonly grantId: string;
  readonly repositoryId: string;
  readonly workspaceId?: string;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

/** A Thread's captured authority, as `checkRunStart` reads it from D1. */
export interface RunStartAuthority {
  /** The Thread as run start's caller read it, active. */
  readonly read: SourceThreadRead;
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
