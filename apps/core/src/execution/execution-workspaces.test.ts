import { ThreadId } from "@dx/domain";
import { FlueError, type Sandbox, type SandboxFactory } from "@flue/runtime";
import { Effect, Redacted, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executionWorkspaceLogger } from "../logging.js";
import { takeWorkspaceRecovery } from "../orb-disk/read-only.js";
import type {
  ExecutionContext,
  ExecutionWorkspaceHandle,
  ExecutionWorkspaceProvider,
} from "../plugins/execution/provider.js";
import {
  GITHUB_CLI_WRAPPER_INSTALL_COMMAND,
  githubCliWrapper,
} from "../source-control/github/cli-wrapper.js";
import type { WorkspaceActivity } from "./activity.js";
import { noOrbBilling } from "./orb-billing.js";

class TestWorkspaceError extends Schema.TaggedError<TestWorkspaceError>()(
  "TestWorkspaceError",
  { message: Schema.String },
) {}

const mocks = vi.hoisted(() => {
  const firstThreadLifecycle = vi.fn(async () => ({
    lifecycle_state: "active",
  }));
  const firstWorkspaceReadiness = vi.fn(
    async (): Promise<{
      ready_at: string | null;
      preparation_status: string | null;
    }> => ({
      ready_at: "2026-09-15T12:00:00.000Z",
      preparation_status: null,
    }),
  );
  const runThreadLifecycle = vi.fn(async () => ({ meta: { changes: 1 } }));
  const bindThreadLifecycle = vi.fn(() => ({
    first: firstThreadLifecycle,
    run: runThreadLifecycle,
  }));
  const firstSourceWorkspace = vi.fn(async () => ({
    owner_user_id: "user-test",
    snapshot_thread_id: null,
    snapshot_project_id: null,
    snapshot_binding_revision: null,
    snapshot_provider: null,
    snapshot_repository_full_name: null,
    snapshot_clone_url: null,
    snapshot_default_branch: null,
    snapshot_initial_ref: null,
    snapshot_initial_commit_sha: null,
    snapshot_created_at: null,
    intent_thread_id: null,
    intent_project_id: null,
    intent_binding_revision: null,
    intent_provider: null,
    intent_repository_full_name: null,
    intent_clone_url: null,
    intent_created_at: null,
    owner_grant_id: null,
    installation_id: null,
    provider_workspace_id: null,
    provider_repository_id: null,
    authorization_epoch: null,
    installation_epoch: null,
    policy_revision: null,
    private_submodule_repository_ids_json: null,
  }));
  const firstGithubConnection = vi.fn(
    async (): Promise<{ connected: number } | null> => null,
  );
  const prepareThreadLifecycle = vi.fn((sql: string) =>
    sql.includes("SELECT ready_at, preparation_status")
      ? {
          bind: vi.fn(() => ({ first: firstWorkspaceReadiness })),
        }
      : sql.includes("FROM github_user_authorization")
        ? {
            // GitHub's `connected` answer for the owner.
            bind: vi.fn(() => ({ first: firstGithubConnection })),
          }
        : sql.includes("personal_experimental_feature_preferences") ||
            sql === "SELECT owner_user_id FROM threads WHERE id = ?"
          ? {
              // Activation's and the bootstrap's read of the owner, the
              // first with their experimental features.
              bind: vi.fn(() => ({
                first: async () => ({
                  owner_user_id: "user-test",
                  preferences: null,
                }),
              })),
            }
          : sql.includes("thread_source_snapshot") &&
              !sql.includes("project_binding_revision")
            ? {
                bind: vi.fn(() => ({ first: firstSourceWorkspace })),
              }
            : { bind: bindThreadLifecycle },
  );
  const db = {
    prepare: prepareThreadLifecycle,
    // Authorization reads the lifecycle first in a batch (#1493).
    batch: vi.fn(async (statements: ReadonlyArray<unknown>) =>
      Promise.all(
        statements.map(async (_, index) => ({
          results: index === 0 ? [await firstThreadLifecycle()] : [],
        })),
      ),
    ),
  } as unknown as D1Database;
  const profile = {
    id: "e2b-test",
    label: "Test workspace",
    adapter: "e2b" as const,
    template: "test-template",
    resources: { cpuCores: 2, memoryMb: 4096, diskGb: 20 },
    isolation: "sandbox" as const,
    availability: "available" as const,
    capabilities: [
      "git",
      "environment-variables",
      "internet-access",
      "persistent-workspace",
      "pause-resume",
    ] as const,
  };
  const workerEnv = {
    DB: db,
    DX_RUNTIME_MODE: "deployed",
    E2B_API_KEY: "test-e2b-key",
    // The deployment built its E2B size; a key alone offers no E2B (#1936).
    DX_RUNNER_PROFILE_CATALOG: JSON.stringify({
      version: 1,
      defaultProfileId: profile.id,
      profiles: [profile],
    }),
  };
  return {
    db,
    firstThreadLifecycle,
    firstWorkspaceReadiness,
    firstSourceWorkspace,
    firstGithubConnection,
    bindThreadLifecycle,
    runThreadLifecycle,
    prepareThreadLifecycle,
    workerEnv,
    profile,
    resolveProfile: vi.fn(() => Effect.succeed(profile)),
    loadRequirements: vi.fn((_bindings: unknown, templateOverride?: string) =>
      Effect.succeed({
        apiKey: Redacted.make("test-api-key"),
        dxEnv: "test",
        template: templateOverride ?? profile.template,
        timeoutMs: 60_000,
        inactivityMs: 75_000,
      }),
    ),
    decodeDb: vi.fn(() => Effect.succeed(db)),
    recordRunnerUsage: vi.fn(async () => undefined),
    publishRealtimeInvalidation: vi.fn(async () => undefined),
    publishRealtimeWorkspaceStatus: vi.fn(async () => undefined),
    runnerResourceAttribution: vi.fn(() => ({
      profileId: "e2b-test",
      profileVersion: 1,
      cpuCores: 2,
      memoryMb: 4096,
      diskGb: 20,
    })),
    executeSourcePush: vi.fn(async () => ({ status: "pushed" as const })),
    resolveWorkspace: vi.fn(
      (_options: {
        readonly observeResolution?: (observation: unknown) => void;
        readonly observeResidency?: (
          residency: "running" | "paused" | "unknown",
        ) => void;
      }) =>
        Effect.fail(
          new TestWorkspaceError({
            message: "workspace resolver should not run",
          }),
        ),
    ),
    connectWorkspace: vi.fn(
      (_options: {
        readonly observeResolution?: (observation: unknown) => void;
      }) =>
        Effect.fail(
          new TestWorkspaceError({
            message: "existing workspace resolver should not run",
          }),
        ),
    ),
    makeChangesCoordinator: vi.fn(),
    loadDaemonRelease: vi.fn(async () => ({
      binary: new Uint8Array([1]),
      sha256: "a".repeat(64),
    })),
    loadDaemonReleaseMetadata: vi.fn(async () => ({
      url: "https://release.test/dxd",
      sha256: "a".repeat(64),
    })),
    ensureDaemonInGuest: vi.fn(async () => undefined),
  };
});

vi.mock("cloudflare:workers", () => ({
  env: mocks.workerEnv,
  waitUntil: (settlement: Promise<unknown>) => void settlement,
}));
vi.mock("./runner-profiles/execution.js", () => ({
  resolveExecutionRunnerProfile: mocks.resolveProfile,
  // Every Thread here runs on the deployment's key.
  resolveExecutionTarget: (...args: Parameters<typeof mocks.resolveProfile>) =>
    mocks.resolveProfile(...args).pipe(
      Effect.map((profile) => ({
        profile,
        credential: { scope: "deployment" },
      })),
    ),
}));
vi.mock("./e2b/requirements.js", () => ({
  loadE2BRequirements: mocks.loadRequirements,
  loadE2BWorkspaceSettings: mocks.loadRequirements,
}));
vi.mock("../persistence/d1-binding.js", () => ({
  decodeD1Binding: mocks.decodeDb,
}));
vi.mock("../settings/usage/recorder.js", () => ({
  recordRunnerUsage: mocks.recordRunnerUsage,
  runnerResourceAttribution: mocks.runnerResourceAttribution,
}));
vi.mock("../realtime/publication.js", () => ({
  publishRealtimeInvalidation: mocks.publishRealtimeInvalidation,
  publishRealtimeWorkspaceStatus: mocks.publishRealtimeWorkspaceStatus,
}));
vi.mock("./e2b/resolver.js", () => ({
  makeD1ExecutionWorkspaceCoordinator: vi.fn(() => ({
    acquire: vi.fn(async () => ({ release: vi.fn(async () => undefined) })),
  })),
  makeD1ExecutionWorkspaceStateStore: vi.fn(() => ({})),
  connectExistingExecutionWorkspace: mocks.connectWorkspace,
  resolveExecutionWorkspace: mocks.resolveWorkspace,
}));
vi.mock("../thread-changes/coordinator.js", () => ({
  makeThreadChangesCoordinator: mocks.makeChangesCoordinator,
}));
vi.mock("./guest/daemon-release.js", () => ({
  loadDaemonRelease: mocks.loadDaemonRelease,
  loadDaemonReleaseMetadata: mocks.loadDaemonReleaseMetadata,
}));
vi.mock("./guest/daemon-installer.js", () => ({
  ensureDaemonInGuest: mocks.ensureDaemonInGuest,
}));
vi.mock("../source-control/tools.js", () => ({
  executeSourcePush: mocks.executeSourcePush,
}));

import { env } from "cloudflare:workers";
import type { Bindings } from "../http/types.js";
import { composeExecutionWorkspaces } from "../plugins/execution/provider.js";
import { FIRST_PARTY_PLUGINS } from "../plugins/registry.js";
import { waitUntil } from "../runtime/wait-until.js";
import {
  SourceControl,
  sourceControlOf,
} from "../source-control/source-control.js";
import {
  makeExecutionActivation,
  withCommandActivity,
  withThreadChanges,
} from "./activation.js";
import {
  ExecutionWorkspaces as ExecutionWorkspacesService,
  executionProvidersFor,
  executionWorkspacesOf,
} from "./execution-workspaces.js";

/** What activation is handed: the mocked Worker env and its source control. */
const testDeployment = {
  bindings: mocks.workerEnv as unknown as Bindings,
  waitUntil,
  sourceControl: () =>
    sourceControlOf(
      SourceControl.fromEnv(mocks.workerEnv as unknown as Bindings),
    ),
};

// The service as the Worker builds it where it starts, from its env.
const ExecutionWorkspaces = executionWorkspacesOf(
  ExecutionWorkspacesService.fromEnv(env as Bindings, { waitUntil }),
);

const thread = (value: string) => Schema.decodeUnknownSync(ThreadId)(value);

beforeEach(() => {
  mocks.firstThreadLifecycle.mockClear();
  mocks.firstWorkspaceReadiness.mockClear();
  mocks.firstSourceWorkspace.mockClear();
  mocks.bindThreadLifecycle.mockClear();
  mocks.runThreadLifecycle.mockClear();
  mocks.prepareThreadLifecycle.mockClear();
  mocks.resolveProfile.mockClear();
  mocks.loadRequirements.mockClear();
  mocks.decodeDb.mockClear();
  mocks.recordRunnerUsage.mockClear();
  mocks.publishRealtimeInvalidation.mockClear();
  mocks.publishRealtimeWorkspaceStatus.mockClear();
  mocks.runnerResourceAttribution.mockClear();
  mocks.executeSourcePush.mockClear();
  mocks.resolveWorkspace.mockClear();
  mocks.connectWorkspace.mockClear();
  mocks.makeChangesCoordinator.mockReset();
  mocks.loadDaemonRelease.mockClear();
  mocks.loadDaemonReleaseMetadata.mockClear();
  mocks.ensureDaemonInGuest.mockClear();
});

it("implements exactly the resident daemon each registered Execution provider claims", () => {
  const execution = FIRST_PARTY_PLUGINS.find(({ id }) => id === "execution");
  for (const [providerId, implementation] of Object.entries(
    executionProvidersFor(mocks.workerEnv, { waitUntil }),
  ))
    expect(
      execution?.providers
        .find(({ id }) => id === providerId)
        ?.capabilities.includes("execution.resident-daemon"),
    ).toBe(implementation.residentDaemon !== undefined);
  // Deployed runtime with an E2B key resolves E2B and every capability.
  expect(ExecutionWorkspaces.providers[0]?.providerId).toBe("e2b");
  expect(ExecutionWorkspaces.providers[0]?.capabilities).toContain(
    "execution.pause-resume",
  );
});

it("forwards the workspace tool inventory through deployed workspace factories", () => {
  const sandbox = {} as Sandbox;
  const options = { subagents: {} };
  expect(
    ExecutionWorkspaces.sandboxFactory
      .tools?.(sandbox, options)
      .map(({ name }) => name),
  ).toEqual([
    "shell_command",
    "shell_command_status",
    "shell_command_kill",
    "create_file",
    "edit_file",
  ]);
  expect(
    ExecutionWorkspaces.existingSandboxFactory
      .tools?.(sandbox, options)
      .map(({ name }) => name),
  ).toEqual([
    "shell_command",
    "shell_command_status",
    "shell_command_kill",
    "create_file",
    "edit_file",
  ]);
});

const mintCredential = async () => ({
  id: "key_minted",
  key: Redacted.make("dxd_minted-key-value"),
});

describe("Thread Changes sandbox activation", () => {
  const request = {
    id: thread("thr_00000000-0000-4000-8000-000000000104"),
  };
  const sandbox = {
    cwd: "/home/user/workspace/repo",
    exec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
    writeFile: vi.fn(async () => undefined),
    mkdir: vi.fn(async () => undefined),
    rm: vi.fn(async () => undefined),
  } as unknown as Sandbox;
  const factory = {
    createSandbox: vi.fn(async () => sandbox),
  } satisfies SandboxFactory;

  beforeEach(() => {
    factory.createSandbox.mockClear();
    vi.mocked(sandbox.exec).mockClear();
    vi.mocked(sandbox.writeFile).mockClear();
    vi.mocked(sandbox.mkdir).mockClear();
    vi.mocked(sandbox.rm).mockClear();
  });

  it("exposes the sandbox while fencing its first mutation behind initial sync", async () => {
    let settleCapture: (() => void) | undefined;
    const onInitialSyncSettled = vi.fn();
    const sync = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settleCapture = resolve;
        }),
    );
    const runMutation = vi.fn(
      <A>(
        operation: () => Promise<A>,
        _options?: { readonly detectUnchanged?: boolean },
      ) => operation(),
    );
    mocks.makeChangesCoordinator.mockReturnValueOnce({
      sync,
      flush: vi.fn(),
      runMutation,
      terminalObserver: vi.fn(),
    });

    let exposed = false;
    const creating = withThreadChanges(factory, {
      db: mocks.db,
      bucket: {} as R2Bucket,
      threadId: request.id,
      onInitialSyncSettled,
    }).createSandbox(request);

    await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
    const wrapped = await creating.then((value) => {
      exposed = true;
      return value;
    });
    expect(exposed).toBe(true);
    expect(onInitialSyncSettled).not.toHaveBeenCalled();

    const firstMutation = wrapped.writeFile("notes.txt", "notes");
    await Promise.resolve();
    expect(runMutation).not.toHaveBeenCalled();
    expect(sandbox.writeFile).not.toHaveBeenCalled();

    settleCapture?.();
    await firstMutation;

    expect(onInitialSyncSettled).toHaveBeenCalledOnce();
    await wrapped.exec("git status");
    await wrapped.mkdir("output", { recursive: true });
    await wrapped.rm("output", { recursive: true });
    // Directories alone never show in Changes, so mkdir takes no lease.
    expect(runMutation).toHaveBeenCalledTimes(3);
    expect(runMutation.mock.calls.map((call) => call[1])).toEqual([
      undefined,
      { detectUnchanged: true },
      undefined,
    ]);
    expect(sandbox.exec).toHaveBeenCalledWith("git status", undefined);
    expect(sandbox.writeFile).toHaveBeenCalledWith("notes.txt", "notes");
    expect(sandbox.mkdir).toHaveBeenCalledWith("output", { recursive: true });
    expect(sandbox.rm).toHaveBeenCalledWith("output", { recursive: true });
  });

  it("does not block availability on a failed sync and retries next activation", async () => {
    let rejectCapture: ((cause: Error) => void) | undefined;
    const firstSync = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCapture = reject;
        }),
    );
    const secondSync = vi.fn(async () => undefined);
    const onInitialSyncSettled = vi.fn();
    const runMutation = vi.fn(<A>(operation: () => Promise<A>) => operation());
    const coordinator = (sync: typeof firstSync | typeof secondSync) => ({
      sync,
      flush: vi.fn(),
      runMutation,
      terminalObserver: vi.fn(),
    });
    mocks.makeChangesCoordinator
      .mockReturnValueOnce(coordinator(firstSync))
      .mockReturnValueOnce(coordinator(secondSync));
    const changesFactory = withThreadChanges(factory, {
      db: mocks.db,
      bucket: {} as R2Bucket,
      threadId: request.id,
      onInitialSyncSettled,
    });

    const wrapped = await changesFactory.createSandbox(request);
    expect(wrapped).toBeDefined();
    expect(onInitialSyncSettled).not.toHaveBeenCalled();

    const mutation = wrapped.rm("after-failure");
    await Promise.resolve();
    expect(runMutation).not.toHaveBeenCalled();
    rejectCapture?.(new Error("R2 unavailable"));
    await expect(mutation).resolves.toBeUndefined();
    expect(runMutation).toHaveBeenCalledOnce();
    expect(onInitialSyncSettled).not.toHaveBeenCalled();

    await expect(changesFactory.createSandbox(request)).resolves.toBeDefined();
    await vi.waitFor(() => expect(onInitialSyncSettled).toHaveBeenCalledOnce());

    expect(firstSync).toHaveBeenCalledOnce();
    expect(secondSync).toHaveBeenCalledOnce();
  });
});

describe("sandbox command lifecycle admission", () => {
  it("rejects every sandbox mutation when the Thread becomes archived", async () => {
    const request = {
      id: thread("thr_00000000-0000-4000-8000-000000000105"),
    };
    const sandbox = {
      cwd: "/home/user/workspace/repo",
      exec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
      writeFile: vi.fn(async () => undefined),
      mkdir: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    } as unknown as Sandbox;
    const factory = {
      createSandbox: vi.fn(async () => sandbox),
    } satisfies SandboxFactory;
    const runCommand = vi.fn(
      async <A>(_timeoutMs: number, execute: () => Promise<A>) => execute(),
    );
    const authorizeCommand = vi.fn(async () => {
      throw new Error("Thread is not active.");
    });
    const wrapped = await withCommandActivity(
      factory,
      () => ({ runCommand }) as unknown as WorkspaceActivity,
      60_000,
      authorizeCommand,
    ).createSandbox(request);

    await expect(wrapped.exec("git status")).rejects.toThrow(
      "Thread is not active.",
    );
    await expect(wrapped.writeFile("notes.txt", "notes")).rejects.toThrow(
      "Thread is not active.",
    );
    await expect(wrapped.mkdir("output", { recursive: true })).rejects.toThrow(
      "Thread is not active.",
    );
    await expect(wrapped.rm("output", { recursive: true })).rejects.toThrow(
      "Thread is not active.",
    );

    expect(authorizeCommand).toHaveBeenCalledTimes(4);
    expect(runCommand).not.toHaveBeenCalled();
    expect(sandbox.exec).not.toHaveBeenCalled();
    expect(sandbox.writeFile).not.toHaveBeenCalled();
    expect(sandbox.mkdir).not.toHaveBeenCalled();
    expect(sandbox.rm).not.toHaveBeenCalled();
  });
});

describe("read-only Orb recovery", () => {
  const context: ExecutionContext = {
    account: { scope: "deployment" },
    credentials: undefined,
    profile: mocks.profile as unknown as ExecutionContext["profile"],
  };
  // The guard and `git init` of a scratch activation; a broken Orb's write
  // fails as thr_cf588b7a's did.
  // `rescue` answers dx's copy of the unsaved work: an archive of "hello",
  // 2 changed paths and 1 unpushed commit, which a read-only disk still
  // lets it read; without it every command fails as a write would.
  const READ_ONLY = {
    stdout: "",
    stderr:
      "mkdir: cannot create directory '/home/user/workspace/repo': Read-only file system",
    exitCode: 1,
  };
  const guest = (readOnly: boolean, rescue = false, failure = READ_ONLY) => ({
    commands: {
      run: vi.fn(async (command: string) => {
        if (rescue && command.includes("/dev/shm/dx-rescue.XXXXXX"))
          return {
            stdout: "archive /dev/shm/dx-rescue.Ab12Cd 5 2 1 1 1 5\n",
            stderr: "",
            exitCode: 0,
          };
        if (rescue && command.startsWith("dd if="))
          return { stdout: "aGVsbG8=", stderr: "", exitCode: 0 };
        if (rescue && command.startsWith("rm -rf"))
          return { stdout: "", stderr: "", exitCode: 0 };
        return readOnly ? failure : { stdout: "", stderr: "", exitCode: 0 };
      }),
    },
    files: { write: vi.fn(async () => undefined) },
  });
  const handle = (
    readOnly: boolean,
    rescue = false,
    failure = READ_ONLY,
  ): ExecutionWorkspaceHandle & { guest: ReturnType<typeof guest> } => ({
    guest: guest(readOnly, rescue, failure),
    sandbox: async (cwd) =>
      ({
        cwd,
        exec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
      }) as unknown as Sandbox,
    setIdleDeadline: async () => undefined,
    commandTimeoutMs: 60_000,
  });
  const provider = (
    handles: ReadonlyArray<ExecutionWorkspaceHandle>,
    recover?: ExecutionWorkspaceProvider["recover"],
  ) => {
    const queue = [...handles];
    const create = vi.fn(async () => {
      const next = queue.shift();
      if (next === undefined) throw new Error("no handle left");
      return next;
    });
    return {
      create,
      workspace: {
        create,
        connect: create,
        release: async () => undefined,
        ...(recover === undefined ? {} : { recover }),
      },
    };
  };

  it("restarts an Orb whose disk turned read-only and runs the turn on the restarted Orb", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000001313");
    const recover = vi.fn(async () => ({ files: "kept" as const }));
    const fake = provider([handle(true), handle(false)], recover);

    await expect(
      makeExecutionActivation(
        { orbBilling: noOrbBilling },
        testDeployment,
      )({ workspace: fake.workspace }).activate(context, { id: threadId }),
    ).resolves.toBeDefined();

    expect(recover).toHaveBeenCalledOnce();
    // Nothing could be copied out, so the provider may not drop any files.
    expect(recover).toHaveBeenCalledWith(
      context,
      { threadId },
      { discardUnsaved: false },
    );
    expect(fake.create).toHaveBeenCalledTimes(2);
    // The turn this activation starts tells the agent what happened.
    expect(takeWorkspaceRecovery(threadId)).toEqual({ files: "kept" });
    expect(takeWorkspaceRecovery(threadId)).toBeUndefined();
  });

  // #1843: thr_242ddea4's Orb returned I/O errors on writes, and every turn
  // failed at dispatch with a raw `mkdir … Input/output error`.
  it("restarts an Orb whose disk fails writes with I/O errors (#1843)", async () => {
    const cases = [
      {
        id: "thr_00000000-0000-4000-8000-000000001843",
        // A command that fails writing.
        failure: {
          stdout: "",
          stderr:
            "mkdir: cannot create directory '/home/user/workspace/repo/.git': Input/output error",
          exitCode: 1,
        },
      },
      {
        id: "thr_00000000-0000-4000-8000-000000001844",
        // Reads still work, so the command succeeds; only the disk guard's
        // write check in dx's state directory finds the failing disk.
        failure: {
          stdout: "",
          stderr:
            "dx-disk-write mkdir: cannot create directory '/home/user/.local/state/dx-write-check.4242': Input/output error\n",
          exitCode: 0,
        },
      },
    ];
    for (const { id, failure } of cases) {
      const threadId = thread(id);
      const recover = vi.fn(async () => ({ files: "kept" as const }));
      const fake = provider(
        [handle(true, false, failure), handle(false)],
        recover,
      );

      await expect(
        makeExecutionActivation(
          { orbBilling: noOrbBilling },
          testDeployment,
        )({ workspace: fake.workspace }).activate(context, { id: threadId }),
      ).resolves.toBeDefined();

      expect(recover).toHaveBeenCalledOnce();
      expect(fake.create).toHaveBeenCalledTimes(2);
      expect(takeWorkspaceRecovery(threadId)).toEqual({ files: "kept" });
    }
  });

  it("copies the unsaved work out before a restart that drops the Orb's files, and puts it in the new Orb", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000001317");
    const recover = vi.fn(async () => ({ files: "lost" as const }));
    const restarted = handle(false);
    const fake = provider([handle(true, true), restarted], recover);

    await expect(
      makeExecutionActivation(
        { orbBilling: noOrbBilling },
        testDeployment,
      )({ workspace: fake.workspace }).activate(context, { id: threadId }),
    ).resolves.toBeDefined();

    expect(recover).toHaveBeenCalledWith(
      context,
      { threadId },
      { discardUnsaved: true },
    );
    const [path, content] = restarted.guest.files.write.mock
      .calls[0] as unknown as [string, ArrayBuffer];
    expect(path).toMatch(
      /^\/home\/user\/dx-recovered\/dx-recovered-.+\.tar\.gz$/,
    );
    expect(new TextDecoder().decode(content)).toBe("hello");
    expect(takeWorkspaceRecovery(threadId)).toMatchObject({
      files: "lost",
      restored: { orbPath: path, changes: 2, commits: 1 },
    });
  });

  it("does not restart an Orb whose files can't be saved when its unsaved work can't be copied", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000001318");
    const recover = vi.fn(async () => ({ files: "unsaved" as const }));
    const fake = provider([handle(true)], recover);

    const cause = await makeExecutionActivation(
      { orbBilling: noOrbBilling },
      testDeployment,
    )({ workspace: fake.workspace })
      .activate(context, { id: threadId })
      .catch((error: unknown) => error);

    expect(recover).toHaveBeenCalledWith(
      context,
      { threadId },
      { discardUnsaved: false },
    );
    expect(fake.create).toHaveBeenCalledOnce();
    expect(cause).toMatchObject({
      type: "workspace_read_only",
      details: expect.stringMatching(
        /^dx didn't restart the Orb: .*a restart would lose that work\./,
      ),
    });
  });

  it("settles as workspace_read_only, saying dx restarted the Orb, when its disk stays read-only", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000001314");
    const recover = vi.fn(async () => ({
      files: "earlier" as const,
      savedAt: Date.parse("2026-10-30T16:40:00.000Z"),
    }));
    const fake = provider([handle(true), handle(true)], recover);

    const cause = await makeExecutionActivation(
      { orbBilling: noOrbBilling },
      testDeployment,
    )({ workspace: fake.workspace })
      .activate(context, { id: threadId })
      .catch((error: unknown) => error);

    expect(recover).toHaveBeenCalledOnce();
    expect(cause).toBeInstanceOf(FlueError);
    expect(cause).toMatchObject({
      type: "workspace_read_only",
      message: "The Orb's disk is failing: writes fail.",
      details: expect.stringMatching(
        /^dx restarted the Orb from its last save .*, but its disk still fails writes\./,
      ),
      meta: { code: "WORKSPACE_READ_ONLY" },
    });
  });

  it("says why, without a restart, when the Orb's provider cannot restart it or the restart fails", async () => {
    const unsupported = provider([handle(true)]);
    const first = await makeExecutionActivation(
      { orbBilling: noOrbBilling },
      testDeployment,
    )({
      workspace: unsupported.workspace,
    })
      .activate(context, {
        id: thread("thr_00000000-0000-4000-8000-000000001315"),
      })
      .catch((error: unknown) => error);
    expect(first).toMatchObject({
      type: "workspace_read_only",
      details: expect.stringMatching(/can't restart this Orb/),
    });

    const failing = provider([handle(true)], async () => {
      throw new Error("container object reset");
    });
    const second = await makeExecutionActivation(
      { orbBilling: noOrbBilling },
      testDeployment,
    )({
      workspace: failing.workspace,
    })
      .activate(context, {
        id: thread("thr_00000000-0000-4000-8000-000000001316"),
      })
      .catch((error: unknown) => error);
    expect(second).toMatchObject({
      type: "workspace_read_only",
      details: expect.stringMatching(/^dx tried to restart the Orb/),
    });
  });
});

describe("unresponsive Orb recovery (#1584)", () => {
  const context: ExecutionContext = {
    account: { scope: "deployment" },
    credentials: undefined,
    profile: mocks.profile as unknown as ExecutionContext["profile"],
  };
  // thr_6352fb61: two full jest runs wedged the Orb. Its container still
  // reported running, but every guest command hung, so each new message's
  // activation waited in source preparation (566 s and more) and the Thread
  // stayed "working". `answersAfterMs` is how long each command takes; a
  // wedged Orb never answers.
  const handle = (
    answersAfterMs: number | "never" | "times-out",
  ): ExecutionWorkspaceHandle => ({
    guest: {
      commands: {
        run: () =>
          answersAfterMs === "never"
            ? new Promise<never>(() => undefined)
            : answersAfterMs === "times-out"
              ? // The guest's `timeout` fires, but the Orb never runs it.
                new Promise<never>((_resolve, reject) =>
                  setTimeout(
                    () =>
                      reject(new Error("Command timed out after 10000 ms.")),
                    10_000,
                  ),
                )
              : new Promise<{
                  stdout: string;
                  stderr: string;
                  exitCode: number;
                }>((resolve) =>
                  setTimeout(
                    () => resolve({ stdout: "", stderr: "", exitCode: 0 }),
                    answersAfterMs,
                  ),
                ),
      },
      files: { write: async () => undefined },
    },
    sandbox: async (cwd) =>
      ({
        cwd,
        exec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
      }) as unknown as Sandbox,
    setIdleDeadline: async () => undefined,
    commandTimeoutMs: 60_000,
  });
  const provider = (
    handles: ReadonlyArray<ExecutionWorkspaceHandle>,
    recover?: ExecutionWorkspaceProvider["recover"],
  ) => {
    const queue = [...handles];
    const create = vi.fn(async () => {
      const next = queue.shift();
      if (next === undefined) throw new Error("no handle left");
      return next;
    });
    return {
      create,
      workspace: {
        create,
        connect: create,
        release: async () => undefined,
        ...(recover === undefined ? {} : { recover }),
      },
    };
  };
  /** Runs one activation for up to `minutes` of fake time. */
  const activateWithin = async (
    fake: ReturnType<typeof provider>,
    threadId: ThreadId,
    minutes: number,
  ) => {
    let outcome:
      | { readonly settled: false }
      | {
          readonly settled: true;
          readonly value?: unknown;
          readonly error?: unknown;
        } = {
      settled: false,
    };
    void makeExecutionActivation(
      { orbBilling: noOrbBilling },
      testDeployment,
    )({ workspace: fake.workspace })
      .activate(context, { id: threadId })
      .then(
        (value) => {
          outcome = { settled: true, value };
        },
        (error: unknown) => {
          outcome = { settled: true, error };
        },
      );
    await vi.advanceTimersByTimeAsync(minutes * 60_000);
    return outcome;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("restarts an Orb that stopped answering, keeping its files, and runs the turn on the restarted Orb", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000001584");
    const recover = vi.fn(async () => ({ files: "kept" as const }));
    const fake = provider([handle("never"), handle(10)], recover);

    const outcome = await activateWithin(fake, threadId, 5);

    expect(outcome).toMatchObject({ settled: true, value: expect.anything() });
    // Never drops the Orb's files: without a save it would not restart.
    expect(recover).toHaveBeenCalledExactlyOnceWith(
      context,
      { threadId },
      { discardUnsaved: false },
    );
    expect(fake.create).toHaveBeenCalledTimes(2);
    expect(takeWorkspaceRecovery(threadId)).toMatchObject({ files: "kept" });
  });

  it("restarts a wedged Orb whose setup commands time out instead of hanging", async () => {
    // On staging (main), this Orb's setup commands timed out after 10 s, and
    // the message failed ten retries later, with the Orb still wedged.
    const threadId = thread("thr_00000000-0000-4000-8000-000000001589");
    const recover = vi.fn(async () => ({ files: "kept" as const }));
    const fake = provider([handle("times-out"), handle(10)], recover);

    const outcome = await activateWithin(fake, threadId, 5);

    expect(outcome).toMatchObject({ settled: true, value: expect.anything() });
    expect(recover).toHaveBeenCalledOnce();
    expect(takeWorkspaceRecovery(threadId)).toMatchObject({
      files: "kept",
      cause: "unresponsive",
    });
  });

  it("restarts a Thread's Orb at most once in ten minutes, so a broken Orb can't loop", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000001588");
    const recover = vi.fn(async () => ({ files: "kept" as const }));
    const fake = provider(
      [handle("never"), handle(10), handle("never")],
      recover,
    );

    expect(await activateWithin(fake, threadId, 5)).toMatchObject({
      settled: true,
      value: expect.anything(),
    });
    takeWorkspaceRecovery(threadId);
    const again = await activateWithin(fake, threadId, 5);

    expect(again).toMatchObject({
      settled: true,
      error: {
        type: "workspace_unresponsive",
        details: expect.stringMatching(
          /^dx already restarted it at .*archive the Thread and restore it\.$/,
        ),
      },
    });
    expect(recover).toHaveBeenCalledOnce();
  });

  it("leaves a slow Orb that still answers alone", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000001585");
    const recover = vi.fn(async () => ({ files: "kept" as const }));
    // Every command takes 40 s, as some did on thr_6352fb61 before it
    // wedged: a busy Orb, not a stopped one.
    const fake = provider([handle(40_000)], recover);

    const outcome = await activateWithin(fake, threadId, 20);

    expect(outcome).toMatchObject({ settled: true, value: expect.anything() });
    expect(recover).not.toHaveBeenCalled();
    expect(fake.create).toHaveBeenCalledOnce();
  });

  it("fails the run, saying why, when the Orb can't be restarted without losing files or at all", async () => {
    const unsaved = provider(
      [handle("never")],
      vi.fn(async () => ({ files: "unsaved" as const })),
    );
    const first = await activateWithin(
      unsaved,
      thread("thr_00000000-0000-4000-8000-000000001586"),
      5,
    );
    expect(first).toMatchObject({
      settled: true,
      error: {
        type: "workspace_unresponsive",
        details: expect.stringMatching(/couldn't save its files/),
      },
    });
    expect(unsaved.create).toHaveBeenCalledOnce();

    const unsupported = provider([handle("never")]);
    const second = await activateWithin(
      unsupported,
      thread("thr_00000000-0000-4000-8000-000000001587"),
      5,
    );
    expect(second).toMatchObject({
      settled: true,
      error: {
        type: "workspace_unresponsive",
        details: expect.stringMatching(/can't restart this Orb/),
      },
    });
  });
});

describe("execution workspace admission", () => {
  it("publishes wake status only around a confirmed paused workspace connection", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000000294");
    const providerSandbox = {
      commands: {
        run: vi.fn(async () => {
          expect(mocks.publishRealtimeWorkspaceStatus.mock.calls).toEqual([
            [mocks.workerEnv, threadId, "waking"],
          ]);
          return { stdout: "", stderr: "", exitCode: 0 };
        }),
      },
      files: { write: vi.fn(async () => undefined) },
      setTimeout: vi.fn(async () => undefined),
    };
    mocks.resolveWorkspace.mockImplementationOnce(
      (options) =>
        Effect.promise(async () => {
          await options.observeResidency?.("paused");
          return providerSandbox;
        }) as never,
    );

    await expect(
      ExecutionWorkspaces.sandboxFactory.createSandbox({ id: threadId }),
    ).resolves.toBeDefined();

    expect(mocks.publishRealtimeWorkspaceStatus.mock.calls).toEqual([
      [mocks.workerEnv, threadId, "waking"],
      [mocks.workerEnv, threadId, "ready"],
    ]);
  });

  it("does not wait for status publishes and keeps waking before ready", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000000290");
    const pending: Array<() => void> = [];
    mocks.publishRealtimeWorkspaceStatus.mockImplementation(
      () =>
        new Promise<undefined>((resolve) =>
          pending.push(() => resolve(undefined)),
        ),
    );
    mocks.resolveWorkspace.mockImplementationOnce(
      (options) =>
        Effect.promise(async () => {
          await options.observeResidency?.("paused");
          return {
            commands: {
              run: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
            },
            files: { write: vi.fn(async () => undefined) },
            setTimeout: vi.fn(async () => undefined),
          };
        }) as never,
    );

    const activation = ExecutionWorkspaces.sandboxFactory.createSandbox({
      id: threadId,
    });
    try {
      // Every publish hangs; activation must not wait for any of them.
      await expect(
        Promise.race([
          activation.then(() => "activated"),
          new Promise((resolve) => setTimeout(resolve, 1_000, "waiting")),
        ]),
      ).resolves.toBe("activated");
      expect(mocks.publishRealtimeWorkspaceStatus.mock.calls).toEqual([
        [mocks.workerEnv, threadId, "waking"],
      ]);
      pending.shift()?.();
      await vi.waitFor(() =>
        expect(mocks.publishRealtimeWorkspaceStatus.mock.calls).toEqual([
          [mocks.workerEnv, threadId, "waking"],
          [mocks.workerEnv, threadId, "ready"],
        ]),
      );
    } finally {
      mocks.publishRealtimeWorkspaceStatus.mockImplementation(
        async () => undefined,
      );
      for (const resolve of pending) resolve();
      await activation.catch(() => undefined);
    }
  });

  it("still publishes ready after waking when activation fails", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000000291");
    mocks.resolveWorkspace.mockImplementationOnce(
      (options) =>
        Effect.promise(async () => {
          await options.observeResidency?.("paused");
          return {
            commands: {
              run: vi.fn(async () => {
                throw new Error("guest unavailable");
              }),
            },
            files: { write: vi.fn(async () => undefined) },
            setTimeout: vi.fn(async () => undefined),
          };
        }) as never,
    );

    await expect(
      ExecutionWorkspaces.sandboxFactory.createSandbox({ id: threadId }),
    ).rejects.toBeDefined();
    await vi.waitFor(() =>
      expect(mocks.publishRealtimeWorkspaceStatus.mock.calls).toEqual([
        [mocks.workerEnv, threadId, "waking"],
        [mocks.workerEnv, threadId, "ready"],
      ]),
    );
  });

  it("does not skip first readiness for a confirmed running workspace", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000000293");
    const sourceRun = vi.fn(async () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
    }));
    const providerSandbox = {
      commands: { run: sourceRun },
      files: { write: vi.fn(async () => undefined) },
      setTimeout: vi.fn(async () => undefined),
    };
    mocks.firstWorkspaceReadiness.mockResolvedValueOnce({
      ready_at: null,
      preparation_status: "Preparing source…",
    });
    mocks.firstGithubConnection.mockResolvedValueOnce({ connected: 1 });
    mocks.resolveWorkspace.mockImplementationOnce((options) => {
      options.observeResidency?.("running");
      return Effect.succeed(providerSandbox) as never;
    });

    await expect(
      ExecutionWorkspaces.sandboxFactory.createSandbox({ id: threadId }),
    ).resolves.toBeDefined();

    expect(mocks.firstWorkspaceReadiness).toHaveBeenCalledOnce();
    expect(sourceRun).toHaveBeenCalledWith(
      // After the disk guard every activation runs first.
      expect.stringMatching(
        /^dx_disk_kib\(\)[\s\S]*\nmkdir -p -- \/home\/user\/workspace\/repo && git -C \/home\/user\/workspace\/repo init && git -C \/home\/user\/workspace\/repo hash-object -w -t tree --stdin <\/dev\/null$/,
      ),
      expect.objectContaining({ cwd: "/home/user" }),
    );
    // Warm (running) workspaces refresh the gh wrapper on every activation.
    expect(sourceRun).toHaveBeenCalledWith(GITHUB_CLI_WRAPPER_INSTALL_COMMAND, {
      envs: { DX_GH_WRAPPER: githubCliWrapper() },
      timeoutMs: 10_000,
    });
    expect(
      mocks.prepareThreadLifecycle.mock.calls.some(([sql]) =>
        (sql as string).includes("UPDATE execution_workspace"),
      ),
    ).toBe(true);
  });

  it("installs the daemon only through the direct existing-ID connector", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000000292");
    const sourceRun = vi.fn(async () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
    }));
    const providerSandbox = {
      commands: { run: sourceRun },
      files: { write: vi.fn(async () => undefined) },
    };
    mocks.connectWorkspace.mockReturnValueOnce(
      Effect.succeed(providerSandbox) as never,
    );
    mocks.firstGithubConnection.mockResolvedValueOnce({ connected: 1 });

    await ExecutionWorkspaces.ensureDaemon({
      threadId,
      endpoint: "https://daemon.test",
      credential: {
        id: "key_1",
        key: Redacted.make("dxd_test-api-key-value"),
      },
      mintCredential,
      awaitRegistration: async () => false,
    });

    // The workspace policy check runs beside the provider's own reads.
    expect(mocks.resolveProfile).toHaveBeenCalledWith(
      mocks.workerEnv,
      threadId,
      { admission: true, deferPolicy: true },
    );
    expect(mocks.connectWorkspace).toHaveBeenCalledOnce();
    expect(mocks.resolveWorkspace).not.toHaveBeenCalled();
    expect(mocks.loadDaemonReleaseMetadata).toHaveBeenCalledWith(
      mocks.workerEnv,
    );
    expect(mocks.loadDaemonRelease).not.toHaveBeenCalled();
    expect(sourceRun).toHaveBeenCalledWith(
      // After the disk guard every activation runs first.
      expect.stringMatching(
        /^dx_disk_kib\(\)[\s\S]*\nmkdir -p -- \/home\/user\/workspace\/repo && git -C \/home\/user\/workspace\/repo init && git -C \/home\/user\/workspace\/repo hash-object -w -t tree --stdin <\/dev\/null$/,
      ),
      expect.objectContaining({ cwd: "/home/user" }),
    );
    expect(mocks.ensureDaemonInGuest).toHaveBeenCalledWith(
      providerSandbox,
      expect.objectContaining({
        threadId,
        sha256: "a".repeat(64),
        releaseUrl: expect.any(String),
        loadBinary: expect.any(Function),
        mintCredential,
      }),
    );
    expect(sourceRun).toHaveBeenCalledWith(GITHUB_CLI_WRAPPER_INSTALL_COMMAND, {
      envs: { DX_GH_WRAPPER: githubCliWrapper() },
      timeoutMs: 10_000,
    });
    expect(sourceRun.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.ensureDaemonInGuest.mock.invocationCallOrder[0] as number,
    );
    expect(mocks.firstThreadLifecycle).toHaveBeenCalled();
  });

  it("never reaches the workspace to record activity that may not wake it", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000000296");
    // Nothing in this isolate tracks the Thread's deadline (a fresh
    // isolate), and the workspace may have paused since: a proxied
    // WebSocket message must not resume it to start tracking.
    await expect(
      ExecutionWorkspaces.recordResidentTerminalInput(threadId, {
        wake: false,
      }),
    ).resolves.toBeUndefined();
    expect(mocks.resolveProfile).not.toHaveBeenCalled();
    expect(mocks.connectWorkspace).not.toHaveBeenCalled();

    // Terminal input may wake: it connects to start tracking.
    mocks.connectWorkspace.mockReturnValueOnce(
      Effect.succeed({
        commands: { run: vi.fn() },
        files: { write: vi.fn() },
        setTimeout: vi.fn(async () => undefined),
      }) as never,
    );
    await ExecutionWorkspaces.recordResidentTerminalInput(threadId).catch(
      () => undefined,
    );
    expect(mocks.connectWorkspace).toHaveBeenCalledOnce();
  });

  it("wakes a self-registering daemon without any guest command", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000000295");
    const run = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
    const setTimeout = vi.fn(async (_durationMs: number) => undefined);
    mocks.connectWorkspace.mockReturnValueOnce(
      Effect.succeed({
        commands: { run },
        files: { write: vi.fn(async () => undefined) },
        setTimeout,
      }) as never,
    );
    const awaitRegistration = vi.fn(async () => true);

    await expect(
      ExecutionWorkspaces.ensureDaemon({
        threadId,
        endpoint: "https://daemon.test",
        mintCredential,
        awaitRegistration,
      }),
    ).resolves.toEqual({ bootstrapped: false });
    await expect(ExecutionWorkspaces.pinnedProvider(threadId)).resolves.toBe(
      "e2b",
    );

    expect(mocks.connectWorkspace).toHaveBeenCalledOnce();
    expect(awaitRegistration).toHaveBeenCalledWith(3_000);
    expect(run).not.toHaveBeenCalled();
    expect(mocks.ensureDaemonInGuest).not.toHaveBeenCalled();
    // The connect set the E2B timeout; the wake replaces it with the
    // inactivity deadline even though no Terminal is attached.
    expect(setTimeout.mock.calls).toEqual([[75_000]]);
  });

  it("does not wait for a registration a newly minted key cannot produce", async () => {
    const awaitRegistration = vi.fn(async () => true);
    mocks.connectWorkspace.mockReturnValueOnce(
      Effect.succeed({
        commands: { run: vi.fn(async () => ({ exitCode: 0 })) },
        files: { write: vi.fn(async () => undefined) },
      }) as never,
    );

    await ExecutionWorkspaces.ensureDaemon({
      threadId: thread("thr_00000000-0000-4000-8000-000000000296"),
      endpoint: "https://daemon.test",
      credential: {
        id: "key_1",
        key: Redacted.make("dxd_test-api-key-value"),
      },
      mintCredential,
      awaitRegistration,
    });

    expect(awaitRegistration).not.toHaveBeenCalled();
    expect(mocks.ensureDaemonInGuest).toHaveBeenCalledOnce();
  });

  it("reaches the Orb only once a key still in preparation settles", async () => {
    const connected = () =>
      mocks.connectWorkspace.mockReturnValueOnce(
        Effect.succeed({
          commands: { run: vi.fn(async () => ({ exitCode: 0 })) },
          files: { write: vi.fn(async () => undefined) },
        }) as never,
      );
    const key = { id: "key_2", key: Redacted.make("dxd_test-api-key-value") };

    // A key that resolves later: no Orb before it, then no registration
    // wait (dxd can't hold it yet), and the installer writes that key.
    connected();
    let resolveKey: (value: typeof key) => void = () => undefined;
    const minted = vi.fn(
      async () => await new Promise<typeof key>((r) => (resolveKey = r)),
    );
    const awaitRegistration = vi.fn(async () => true);
    const install = ExecutionWorkspaces.ensureDaemon({
      threadId: thread("thr_00000000-0000-4000-8000-000000000301"),
      endpoint: "https://daemon.test",
      credential: minted(),
      mintCredential,
      awaitRegistration,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.connectWorkspace).not.toHaveBeenCalled();
    resolveKey(key);
    await install;
    expect(awaitRegistration).not.toHaveBeenCalled();
    expect(mocks.ensureDaemonInGuest).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ credential: key }),
    );

    // A preparation that settles with no key: wait for dxd, then nudge
    // with no new config.
    connected();
    const waited = vi.fn(async () => false);
    await ExecutionWorkspaces.ensureDaemon({
      threadId: thread("thr_00000000-0000-4000-8000-000000000302"),
      endpoint: "https://daemon.test",
      credential: Promise.resolve(undefined) as unknown as Promise<typeof key>,
      mintCredential,
      awaitRegistration: waited,
    });
    expect(waited).toHaveBeenCalledWith(3_000);
    expect(mocks.ensureDaemonInGuest).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ credential: undefined }),
    );

    // A key that failed or was revoked: the Orb is never reached.
    mocks.connectWorkspace.mockClear();
    await expect(
      ExecutionWorkspaces.ensureDaemon({
        threadId: thread("thr_00000000-0000-4000-8000-000000000303"),
        endpoint: "https://daemon.test",
        credential: Promise.reject(new Error("activation deadline exceeded")),
        mintCredential,
        awaitRegistration: vi.fn(async () => true),
      }),
    ).rejects.toThrow("activation deadline exceeded");
    expect(mocks.connectWorkspace).not.toHaveBeenCalled();
  });

  it("renews the sandbox deadline while source preparation outlasts a poll", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const threadId = thread("thr_00000000-0000-4000-8000-000000000297");
      const setTimeout = vi.fn(async (_durationMs: number) => undefined);
      const deadlinesDuringPreparation: number[][] = [];
      const providerSandbox = {
        commands: {
          run: vi.fn(async () => {
            if (deadlinesDuringPreparation.length === 0) {
              deadlinesDuringPreparation.push(
                setTimeout.mock.calls.map(([durationMs]) => durationMs),
              );
              // The activity coordinator polls every 30 s while it renews.
              await vi.advanceTimersByTimeAsync(30_000);
              deadlinesDuringPreparation.push(
                setTimeout.mock.calls.map(([durationMs]) => durationMs),
              );
            }
            return { stdout: "", stderr: "", exitCode: 0 };
          }),
        },
        files: { write: vi.fn(async () => undefined) },
        setTimeout,
      };
      mocks.resolveWorkspace.mockImplementationOnce((options) => {
        options.observeResidency?.("paused");
        return Effect.succeed(providerSandbox) as never;
      });

      await expect(
        ExecutionWorkspaces.sandboxFactory.createSandbox({ id: threadId }),
      ).resolves.toBeDefined();

      // The test requirements' inactivity deadline is 75 s.
      expect(deadlinesDuringPreparation).toEqual([[75_000], [75_000, 75_000]]);
      // Releasing the preparation lease publishes the final deadline once,
      // and nothing renews it afterwards.
      expect(setTimeout.mock.calls).toEqual([[75_000], [75_000], [75_000]]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(setTimeout).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews the sandbox deadline while a daemon bootstrap runs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const setTimeout = vi.fn(async (_durationMs: number) => undefined);
      mocks.connectWorkspace.mockReturnValueOnce(
        Effect.succeed({
          commands: {
            run: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
          },
          files: { write: vi.fn(async () => undefined) },
          setTimeout,
        }) as never,
      );
      let deadlinesDuringInstall: number[] = [];
      mocks.ensureDaemonInGuest.mockImplementationOnce(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        deadlinesDuringInstall = setTimeout.mock.calls.map(
          ([durationMs]) => durationMs,
        );
      });

      await ExecutionWorkspaces.ensureDaemon({
        threadId: thread("thr_00000000-0000-4000-8000-000000000298"),
        endpoint: "https://daemon.test",
        mintCredential,
        awaitRegistration: async () => false,
      });

      // The connect's replacement, the lease, and one 30 s renewal.
      expect(deadlinesDuringInstall).toEqual([75_000, 75_000, 75_000]);
      expect(setTimeout).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(setTimeout).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a failed gh wrapper installation without failing activation", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000000294");
    const warn = vi
      .spyOn(executionWorkspaceLogger, "warn")
      .mockImplementation(() => {});
    // E2B rejects a nonzero exit with the command's stderr in the message.
    const exitError =
      "Command exited with code 1 and error:\nmkdir: cannot create directory '/home/user/.local/bin': Permission denied";
    const sourceRun = vi.fn(async (command: string) => {
      if (command === GITHUB_CLI_WRAPPER_INSTALL_COMMAND)
        throw new Error(exitError);
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    mocks.connectWorkspace.mockReturnValueOnce(
      Effect.succeed({
        commands: { run: sourceRun },
        files: { write: vi.fn(async () => undefined) },
      }) as never,
    );
    mocks.firstGithubConnection.mockResolvedValueOnce({ connected: 1 });

    await ExecutionWorkspaces.ensureDaemon({
      threadId,
      endpoint: "https://daemon.test",
      credential: {
        id: "key_1",
        key: Redacted.make("dxd_test-api-key-value"),
      },
      mintCredential,
      awaitRegistration: async () => false,
    });

    expect(warn).toHaveBeenCalledWith(
      "GitHub CLI wrapper installation failed.",
      { event: "github_cli_wrapper", threadId, error: exitError },
    );
    expect(mocks.ensureDaemonInGuest).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("runs the prepared hook between source preparation and first use", async () => {
    const threadId = thread("thr_00000000-0000-4000-8000-000000000299");
    const sourceRun = vi.fn(async () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
    }));
    mocks.firstWorkspaceReadiness.mockResolvedValueOnce({
      ready_at: null,
      preparation_status: null,
    });
    mocks.resolveWorkspace.mockReturnValueOnce(
      Effect.succeed({
        commands: { run: sourceRun },
        files: { write: vi.fn(async () => undefined) },
        setTimeout: vi.fn(async () => undefined),
      }) as never,
    );
    const prepared = vi.fn(async () => {
      // Source is prepared; the workspace is not ready or in use yet.
      expect(sourceRun).toHaveBeenCalled();
      expect(
        mocks.prepareThreadLifecycle.mock.calls.some(([sql]) =>
          (sql as string).includes("ready_at = "),
        ),
      ).toBe(false);
    });
    const workspaces = composeExecutionWorkspaces(
      mocks.workerEnv,
      executionProvidersFor(mocks.workerEnv, { waitUntil }),
      makeExecutionActivation(
        { orbBilling: noOrbBilling, prepared },
        testDeployment,
      ),
      noOrbBilling,
    );

    await expect(
      workspaces.sandboxFactory.createSandbox({ id: threadId }),
    ).resolves.toBeDefined();

    expect(prepared).toHaveBeenCalledOnce();
    expect(prepared).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId,
        firstPreparation: true,
        context: expect.objectContaining({ account: { scope: "deployment" } }),
      }),
    );
  });
});
