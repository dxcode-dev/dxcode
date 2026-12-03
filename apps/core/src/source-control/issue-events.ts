import type { GitHubDeliveryEvent, MessageAutomation } from "@dx/api";

/**
 * A provider's part of the issue and event tools dx builds under its name
 * (wiki/architecture-direction.md, "Provider tools"). dx owns the feature:
 * waking a Thread on an outside event and linking a Thread to an issue are
 * written once in `automations/`. A provider supplies its part: what it says
 * about the tools (`IssueToolFacts`, read without building its adapter), and
 * reads made with the Thread owner's own credentials (`IssueEvents`, on its
 * adapter). A provider that supplies neither gets no such tools. Example:
 * GitHub declares both, so its agents get `create_github_subscription` and
 * `link_github_issue`; Bitbucket declares neither and gets none.
 *
 * Every member takes ids and plain data: the provider closes over its own
 * handles and tokens.
 */

/** What a subscription watches. */
export const FILTER_KINDS = [
  "ci",
  "pr-comments",
  "issue-comments",
  "issue-opened",
  "pr-opened",
] as const;
export type FilterKind = (typeof FILTER_KINDS)[number];

/**
 * A subscription's filter, as saved. `commitSha`, `branch`, `prNumber`,
 * `issueNumber`, and `label` are dx's; the rest is the provider's own way to
 * narrow a commit's CI.
 */
export interface SubscriptionFilter {
  readonly commitSha?: string;
  readonly branch?: string;
  readonly ciEvent?: "workflow_run" | "check_run" | "status";
  readonly workflowFile?: string;
  readonly workflow?: string;
  readonly checkName?: string;
  readonly statusContext?: string;
  readonly prNumber?: number;
  readonly issueNumber?: number;
  readonly label?: string;
}

export type ItemKind = "issue" | "pull";

/** What the Thread header shows of an issue or pull request. */
export interface ItemSubject {
  readonly title: string;
  readonly summary: string;
  readonly state: "open" | "merged" | "closed";
  readonly changedAt?: string;
}

/** A CI result's commit and checks, kept for the Thread header. */
export interface CiDetail {
  readonly sha: string;
  readonly branch?: string;
  readonly result: "passed" | "failed" | "finished";
  readonly checks: ReadonlyArray<{
    readonly name: string;
    readonly result: string;
  }>;
}

/**
 * One thing that happened, as delivered (see `@dx/api`'s github-delivery),
 * with a key: a subscription delivers each key once.
 */
export interface SourceEvent extends GitHubDeliveryEvent {
  readonly key: string;
  /** For new-thread delivery: the issue or PR this is about. */
  readonly subject?: { readonly number: number; readonly title: string };
  readonly detail?: CiDetail;
}

/** What one verified webhook says happened, for matching subscriptions. */
export type Happening =
  /** One of a commit's checks or statuses settled: re-read its CI. */
  | { readonly kind: "ci"; readonly repository: string; readonly sha: string }
  /** Something on an issue or PR; `ends` when it closes or reopens. */
  | {
      readonly kind: "conversation";
      readonly repository: string;
      readonly number: number;
      readonly pull: boolean;
      readonly event: SourceEvent;
      readonly ends?: "merged" | "closed" | "reopened";
    }
  /** A new issue or PR, with its labels. */
  | {
      readonly kind: "opened";
      readonly repository: string;
      readonly pull: boolean;
      readonly labels: ReadonlyArray<string>;
      readonly event: SourceEvent;
    };

/**
 * Everything dx does with one verified webhook, as its provider translated
 * it. Example: a merged pull request is `subject` (its new title and state)
 * and `merged`, and a `conversation` happening for its comment subscriptions.
 */
export interface WebhookChanges {
  /** A pull request opened, reopened, or pushed to: dx follows it. */
  readonly pullRequest?: {
    readonly action: "opened" | "reopened" | "synchronize";
    readonly repository: string;
    readonly number: number;
    /** The author's login on the provider. */
    readonly author?: string;
    readonly sha: string;
    readonly branch: string;
    /** Whether the head branch is in the same repository, not a fork. */
    readonly sameRepository: boolean;
  };
  /** An issue's or pull request's title and state changed. */
  readonly subject?: {
    readonly repository: string;
    readonly number: number;
    readonly kind: ItemKind;
    readonly subject: ItemSubject;
  };
  /** A pull request merged, at `at` (epoch ms) when the provider said. */
  readonly merged?: {
    readonly repository: string;
    readonly number: number;
    readonly at?: number;
  };
  readonly happening?: Happening;
}

/** One provider's webhook, translated, as the feature receives it. */
export interface ProviderWebhookChanges extends WebhookChanges {
  readonly provider: string;
}

/**
 * A provider input field of the subscription tools, as data. Example:
 * GitHub's `{ name: "workflow_file", kind: "text", max: 200, description }`.
 */
export type IssueToolField =
  | {
      readonly name: string;
      readonly kind: "text";
      readonly max: number;
      readonly description: string;
    }
  | {
      readonly name: string;
      readonly kind: "choice";
      readonly options: readonly [string, ...string[]];
      readonly description: string;
    };

/** What a CI subscription's provider fields set. */
export type CiArguments = Readonly<Record<string, string | undefined>>;

/**
 * What a provider says about its issue tools, read without building its
 * adapter. The tools' names come from the provider id
 * (`create_<id>_subscription`, `link_<id>_issue`); text a provider writes
 * itself is here.
 */
export interface IssueToolFacts {
  /** The wake tag a delivery carries: `automation="github"`. */
  readonly automation: MessageAutomation;
  /** Whether `value` names one of its repositories as owner/name. */
  readonly isRepository: (value: string) => boolean;
  /** Turns one verified webhook into what dx does with it. */
  readonly translate: (
    event: string,
    action: string,
    payload: Readonly<Record<string, unknown>>,
  ) => WebhookChanges;
  /** The message a subscription's events wake a Thread with. */
  readonly formatDelivery: (delivery: {
    readonly subscription: {
      readonly id: string;
      readonly title: string;
      readonly repository: string;
    };
    readonly events: ReadonlyArray<SourceEvent>;
    readonly finished?: string;
  }) => string;
  /** What a subscription watches, in words. */
  readonly describeTarget: (
    kind: FilterKind,
    filter: SubscriptionFilter,
  ) => string;
  /** Where on the provider's site things live. */
  readonly urls: {
    readonly target: (
      repository: string,
      kind: FilterKind,
      filter: SubscriptionFilter,
    ) => string;
    readonly item: (
      repository: string,
      number: number,
      kind: ItemKind,
    ) => string;
    readonly checks: (repository: string, sha: string) => string;
  };
  readonly texts: {
    /** The answer when the owner has no credentials for it. */
    readonly noCredentials: string;
    /** The subscribe tool's opening paragraphs. */
    readonly subscribe: ReadonlyArray<string>;
    /** The link tool's paragraphs. */
    readonly link: ReadonlyArray<string>;
    /** Why a repository sends dx no events. */
    readonly notListening: (repository: string) => string;
    /** A new-thread subscription's task when it saved none. */
    readonly newThreadTask: string;
  };
  /** CI: the provider's own fields, their checks, and the filter they make. */
  readonly ci: {
    readonly fields: ReadonlyArray<IssueToolField>;
    /** Throws, with the words the agent sees, on fields that do not fit. */
    readonly check: (args: CiArguments) => void;
    /** The saved filter: dx's commit and branch, then the provider's. */
    readonly filter: (
      commit: { readonly commitSha: string; readonly branch?: string },
      args: CiArguments,
    ) => SubscriptionFilter;
  };
}

/** Reads one provider makes with a Thread owner's own credentials. */
export interface IssueReader {
  /** Throws when the credentials cannot see the repository. */
  readonly checkRepository: (repository: string) => Promise<void>;
  /**
   * Whether the credentials read the repository: false only when the
   * provider says it is not there for them; any other failure throws.
   */
  readonly readsRepository: (repository: string) => Promise<boolean>;
  /** The full SHA for a commit or a prefix of at least 7 characters. */
  readonly resolveCommit: (repository: string, sha: string) => Promise<string>;
  /** An issue or pull request by number, with what the header shows. */
  readonly readItem: (
    repository: string,
    number: number,
  ) => Promise<{
    readonly kind: ItemKind;
    readonly subject: ItemSubject | undefined;
  }>;
  readonly readPull: (
    repository: string,
    number: number,
  ) => Promise<ItemSubject | undefined>;
  /** The commit's settled CI result as the filter sees it, else undefined. */
  readonly ciResult: (
    repository: string,
    filter: SubscriptionFilter,
  ) => Promise<SourceEvent | undefined>;
}

/** The adapter's part: reads as a Thread's owner, and who opened a PR. */
export interface IssueEvents {
  /**
   * The Thread's own reader and its owner, as the Thread's command-line
   * tool would read; undefined when the Thread is gone or D1 cannot be
   * read, and `reader` undefined when its owner has no credentials. Never
   * rejects.
   */
  readonly threadReader: (threadId: string) => Promise<
    | {
        readonly ownerUserId: string;
        readonly reader: IssueReader | undefined;
      }
    | undefined
  >;
  /** The reader of `ownerUserId`'s credentials for the Thread. */
  readonly ownerReader: (
    threadId: string,
    ownerUserId: string,
  ) => Promise<IssueReader | undefined>;
  /** Whether the provider sends dx the repository's events. */
  readonly hearsRepository: (repository: string) => Promise<boolean>;
  /**
   * The Thread that opened a pull request: the one active Thread of the
   * dx person whose login authored it, in a Project on its repository,
   * working now or active moments ago, with how many matched. Ambiguous or
   * none: no `thread`.
   */
  readonly openingThread: (
    repository: string,
    author: string,
    now: Date,
  ) => Promise<{
    readonly thread?: { readonly id: string; readonly ownerUserId: string };
    readonly candidates: number;
  }>;
}

/** A provider with issue tools, as the feature builds them. */
export interface IssueToolProvider {
  readonly id: string;
  readonly displayName: string;
  readonly facts: IssueToolFacts;
}
