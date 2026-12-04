import {
  PersistenceUnavailable,
  SourceWorkspaceRepository,
  ThreadId,
} from "@dx/domain";
import type { SandboxFactory } from "@flue/runtime";
import { Effect, Exit, Layer, Schema } from "effect";
import { executionWorkspaceLogger } from "../logging.js";
import { prepareWithDiskRecovery } from "../orb-disk/recovery.js";
import { ensureThreadProjectOrbFilesImported } from "../projects/orb-script-import.js";
import {
  SourceRuntimeBroker,
  type SourceRuntimeBrokerShape,
} from "../source-control/runtime.js";
import type {
  SourceControlShape,
  SourceThread,
  SourceThreadRead,
} from "../source-control/source-control.js";
import {
  type SourceWorkspaceAssetVerification,
  type SourceWorkspaceDiskOptions,
  type SourceWorkspacePreparationPhase,
  SourceWorkspaceService,
  SourceWorkspaceServiceWithBroker,
} from "../source-control/source-workspace.js";
import { GIT_CREDENTIAL_HELPER_PATH } from "../source-control/workspace-assets.js";
import { readSourceThread } from "../threads/threads.js";
import {
  type AdditionalRepositoryFailure,
  type AdditionalRepositoryFailureReason,
  rememberAdditionalRepositoryFailures,
} from "./additional-repository-note.js";
import { withSourceCommandAdmission } from "./guest/source-command-admission.js";
import { workspacePreparationFor } from "./workspace-preparation.js";

/**
 * Source preparation for every Execution provider: the brokered source
 * runtime, clone and setup/resume hooks, the `gh` wrapper, and source-command
 * admission on the agent's sandbox. Core runs it over a provider's raw guest.
 */

export interface SourceWorkspaceRuntimeOptions {
  readonly broker?: SourceRuntimeBrokerShape;
  readonly program?: string;
  readonly verifyAssets?: SourceWorkspaceAssetVerification;
}

export const sourceWorkspaceLayer = (
  sourceControl: SourceControlShape,
  options?: SourceWorkspaceRuntimeOptions,
) => {
  const broker = Layer.succeed(
    SourceRuntimeBroker,
    options?.broker ?? sourceControl.runtimeBroker(),
  );
  const deferredBroker = SourceRuntimeBroker.of({
    withCommandEnvironment: (
      read,
      request,
      callback,
      targetProviderRepositoryId,
    ) =>
      Effect.gen(function* () {
        return yield* (yield* SourceRuntimeBroker).withCommandEnvironment(
          read,
          request,
          callback,
          targetProviderRepositoryId,
        );
      }).pipe(Effect.provide(broker)),
  });
  const repository = sourceControl.sourceWorkspaceRepository;
  const configuration = sourceControl.workspaceConfiguration;
  const workspace = SourceWorkspaceServiceWithBroker(
    deferredBroker,
    options?.program,
    options?.verifyAssets,
    configuration.shallowClone,
  ).pipe(Layer.provide(sourceControl.sourceWorkspaceRepository));
  return {
    activation: Layer.mergeAll(workspace, repository),
    runtime: Layer.mergeAll(workspace, broker, repository),
  };
};

/** dx's source programs on a new Orb, ahead of its first run. */
export const installSourceWorkspaceAssets = (
  sourceControl: SourceControlShape,
  /** The Thread as activation read it: owner and Project. */
  thread: SourceThread,
  sandbox: Parameters<typeof workspacePreparationFor>[0],
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* SourceWorkspaceService;
      yield* service.installAssets(thread, workspacePreparationFor(sandbox));
    }).pipe(Effect.provide(sourceWorkspaceLayer(sourceControl).activation)),
  );

/**
 * Reads the Thread's source, so an activation can read it while the Orb
 * opens. Settles with its outcome; never rejects.
 */
export const readSourceWorkspace = (
  sourceControl: Pick<SourceControlShape, "sourceWorkspaceRepository">,
  /** The Thread as activation read it; undefined for no active Thread. */
  thread: Promise<SourceThreadRead | undefined>,
) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const read = yield* Effect.tryPromise({
        try: () => thread,
        catch: (cause) =>
          PersistenceUnavailable.new(
            { operation: "source-workspace.readSourceWorkspace" },
            cause,
          ),
      });
      if (read === undefined)
        return yield* Effect.fail(new Error("Thread is not active."));
      return yield* sourceRecordOf(read.thread);
    }).pipe(Effect.provide(sourceControl.sourceWorkspaceRepository)),
  );

/** The Thread's source record, for the Thread its caller read. */
const sourceRecordOf = (thread: SourceThread) =>
  Effect.gen(function* () {
    const threadId = yield* Schema.decodeUnknownEffect(ThreadId)(
      thread.threadId,
    );
    return yield* (yield* SourceWorkspaceRepository).findByThreadId({
      threadId,
      ownerUserId: thread.ownerUserId,
      projectId: thread.projectId,
    });
  });

/**
 * Prepares the Thread's source in its Orb and returns the turn's cwd. A full
 * disk is cleaned up and retried once, then starts the turn in recovery mode
 * (see orb-disk/recovery.ts). The Project's repository Orb files are imported
 * into its scripts first, once (`projects/orb-script-import.ts`); a failed
 * import never holds the Orb back.
 */
export const activateSourceWorkspace = async (
  sourceControl: SourceControlShape,
  db: D1Database,
  threadId: string,
  /**
   * The Thread as activation read it (owner, Project, whether it is active),
   * for the preparation's credentialed steps; undefined when it is not a
   * Thread this activation read.
   */
  thread: Promise<SourceThreadRead | undefined>,
  sandbox: Parameters<typeof workspacePreparationFor>[0],
  runThreadHooks = true,
  options?: SourceWorkspaceRuntimeOptions,
  onPreparationPhase?: (
    phase: SourceWorkspacePreparationPhase,
  ) => Effect.Effect<void>,
  disk?: SourceWorkspaceDiskOptions,
  source?: ReturnType<typeof readSourceWorkspace>,
) => {
  // Awaited after the steps below; a failure before then leaves it handled.
  thread.catch(() => undefined);
  // The source read tells whether the Project's repository files still
  // need importing, so an imported Project costs activation nothing more.
  // A read from before an import that saved scripts lacks them: read again.
  if (runThreadHooks) {
    const read = source ?? readSourceWorkspace(sourceControl, thread);
    const exit = await read;
    source =
      Exit.isSuccess(exit) &&
      exit.value.orbImportPending === true &&
      (await ensureThreadProjectOrbFilesImported({
        db,
        sourceControl,
        threadId,
      }))
        ? undefined
        : read;
  }
  const preparation = workspacePreparationFor(sandbox);
  const read = await thread;
  if (read === undefined) throw new Error("Thread is not active.");
  // Each clone or fetch credential re-reads the Thread right before it is
  // handed out (`ActivationThread`): one statement, on activation only.
  const activation = {
    read,
    reread: () => readSourceThread(db, threadId),
  };
  return prepareWithDiskRecovery(threadId, preparation, disk, (attemptDisk) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* SourceWorkspaceService;
        return yield* runThreadHooks
          ? service.activate(activation, preparation, onPreparationPhase, {
              ...(attemptDisk === undefined ? {} : { disk: attemptDisk }),
              ...(source === undefined ? {} : { source }),
            })
          : service.prepare(activation, preparation, attemptDisk);
      }).pipe(
        Effect.provide(sourceWorkspaceLayer(sourceControl, options).activation),
      ),
    ),
  );
};

/**
 * Installs each connected provider's command-line tool (GitHub's `gh`
 * wrapper), whatever the Thread's source. It runs on every agent activation
 * and on a daemon bootstrap, never on a resident wake (the tool is already in
 * that immutable workspace), and never blocks activation: without it the tool
 * is merely unauthenticated.
 */
export const ensureProviderClis = async (
  sourceControl: Pick<SourceControlShape, "cli" | "connectedClis">,
  threadId: string,
  sandbox: {
    readonly commands: {
      readonly run: (
        command: string,
        options: {
          readonly envs: Record<string, string>;
          readonly timeoutMs: number;
        },
      ) => Promise<{ readonly exitCode?: number; readonly stderr?: string }>;
    };
  },
  // Activation reads it beside the workspace open, from the owner it holds.
  connected: Promise<ReadonlyArray<string>>,
) => {
  let providers: ReadonlyArray<string>;
  try {
    providers = await connected;
  } catch (error) {
    executionWorkspaceLogger.warn("Provider CLI installation failed.", {
      event: "provider_cli_wrapper",
      threadId,
      error: (error instanceof Error ? error.message : String(error)).slice(
        0,
        1_000,
      ),
    });
    return;
  }
  for (const provider of providers) {
    const cli = sourceControl.cli(provider);
    if (cli === undefined) continue;
    const message = `${cli.displayName} CLI wrapper installation failed.`;
    const event = `${provider}_cli_wrapper`;
    let failure: { readonly exitCode: number; readonly stderrTail: string };
    try {
      const result = await sandbox.commands.run(cli.installCommand, {
        envs: { ...cli.installEnvironment() },
        timeoutMs: 10_000,
      });
      if ((result.exitCode ?? 0) === 0) continue;
      // A provider that reports a failed exit instead of rejecting.
      failure = {
        exitCode: result.exitCode ?? 0,
        stderrTail: (result.stderr ?? "").trimEnd().slice(-500),
      };
    } catch (error) {
      executionWorkspaceLogger.warn(message, {
        event,
        threadId,
        error: (error instanceof Error ? error.message : String(error)).slice(
          0,
          1_000,
        ),
      });
      continue;
    }
    executionWorkspaceLogger.warn(message, {
      event,
      threadId,
      ...failure,
    });
  }
};

export const ADDITIONAL_REPOSITORIES_DIRECTORY = "/home/user/workspace/repos";
const ADDITIONAL_CLONE_TIMEOUT_MS = 300_000;

interface AdditionalRepositoryRow {
  readonly provider: string;
  readonly full_name: string;
  readonly clone_url: string;
  readonly owner_user_id: string;
}

/**
 * Directory names under `~/workspace/repos`: the repository name, or
 * `<owner>-<name>` when two additional repositories share a name.
 */
export const additionalRepositoryDirectories = (
  fullNames: ReadonlyArray<string>,
) => {
  const base = (fullName: string) => fullName.split("/").at(-1) ?? fullName;
  return fullNames.map((fullName) =>
    fullNames.filter((other) => base(other) === base(fullName)).length > 1
      ? fullName.replaceAll("/", "-")
      : base(fullName),
  );
};

/**
 * Clones each missing directory into a sibling temporary path and renames it
 * into place, so an interrupted clone never leaves a partial repository. An
 * existing directory is the user's work and is never touched. A GitHub
 * credential reaches Git only through the template's exact-repository helper.
 * A transfer that sends nothing for `DX_CLONE_STALL_SECONDS` (Git's
 * keepalives count, so a slow pack still passes) is stopped and tried once
 * more, so a stalled connection fails in about a minute instead of holding
 * the turn for the whole timeout (#1689). A failure prints
 * `dx-clone-failed: <status>` and Git's last lines, and exits 0: providers
 * may reject a nonzero exit, and the reason is what the agent needs.
 */
const ADDITIONAL_CLONE_COMMAND = `set -u
target="$DX_REPOSITORIES_ROOT/$DX_REPOSITORY_DIRECTORY"
test -e "$target" && exit 0
mkdir -p -- "$DX_REPOSITORIES_ROOT" || exit 1
temporary="$DX_REPOSITORIES_ROOT/.dx-clone-$DX_INVOCATION_ID"
errors="$temporary.err"
rm -rf -- "$temporary"
if test -n "\${GH_TOKEN:-}" && test -x "$DX_GIT_HELPER"; then
  set -- -c credential.helper= -c "credential.helper=$DX_GIT_HELPER" -c credential.useHttpPath=true
else
  unset GH_TOKEN
  set -- -c credential.helper=
fi
set -- "$@" -c credential.interactive=false -c protocol.file.allow=never -c protocol.ext.allow=never -c protocol.ssh.allow=never -c http.lowSpeedLimit=1 -c "http.lowSpeedTime=\${DX_CLONE_STALL_SECONDS:-60}"
attempt=1
while :; do
  if git "$@" clone --quiet -- "$DX_CLONE_URL" "$temporary" 2> "$errors"; then
    rm -f -- "$errors"
    # mv -T is GNU's; a runner on macOS renames into the free target plainly.
    mv -T -- "$temporary" "$target" 2>/dev/null || { test ! -e "$target" && mv -- "$temporary" "$target"; }
    exit $?
  fi
  status=$?
  rm -rf -- "$temporary"
  # Refused credentials and missing repositories fail the same way again.
  if test "$attempt" -ge 2 || grep -qiE 'authentication|(could not read|unable to get) (username|password)|not found|requested URL returned error: 40[134]' "$errors"; then
    break
  fi
  attempt=2
done
echo "dx-clone-failed: $status"
tail -c 600 "$errors" | tr -d '\\r' | tail -n 4
rm -f -- "$errors"`;

const CLONE_FAILED = /^dx-clone-failed: (\d+)\n?/m;

/** Git's words, without URL userinfo, bounded for logs and the agent. */
const cloneDetail = (text: string) =>
  text
    .replace(/(\w+:\/\/)[^/\s@]+@/g, "$1")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 300);

const cloneFailureReason = (
  detail: string,
): AdditionalRepositoryFailureReason =>
  /operation too slow|transfer rate|lowSpeed/i.test(detail)
    ? "stalled"
    : /authentication|(could not read|unable to get) (username|password)|returned error: 40[13]/i.test(
          detail,
        )
      ? "authorization"
      : /not found|returned error: 404/i.test(detail)
        ? "not-found"
        : "failed";

/**
 * The Project's additional repositories for the Thread, or undefined when
 * they could not be read (logged; activation goes on without them).
 */
export const readAdditionalRepositories = async (
  db: D1Database,
  threadId: string,
): Promise<ReadonlyArray<AdditionalRepositoryRow> | undefined> => {
  try {
    return (
      await db
        .prepare(
          `SELECT additional.provider, additional.full_name,
                  additional.clone_url, thread.owner_user_id
             FROM threads AS thread
             JOIN project_additional_repository AS additional
               ON additional.project_id = thread.project_id
            WHERE thread.id = ?
            ORDER BY additional.position`,
        )
        .bind(threadId)
        .all<AdditionalRepositoryRow>()
    ).results;
  } catch {
    executionWorkspaceLogger.warn(
      "Additional repositories could not be read.",
      { event: "additional_repository_clone", threadId, outcome: "error" },
    );
    return undefined;
  }
};

/**
 * Clones the Project's additional repositories beside the primary checkout,
 * on behalf of the Thread owner: a GitHub or Bitbucket repository uses the
 * owner's own token when they have connected that provider, and anything else
 * clones anonymously. It runs on every activation, skips existing directories, and
 * never blocks activation: a repository the owner cannot reach is logged and
 * left absent.
 */
export const cloneAdditionalRepositories = async (
  sourceControl: Pick<SourceControlShape, "ownerClone">,
  db: D1Database,
  threadId: string,
  sandbox: {
    readonly commands: {
      readonly run: (
        command: string,
        options: {
          readonly envs: Record<string, string>;
          readonly timeoutMs: number;
        },
      ) => Promise<{ readonly exitCode?: number; readonly stdout?: string }>;
    };
  },
  readOwnerToken: (provider: string, userId: string) => Promise<string> = (
    provider,
    userId,
  ) => {
    const clone = sourceControl.ownerClone(provider);
    return clone === undefined
      ? Promise.reject(new Error("Provider is not connected."))
      : clone.token(userId);
  },
  // Activation reads them beside the workspace open.
  repositories: Promise<
    ReadonlyArray<AdditionalRepositoryRow> | undefined
  > = readAdditionalRepositories(db, threadId),
) => {
  const rows = await repositories;
  if (rows === undefined || rows.length === 0) return;
  // The owner's token goes into the Orb only for a Thread active right now,
  // as for the primary checkout's credential: the rows were read beside the
  // workspace open, which may be minutes before this clone. One statement,
  // only for a Project with additional repositories.
  const now = await readSourceThread(db, threadId);
  if (now === undefined || !now.active) {
    executionWorkspaceLogger.info(
      "Additional repositories skipped: the Thread is not active.",
      { event: "additional_repository_clone", threadId, outcome: "inactive" },
    );
    return;
  }
  const directories = additionalRepositoryDirectories(
    rows.map(({ full_name }) => full_name),
  );
  const failures: Array<AdditionalRepositoryFailure> = [];
  const present: Array<string> = [];
  // A token, or why there is none: `absent` (not connected, or the
  // connection ended) clones anonymously, which still reaches a public
  // repository; `unavailable` (the connection stands but its token could not
  // be renewed just now) does not, since an anonymous clone would fail and
  // misreport the connection as needing a reconnect.
  const ownerTokens = new Map<
    string,
    Promise<string | "absent" | "unavailable">
  >();
  const ownerToken = (provider: string, userId: string) => {
    const key = `${provider}:${userId}`;
    let token = ownerTokens.get(key);
    if (token === undefined) {
      token = readOwnerToken(provider, userId).catch((cause) =>
        sourceControl.ownerClone(provider)?.unavailable(cause) === true
          ? ("unavailable" as const)
          : ("absent" as const),
      );
      ownerTokens.set(key, token);
    }
    return token;
  };
  for (const [index, row] of rows.entries()) {
    const directory = directories[index] as string;
    const base = {
      DX_REPOSITORIES_ROOT: ADDITIONAL_REPOSITORIES_DIRECTORY,
      DX_REPOSITORY_DIRECTORY: directory,
      DX_CLONE_URL: row.clone_url,
      DX_INVOCATION_ID: crypto.randomUUID(),
      DX_GIT_HELPER: GIT_CREDENTIAL_HELPER_PATH,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "/bin/false",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    let token: string | undefined;
    try {
      // Providers may reject a nonzero exit, so presence is printed.
      const presence = await sandbox.commands.run(
        'if test -e "$DX_REPOSITORIES_ROOT/$DX_REPOSITORY_DIRECTORY"; then echo present; else echo absent; fi',
        { envs: base, timeoutMs: 10_000 },
      );
      if (presence.stdout?.trim() !== "absent") {
        present.push(directory);
        continue;
      }
      const clone = sourceControl.ownerClone(row.provider);
      const owned =
        clone === undefined
          ? "absent"
          : await ownerToken(row.provider, row.owner_user_id);
      if (owned === "unavailable")
        throw new AdditionalCloneFailed("credentials-unavailable", "");
      token = owned === "absent" ? undefined : owned;
      const result = await sandbox.commands.run(ADDITIONAL_CLONE_COMMAND, {
        envs:
          token === undefined || clone === undefined
            ? base
            : {
                ...base,
                ...clone.environment(token, {
                  fullName: row.full_name,
                  cloneUrl: row.clone_url,
                }),
              },
        timeoutMs: ADDITIONAL_CLONE_TIMEOUT_MS,
      });
      if ((result.exitCode ?? 0) !== 0)
        throw new Error(`git clone exited with ${result.exitCode}.`);
      const failed = CLONE_FAILED.exec(result.stdout ?? "");
      if (failed !== null) {
        const detail = cloneDetail(
          (result.stdout ?? "").slice(failed.index + failed[0].length),
        );
        throw new AdditionalCloneFailed(cloneFailureReason(detail), detail);
      }
      present.push(directory);
      executionWorkspaceLogger.info("Additional repository cloned.", {
        event: "additional_repository_clone",
        threadId,
        directory,
        authenticated: token !== undefined,
        outcome: "cloned",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reason =
        error instanceof AdditionalCloneFailed
          ? error.reason
          : /timed out/i.test(message)
            ? "timed-out"
            : "failed";
      const detail =
        error instanceof AdditionalCloneFailed
          ? error.detail
          : cloneDetail(message);
      executionWorkspaceLogger.warn("Additional repository clone failed.", {
        event: "additional_repository_clone",
        threadId,
        directory,
        provider: row.provider,
        outcome: "error",
        reason,
        error: detail,
      });
      failures.push({
        provider: row.provider,
        fullName: row.full_name,
        cloneUrl: row.clone_url,
        directory,
        reason,
        authenticated: token !== undefined,
        ...(detail === "" ? {} : { detail }),
      });
    }
  }
  // The turn this activation starts tells its agent (#1689).
  rememberAdditionalRepositoryFailures(threadId, failures, present);
};

class AdditionalCloneFailed extends Error {
  constructor(
    readonly reason: AdditionalRepositoryFailureReason,
    readonly detail: string,
  ) {
    super(`git clone failed (${reason}): ${detail}`);
  }
}

/**
 * Admits the agent's source commands (push, repository reads) through the
 * Thread's source runtime.
 */
export const withSourceRuntimeAdmission = (
  factory: SandboxFactory,
  sourceControl: SourceControlShape,
  options?: SourceWorkspaceRuntimeOptions,
): SandboxFactory => {
  const runtimeLayer = sourceWorkspaceLayer(sourceControl, options).runtime;
  return withSourceCommandAdmission(
    factory,
    (read) =>
      Effect.runPromise(
        sourceRecordOf(read.thread).pipe(Effect.provide(runtimeLayer)),
      ),
    (read, request, callback) =>
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* (yield* SourceRuntimeBroker).withCommandEnvironment(
            read,
            request,
            (environment) => Effect.promise(() => callback(environment)),
          );
        }).pipe(Effect.provide(runtimeLayer)),
      ),
  );
};
