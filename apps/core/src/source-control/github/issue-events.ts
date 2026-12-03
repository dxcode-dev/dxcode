import { Effect, Redacted, Result } from "effect";
import { resolveExecutionEnvironment } from "../../settings/environment-variables/execution.js";
import type {
  IssueEvents,
  IssueReader,
  SourceEvent,
  SubscriptionFilter,
} from "../issue-events.js";
import type { GitHubEnv } from "./configuration.js";
import { readGitHubUserAccessToken } from "./control-plane.js";
import { pullSubject, short } from "./issue-tools.js";
import { threadToken } from "./thread-token-cache.js";

/**
 * GitHub's reads for the issue tools, made as the Thread's `gh` would: the
 * owner's GITHUB_TOKEN for the Thread, else their dx GitHub connection, so
 * a subscription never sees more than its owner can. The token never
 * leaves this file: callers get an `IssueReader` that closes over it.
 */

export class GitHubUnavailable extends Error {
  override readonly name = "GitHubUnavailable";
  constructor(
    message: string,
    /** GitHub's HTTP status, when it answered. */
    readonly status?: number,
  ) {
    super(message);
  }
}

const API = "https://api.github.com";

/**
 * Resolves the token the Thread's `gh` would use from D1: the owner's
 * GITHUB_TOKEN for the Thread, else their dx GitHub connection. Both reads
 * start together.
 */
const resolveGitHubToken = async (
  env: GitHubEnv,
  db: D1Database,
  threadId: string,
  ownerUserId: string,
): Promise<string | undefined> => {
  const [environment, connection] = await Promise.all([
    Effect.runPromise(
      Effect.result(resolveExecutionEnvironment({ ...env, DB: db }, threadId)),
    ),
    readGitHubUserAccessToken(env, db, ownerUserId).catch(() => undefined),
  ]);
  if (Result.isSuccess(environment)) {
    // GH_TOKEN is reserved for dx's gh wrapper; GITHUB_TOKEN is the owner's.
    const value = environment.success.values.find(
      ({ name }) => name === "GITHUB_TOKEN",
    );
    const token = value === undefined ? "" : Redacted.value(value.value).trim();
    if (token !== "") return token;
  }
  return connection;
};

/**
 * The token the Thread's `gh` would use and the owner it belongs to, or
 * undefined when the Thread is gone or D1 cannot be read. A token resolved
 * moments ago is reused while nothing it depends on changed; see
 * `thread-token-cache.ts`. Never rejects.
 */
const githubTokenForThread = async (
  env: GitHubEnv,
  db: D1Database,
  threadId: string,
) => {
  try {
    const found = await threadToken(db, threadId, "gh", (ownerUserId) =>
      resolveGitHubToken(env, db, threadId, ownerUserId),
    );
    return found === undefined
      ? undefined
      : { ownerUserId: found.ownerUserId, token: found.token };
  } catch {
    return undefined;
  }
};

/** The token the Thread's `gh` would use, or undefined. */
export const githubToken = async (
  env: GitHubEnv,
  db: D1Database,
  threadId: string,
  ownerUserId: string,
): Promise<string | undefined> => {
  const found = await githubTokenForThread(env, db, threadId);
  return found?.ownerUserId === ownerUserId
    ? found.token
    : resolveGitHubToken(env, db, threadId, ownerUserId);
};

const get = async <T>(token: string, path: string): Promise<T> => {
  const response = await fetch(`${API}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "dx-automations",
      "x-github-api-version": "2022-11-28",
    },
  });
  if (response.status === 404)
    throw new GitHubUnavailable(
      `GitHub answered 404 for ${path.split("?")[0]}: the repository or item does not exist or this token cannot see it.`,
      404,
    );
  if (!response.ok)
    throw new GitHubUnavailable(
      `GitHub answered ${response.status} for ${path.split("?")[0]}.`,
      response.status,
    );
  return (await response.json()) as T;
};

/** Reads one pull request once, for a subscription made after it opened. */
const readPullSubject = async (
  token: string,
  repository: string,
  number: number,
) =>
  pullSubject(
    await get<unknown>(token, `/repos/${repository}/pulls/${number}`),
  );

/**
 * Reads an issue or a pull request by number: GitHub numbers both in one
 * sequence, and its issues API answers for both. For a pull request it also
 * says when it merged (`pull_request.merged_at`), so one request is enough;
 * only an answer without that field reads the pull request too.
 */
const readItemSubject = async (
  token: string,
  repository: string,
  number: number,
) => {
  const item = await get<{ pull_request?: { merged_at?: unknown } }>(
    token,
    `/repos/${repository}/issues/${number}`,
  );
  if (item.pull_request === undefined)
    return { kind: "issue" as const, subject: pullSubject(item) };
  if (
    typeof item.pull_request === "object" &&
    item.pull_request !== null &&
    "merged_at" in item.pull_request
  )
    return {
      kind: "pull" as const,
      subject: pullSubject({ ...item, merged_at: item.pull_request.merged_at }),
    };
  return {
    kind: "pull" as const,
    subject: await readPullSubject(token, repository, number),
  };
};

/** Checks the token reaches the repository. */
const checkRepository = (token: string, repository: string) =>
  get<{ full_name: string }>(token, `/repos/${repository}`);

interface CheckRun {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly html_url: string | null;
}
interface CommitStatus {
  readonly context: string;
  readonly state: string;
  readonly target_url: string | null;
  readonly description: string | null;
}
interface WorkflowRun {
  readonly id: number;
  readonly name: string | null;
  readonly path: string;
  readonly status: string | null;
  readonly conclusion: string | null;
  readonly html_url: string;
  readonly run_attempt?: number;
}

/** One CI result: done or not, its outcome, and its parts. */
interface CiState {
  readonly done: boolean;
  readonly outcome: string;
  readonly parts: ReadonlyArray<{
    readonly name: string;
    readonly result: string;
    readonly url?: string;
  }>;
  readonly url?: string;
}

const failing = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
  "error",
  "stale",
]);

/** The commit's CI as the subscription's filter sees it, if it has any. */
const readCi = async (
  token: string,
  repository: string,
  filter: SubscriptionFilter,
): Promise<CiState | undefined> => {
  const sha = filter.commitSha as string;
  // Without a workflow, workflow_run means the commit's whole rollup.
  if (filter.workflowFile !== undefined || filter.workflow !== undefined) {
    const { workflow_runs } = await get<{ workflow_runs: WorkflowRun[] }>(
      token,
      `/repos/${repository}/actions/runs?head_sha=${sha}&per_page=100`,
    );
    const run = workflow_runs
      .filter((candidate) =>
        filter.workflowFile !== undefined
          ? candidate.path
              .split("@")[0]
              ?.endsWith(`/${filter.workflowFile}`) === true
          : candidate.name === filter.workflow,
      )
      .sort((left, right) => right.id - left.id)[0];
    if (run === undefined) return undefined;
    const done = run.status === "completed";
    return {
      done,
      outcome: done ? (run.conclusion ?? "neutral") : (run.status ?? "queued"),
      parts: [
        {
          name: run.name ?? filter.workflowFile ?? "workflow",
          result: run.conclusion ?? run.status ?? "queued",
          url: run.html_url,
        },
      ],
      url: run.html_url,
    };
  }
  const [checks, combined] = await Promise.all([
    filter.ciEvent === "status"
      ? Promise.resolve({ check_runs: [] as CheckRun[] })
      : get<{ check_runs: CheckRun[] }>(
          token,
          `/repos/${repository}/commits/${sha}/check-runs?per_page=100`,
        ),
    filter.ciEvent === "check_run"
      ? Promise.resolve({ statuses: [] as CommitStatus[] })
      : get<{ statuses: CommitStatus[] }>(
          token,
          `/repos/${repository}/commits/${sha}/status`,
        ),
  ]);
  // GitHub keeps every attempt; the newest run of each name counts.
  const latest = new Map<string, CheckRun>();
  for (const run of checks.check_runs)
    if ((latest.get(run.name)?.id ?? -1) < run.id) latest.set(run.name, run);
  let parts = [
    ...[...latest.values()].map((run) => ({
      name: run.name,
      result:
        run.status === "completed" ? (run.conclusion ?? "neutral") : run.status,
      done: run.status === "completed",
      ...(run.html_url === null ? {} : { url: run.html_url }),
    })),
    ...combined.statuses.map((status) => ({
      name: status.context,
      result: status.state,
      done: status.state !== "pending",
      ...(status.target_url === null ? {} : { url: status.target_url }),
    })),
  ];
  if (filter.ciEvent === "check_run")
    parts = parts.filter(({ name }) => name === filter.checkName);
  if (filter.ciEvent === "status")
    parts = parts.filter(({ name }) => name === filter.statusContext);
  if (parts.length === 0) return undefined;
  const done = parts.every((part) => part.done);
  const outcome = !done
    ? "pending"
    : parts.some(({ result }) => failing.has(result))
      ? "failure"
      : "success";
  return {
    done,
    outcome,
    parts: parts
      .map(({ done: _done, ...part }) => part)
      .sort((left, right) => left.name.localeCompare(right.name)),
  };
};

const digest = async (value: unknown) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify(value)),
      ),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

/**
 * The event a settled CI result delivers. Its key is the result's digest,
 * so a rerun that changes the outcome is new and the same result is not.
 */
const ciEvent = async (
  repository: string,
  filter: SubscriptionFilter,
  state: CiState,
): Promise<SourceEvent> => {
  const sha = filter.commitSha as string;
  const what =
    filter.workflowFile ??
    filter.workflow ??
    filter.checkName ??
    filter.statusContext ??
    "CI";
  const passed = state.outcome === "success";
  return {
    key: `ci:${(await digest(state)).slice(0, 40)}`,
    kind: "ci",
    label: `${what} on ${short(sha)} ${passed ? "passed" : state.outcome === "failure" ? "failed" : `finished: ${state.outcome}`}`,
    // Printed as dx's own line, so only GitHub's own link (#2693).
    url: state.url?.startsWith("https://github.com/")
      ? state.url
      : `https://github.com/${repository}/commit/${sha}/checks`,
    commit: {
      sha,
      ...(filter.branch === undefined ? {} : { branch: filter.branch }),
    },
    checks: state.parts.slice(0, 50),
    detail: {
      sha,
      ...(filter.branch === undefined ? {} : { branch: filter.branch }),
      result: passed
        ? "passed"
        : state.outcome === "failure"
          ? "failed"
          : "finished",
      checks: state.parts
        .slice(0, 50)
        .map(({ name, result }) => ({ name: name.slice(0, 100), result })),
    },
  };
};

/** Every read the issue tools make, with one token. */
const readerOf = (token: string): IssueReader => ({
  checkRepository: async (repository) => {
    await checkRepository(token, repository);
  },
  readsRepository: async (repository) => {
    try {
      await checkRepository(token, repository);
      return true;
    } catch (error) {
      if (error instanceof GitHubUnavailable && error.status === 404)
        return false;
      throw error;
    }
  },
  resolveCommit: async (repository, sha) =>
    (await get<{ sha: string }>(token, `/repos/${repository}/commits/${sha}`))
      .sha,
  readItem: (repository, number) => readItemSubject(token, repository, number),
  readPull: (repository, number) => readPullSubject(token, repository, number),
  ciResult: async (repository, filter) => {
    // One check settling says little: read the whole rollup.
    const state = await readCi(token, repository, filter);
    return state?.done === true
      ? ciEvent(repository, filter, state)
      : undefined;
  },
});

/** How long after its last activity a Thread may still have opened a PR. */
const OPENER_WINDOW_MS = 10 * 60_000;

/** GitHub's part of the issue tools on its adapter. */
export const githubIssueEvents = (
  env: GitHubEnv,
  db: D1Database,
): IssueEvents => ({
  threadReader: async (threadId) => {
    const found = await githubTokenForThread(env, db, threadId);
    return found === undefined
      ? undefined
      : {
          ownerUserId: found.ownerUserId,
          reader: found.token === undefined ? undefined : readerOf(found.token),
        };
  },
  ownerReader: async (threadId, ownerUserId) => {
    const token = await githubToken(env, db, threadId, ownerUserId);
    return token === undefined ? undefined : readerOf(token);
  },
  // The dx GitHub App's webhooks bring every subscription event.
  hearsRepository: async (repository) =>
    (await db
      .prepare(
        `SELECT 1 AS found FROM github_installation_repository AS r
           JOIN github_installation AS i ON i.installation_id = r.installation_id
          WHERE r.full_name = ? COLLATE NOCASE AND i.status = 'active' LIMIT 1`,
      )
      .bind(repository)
      .first<number>("found")) !== null,
  // A Thread's `gh` runs as its owner, so only the author's login names it.
  openingThread: async (repository, author, now) => {
    const rows = (
      await db
        .prepare(
          `SELECT t.id, t.owner_user_id, t.project_id, t.activity_status
             FROM threads AS t
             JOIN github_user_authorization AS g
               ON g.user_id = t.owner_user_id
              AND g.provider_account_login = ?2 COLLATE NOCASE AND g.status = 'active'
            WHERE t.lifecycle_state = 'active'
              -- A Space's agent starts threads to do the work; it opens no PRs,
              -- so a working Space never hides which of its threads did.
              AND t.kind != 'space'
              AND (EXISTS (SELECT 1 FROM project_repository AS r
                     WHERE r.project_id = t.project_id AND r.provider = 'github'
                       AND r.full_name = ?1 COLLATE NOCASE)
                -- A Git remote alias names the repository by another URL.
                OR EXISTS (SELECT 1 FROM project_remote_alias AS a
                     WHERE a.project_id = t.project_id
                       AND a.web_url = 'https://github.com/' || ?1 COLLATE NOCASE))
              AND (t.activity_status = 'working' OR t.last_activity_at >= ?3)
            LIMIT 10`,
        )
        .bind(
          repository,
          author,
          new Date(now.getTime() - OPENER_WINDOW_MS).toISOString(),
        )
        .all<{
          id: string;
          owner_user_id: string;
          project_id: string;
          activity_status: string;
        }>()
    ).results;
    const working = rows.filter((row) => row.activity_status === "working");
    const chosen =
      working.length === 1
        ? working[0]
        : rows.length === 1
          ? rows[0]
          : undefined;
    return {
      ...(chosen === undefined
        ? {}
        : { thread: { id: chosen.id, ownerUserId: chosen.owner_user_id } }),
      candidates: rows.length,
    };
  },
});
