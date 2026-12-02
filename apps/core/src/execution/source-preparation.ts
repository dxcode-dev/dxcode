import { SourceWorkspaceRepository, ThreadId } from "@dx/domain";
import { D1Client } from "@effect/sql-d1";
import type { SandboxFactory } from "@flue/runtime";
import { Effect, Exit, Layer, Schema } from "effect";
import type { Bindings } from "../http/types.js";
import { executionWorkspaceLogger } from "../logging.js";
import { prepareWithDiskRecovery } from "../orb-disk/recovery.js";
import { ensureThreadProjectOrbFilesImported } from "../projects/orb-script-import.js";
import { SettingsAudit } from "../settings/audit.js";
import { SettingsService } from "../settings/service.js";
import { WorkspaceRepositoryD1 } from "../settings/workspace/repository-d1.js";
import { WorkspacePolicyRepositoryD1 } from "../settings/workspace-policy/repository-d1.js";
import { WorkspacePolicyService } from "../settings/workspace-policy/service.js";
import { loadSourceWorkspaceConfiguration } from "../source-control/configuration.js";
import {
  sourceControlProvider,
  sourceControlProviders,
} from "../source-control/provider-registry.js";
import {
  SourceAuthorizationPolicyLive,
  SourceRuntimeBroker,
  type SourceRuntimeBrokerShape,
} from "../source-control/runtime.js";
import { sourceRuntimeBroker } from "../source-control/runtime-broker.js";
import {
  type SourceWorkspaceAssetVerification,
  type SourceWorkspaceDiskOptions,
  type SourceWorkspacePreparationPhase,
  SourceWorkspaceService,
  SourceWorkspaceServiceWithBroker,
} from "../source-control/source-workspace.js";
import { SourceWorkspaceRepositoryD1 } from "../source-control/source-workspace-repository-d1.js";
import { GIT_CREDENTIAL_HELPER_PATH } from "../source-control/workspace-assets.js";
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
  bindings: Bindings,
  db: D1Database,
  options?: SourceWorkspaceRuntimeOptions,
) => {
  const d1 = D1Client.layer({ db });
  const workspaces = WorkspaceRepositoryD1(db).pipe(Layer.provide(d1));
  const settings = SettingsService.layer.pipe(Layer.provide(workspaces));
  const workspacePolicy = WorkspacePolicyService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        workspaces,
        settings,
        WorkspacePolicyRepositoryD1(db),
        SettingsAudit.layer,
      ),
    ),
  );
  const authorizationPolicy = SourceAuthorizationPolicyLive.pipe(
    Layer.provide(workspacePolicy),
  );
  const broker = Layer.succeed(
    SourceRuntimeBroker,
    options?.broker ??
      sourceRuntimeBroker({ db, bindings, authorizationPolicy }),
  );
  const deferredBroker = SourceRuntimeBroker.of({
    withCommandEnvironment: (
      threadId,
      actorUserId,
      request,
      callback,
      targetProviderRepositoryId,
    ) =>
      Effect.gen(function* () {
        return yield* (yield* SourceRuntimeBroker).withCommandEnvironment(
          threadId,
          actorUserId,
          request,
          callback,
          targetProviderRepositoryId,
        );
      }).pipe(Effect.provide(broker)),
  });
  const repository = SourceWorkspaceRepositoryD1(db);
  const configuration = loadSourceWorkspaceConfiguration(bindings);
  const workspace = SourceWorkspaceServiceWithBroker(
    deferredBroker,
    options?.program,
    options?.verifyAssets,
    configuration.shallowClone,
  ).pipe(Layer.provide(SourceWorkspaceRepositoryD1(db)));
  return {
    activation: Layer.mergeAll(workspace, repository),
    runtime: Layer.mergeAll(workspace, broker, repository),
  };
};

/** dx's source programs on a new Orb, ahead of its first run. */
export const installSourceWorkspaceAssets = (
  bindings: Bindings,
  db: D1Database,
  threadId: string,
  sandbox: Parameters<typeof workspacePreparationFor>[0],
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* SourceWorkspaceService;
      yield* service.installAssets(threadId, workspacePreparationFor(sandbox));
    }).pipe(Effect.provide(sourceWorkspaceLayer(bindings, db).activation)),
  );

/**
 * Reads the Thread's source, so an activation can read it while the Orb
 * opens. Settles with its outcome; never rejects.
 */
export const readSourceWorkspace = (db: D1Database, threadId: string) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const id = yield* Schema.decodeUnknownEffect(ThreadId)(threadId);
      return yield* (yield* SourceWorkspaceRepository).findByThreadId(id);
    }).pipe(Effect.provide(SourceWorkspaceRepositoryD1(db))),
  );

/**
 * Prepares the Thread's source in its Orb and returns the turn's cwd. A full
 * disk is cleaned up and retried once, then starts the turn in recovery mode
 * (see orb-disk/recovery.ts). The Project's repository Orb files are imported
 * into its scripts first, once (`projects/orb-script-import.ts`); a failed
 * import never holds the Orb back.
 */
export const activateSourceWorkspace = async (
  bindings: Bindings,
  db: D1Database,
  threadId: string,
  sandbox: Parameters<typeof workspacePreparationFor>[0],
  runThreadHooks = true,
  options?: SourceWorkspaceRuntimeOptions,
  onPreparationPhase?: (
    phase: SourceWorkspacePreparationPhase,
  ) => Effect.Effect<void>,
  disk?: SourceWorkspaceDiskOptions,
  source?: ReturnType<typeof readSourceWorkspace>,
) => {
  // The source read tells whether the Project's repository files still
  // need importing, so an imported Project costs activation nothing more.
  // A read from before an import that saved scripts lacks them: read again.
  if (runThreadHooks) {
    const read = source ?? readSourceWorkspace(db, threadId);
    const exit = await read;
    source =
      Exit.isSuccess(exit) &&
      exit.value.orbImportPending === true &&
      (await ensureThreadProjectOrbFilesImported({ db, bindings, threadId }))
        ? undefined
        : read;
  }
  const preparation = workspacePreparationFor(sandbox);
  return prepareWithDiskRecovery(threadId, preparation, disk, (attemptDisk) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* SourceWorkspaceService;
        return yield* runThreadHooks
          ? service.activate(threadId, preparation, onPreparationPhase, {
              ...(attemptDisk === undefined ? {} : { disk: attemptDisk }),
              ...(source === undefined ? {} : { source }),
            })
          : service.prepare(threadId, preparation, attemptDisk);
      }).pipe(
        Effect.provide(sourceWorkspaceLayer(bindings, db, options).activation),
      ),
    ),
  );
};

/**
 * The providers whose command-line tool dx installs for this Thread: those
 * the Thread owner has connected and whose adapter brings one.
 */
export const connectedProviderClis = async (
  db: D1Database,
  threadId: string,
) => {
  const withCli = sourceControlProviders().flatMap((adapter) =>
    adapter.cli === undefined ? [] : [{ adapter, cli: adapter.cli }],
  );
  if (withCli.length === 0) return [];
  const row = await db
    .prepare(
      `SELECT ${withCli
        .map(
          ({ cli }, index) =>
            `${cli.connectedSql("t.owner_user_id")} AS cli_${index}`,
        )
        .join(", ")}
         FROM threads t
        WHERE t.id = ?`,
    )
    .bind(threadId)
    .first<Record<string, number>>();
  return withCli.flatMap(({ adapter }, index) =>
    row?.[`cli_${index}`] === 1 ? [adapter.descriptor.provider] : [],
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
      ) => Promise<{ readonly exitCode?: number; readonly stderr?: string }>;
    };
  },
  // Activation reads it beside the workspace open.
  connected: Promise<ReadonlyArray<string>> = connectedProviderClis(
    db,
    threadId,
  ),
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
    const adapter = sourceControlProvider(provider);
    const cli = adapter?.cli;
    if (adapter === undefined || cli === undefined) continue;
    const message = `${adapter.descriptor.displayName} CLI wrapper installation failed.`;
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
  bindings: Bindings,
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
    const adapter = sourceControlProvider(provider);
    return adapter === undefined
      ? Promise.reject(new Error("Provider is not connected."))
      : adapter.ownerClone.token({ db, bindings, userId });
  },
  // Activation reads them beside the workspace open.
  repositories: Promise<
    ReadonlyArray<AdditionalRepositoryRow> | undefined
  > = readAdditionalRepositories(db, threadId),
) => {
  const rows = await repositories;
  if (rows === undefined || rows.length === 0) return;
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
        sourceControlProvider(provider)?.ownerClone.unavailable(cause) === true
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
      const adapter = sourceControlProvider(row.provider);
      const owned =
        adapter === undefined
          ? "absent"
          : await ownerToken(row.provider, row.owner_user_id);
      if (owned === "unavailable")
        throw new AdditionalCloneFailed("credentials-unavailable", "");
      token = owned === "absent" ? undefined : owned;
      const result = await sandbox.commands.run(ADDITIONAL_CLONE_COMMAND, {
        envs:
          token === undefined || adapter === undefined
            ? base
            : {
                ...base,
                ...adapter.ownerClone.environment(token, {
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
  bindings: Bindings,
  db: D1Database,
  options?: SourceWorkspaceRuntimeOptions,
): SandboxFactory => {
  const runtimeLayer = sourceWorkspaceLayer(bindings, db, options).runtime;
  return withSourceCommandAdmission(
    factory,
    (threadId) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const decoded = yield* Schema.decodeUnknownEffect(ThreadId)(threadId);
          return yield* (yield* SourceWorkspaceRepository).findByThreadId(
            decoded,
          );
        }).pipe(Effect.provide(runtimeLayer)),
      ),
    (threadId, source, request, callback) =>
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* (yield* SourceRuntimeBroker).withCommandEnvironment(
            threadId,
            source.actorUserId,
            request,
            (environment) => Effect.promise(() => callback(environment)),
          );
        }).pipe(Effect.provide(runtimeLayer)),
      ),
  );
};
