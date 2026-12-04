import {
  SourceWorkspaceRepository,
  ThreadSourceAuthority,
  ThreadSourceIntent,
  ThreadSourceSnapshot,
} from "@dx/domain";
import { Effect, Layer, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import {
  type WorkspacePreparation,
  workspacePreparationFor,
} from "../execution/workspace-preparation.js";
import { sourceControlLogger } from "../logging.js";
import { classifyRunFailure } from "../runtime/run-failure.js";
import { sourceThreadRead } from "../threads/threads.js";
import type { SourceThreadRead } from "./provider.js";
import { SourceRuntimeBroker } from "./runtime.js";
import {
  SCRATCH_WORKSPACE_CWD,
  SOURCE_WORKSPACE_CWD,
  type SourceWorkspaceActivationOptions,
  SourceWorkspaceConflict,
  SourceWorkspaceService,
  SourceWorkspaceServiceLive,
} from "./source-workspace.js";

const threadId = "thr_00000000-0000-4000-8000-000000000116" as const;
const token = "synthetic-token-116";
const snapshot = Schema.decodeUnknownSync(ThreadSourceSnapshot)({
  version: 2,
  threadId,
  projectId: "prj_00000000-0000-4000-8000-000000000116",
  bindingRevision: 1,
  provider: "github",
  repositoryName: "owner/repository",
  cloneUrl: "https://github.com/owner/repository.git",
  defaultBranch: "main",
  sourceRevision: "a".repeat(40),
  initialRef: "refs/heads/main",
  capturedAt: "2026-08-25T12:00:00.000Z",
});
const authority = Schema.decodeUnknownSync(ThreadSourceAuthority)({
  threadId,
  grantId: "grant-116",
  installationId: "9116",
  providerRepositoryId: "7116",
  authorizationEpoch: 1,
  installationEpoch: 1,
  policyRevision: 0,
  privateSubmoduleRepositoryIds: [],
});
const intent = Schema.decodeUnknownSync(ThreadSourceIntent)({
  version: 1,
  threadId,
  projectId: snapshot.projectId,
  bindingRevision: 1,
  provider: "github",
  repositoryName: "owner/repository",
  cloneUrl: "https://github.com/owner/repository.git",
  createdAt: "2026-08-25T12:00:00.000Z",
});
const bitbucketSnapshot = Schema.decodeUnknownSync(ThreadSourceSnapshot)({
  ...snapshot,
  provider: "bitbucket",
  cloneUrl: "https://bitbucket.org/owner/repository.git",
  capturedAt: "2026-08-25T12:00:00.000Z",
});
const publicGitIntent = Schema.decodeUnknownSync(ThreadSourceIntent)({
  ...intent,
  provider: "git",
  repositoryName: "group/owner/repository",
  cloneUrl: "https://git.example.test/group/owner/repository.git",
  createdAt: "2026-08-25T12:00:00.000Z",
});

const makeSandbox = (
  inspectExitCodes: Array<number>,
  input?: {
    readonly modules?: string;
    readonly lfs?: boolean;
    readonly actionExitCodes?: Readonly<Record<string, number>>;
    readonly timeline?: Array<string>;
    readonly assetState?: "fresh" | "stale";
    readonly missingTool?: "git" | "gh" | "git-lfs";
    readonly rejectedAssetVerification?: boolean;
    readonly shallow?: boolean;
    readonly fullHistoryNeeded?: boolean;
    readonly operationStderr?: string;
    readonly hooksResult?: {
      readonly stdout: string;
      readonly stderr: string;
      readonly exitCode: number;
    };
    readonly preCloneResult?: Record<string, unknown>;
  },
) => {
  const calls: Array<{
    command: string;
    environment?: Record<string, string>;
    cwd?: string;
    timeoutMs?: number;
  }> = [];
  const commands = {
    run: vi.fn(
      async (
        command: string,
        options?: {
          cwd?: string;
          envs?: Record<string, string>;
          timeoutMs?: number;
        },
      ) => {
        calls.push({
          command,
          environment: options?.envs,
          cwd: options?.cwd,
          timeoutMs: options?.timeoutMs,
        });
        const checkout = (exitCode: number) => ({
          status:
            exitCode === 10
              ? "absent"
              : exitCode === 20
                ? "conflict"
                : exitCode === 0
                  ? "ready"
                  : "failed",
          modules: JSON.parse(input?.modules ?? "[]"),
          lfsNeeded: input?.lfs ?? false,
          shallow: input?.shallow ?? false,
          fullHistoryNeeded: input?.fullHistoryNeeded ?? false,
        });
        if (command.includes("DX_ASSET_HELPER_DIGEST")) {
          if (input?.rejectedAssetVerification === true)
            throw new Error("Network connection lost.");
          const requiredTools = JSON.parse(
            options?.envs?.DX_ASSET_TOOLS ?? "[]",
          ) as Array<"git" | "gh" | "git-lfs">;
          const tools = requiredTools.map((tool) => ({
            tool,
            status: tool === input?.missingTool ? "missing" : "ok",
          }));
          const action = options?.envs?.DX_ASSET_ACTION;
          let operation:
            | { stdout: string; stderr: string; exitCode: number }
            | undefined;
          if (
            input?.assetState !== "stale" &&
            (input?.missingTool === undefined ||
              !requiredTools.includes(input.missingTool)) &&
            (action === "snapshot" || action === "activate")
          ) {
            input?.timeline?.push(action);
            const state = checkout(inspectExitCodes.shift() ?? 0);
            const hookExitCode = input?.actionExitCodes?.hooks ?? 0;
            const hooks =
              action === "activate" &&
              state.status === "ready" &&
              state.modules.length === 0 &&
              !state.lfsNeeded &&
              !state.fullHistoryNeeded
                ? hookExitCode === 30 || hookExitCode === 31
                  ? {
                      status: "ready",
                      failed: [hookExitCode === 30 ? "setup" : "resume"],
                    }
                  : { status: hookExitCode === 20 ? "conflict" : "ready" }
                : undefined;
            operation = {
              stdout: JSON.stringify(
                action === "activate"
                  ? {
                      checkout: state,
                      ...(hooks === undefined ? {} : { hooks }),
                    }
                  : state,
              ),
              stderr: input?.operationStderr ?? "",
              exitCode: 0,
            };
          }
          return {
            stdout: JSON.stringify({
              assets: input?.assetState ?? "fresh",
              tools,
              ...(operation === undefined ? {} : { operation }),
            }),
            stderr: "",
            exitCode:
              input?.missingTool === undefined ||
              !requiredTools.includes(input.missingTool)
                ? 0
                : 43,
          };
        }
        const action = command.split(" ").at(-1);
        if (
          action !== undefined &&
          [
            "snapshot",
            "initialize",
            "initialize-anonymous",
            "initialize-exact-anonymous",
            "submodule",
            "lfs",
            "unshallow",
            "unshallow-anonymous",
            "hooks",
            "mark-provisioned",
            "pre-clone",
          ].includes(action)
        )
          input?.timeline?.push(action);
        if (action === "pre-clone")
          return {
            stdout: JSON.stringify(
              input?.preCloneResult ?? { status: "success" },
            ),
            stderr: "",
            exitCode: 0,
          };
        if (action === "snapshot") {
          const exitCode = inspectExitCodes.shift() ?? 0;
          return {
            stdout: JSON.stringify(checkout(exitCode)),
            stderr: "",
            exitCode: 0,
          };
        }
        if (action === "initialize-anonymous")
          return {
            stdout: JSON.stringify({
              sourceRevision: snapshot.sourceRevision,
              defaultBranch: snapshot.defaultBranch,
              initialRef: snapshot.initialRef,
            }),
            stderr: "",
            exitCode: input?.actionExitCodes?.[action] ?? 0,
          };
        if (action === "initialize" || action === "initialize-exact-anonymous")
          return {
            stdout: JSON.stringify(
              checkout(input?.actionExitCodes?.[action] ?? 0),
            ),
            stderr: "",
            exitCode: input?.actionExitCodes?.[action] ?? 0,
          };
        if (action === "hooks" && input?.hooksResult !== undefined)
          return input.hooksResult;
        if (action === "hooks") {
          const exitCode = input?.actionExitCodes?.[action] ?? 0;
          return {
            stdout: JSON.stringify(
              exitCode === 30 || exitCode === 31
                ? {
                    status: "ready",
                    failed: [exitCode === 30 ? "setup" : "resume"],
                  }
                : { status: exitCode === 20 ? "conflict" : "ready" },
            ),
            stderr: "",
            exitCode: 0,
          };
        }
        if (action === "lfs")
          return {
            stdout: JSON.stringify({ status: "complete" }),
            stderr: "",
            exitCode: input?.actionExitCodes?.[action] ?? 0,
          };
        return {
          stdout: "",
          stderr: "",
          exitCode: input?.actionExitCodes?.[action ?? ""] ?? 0,
        };
      },
    ),
  };
  const files = {
    write: vi.fn(async () => undefined),
  };
  return {
    preparation: workspacePreparationFor({ commands, files }),
    calls,
    commands,
    files,
  };
};

const serviceLayer = (input: {
  readonly source?: typeof snapshot;
  readonly intent?: typeof intent;
  readonly anonymous?: boolean;
  readonly finalizations?: Array<unknown>;
  readonly timeline?: Array<string>;
  readonly leases?: Array<string>;
  readonly leaseTargets?: Array<string | undefined>;
  readonly privateSubmodules?: ReadonlyArray<{
    readonly providerRepositoryId: string;
    readonly repositoryName: string;
  }>;
  readonly orbScripts?: {
    readonly preClone?: string;
    readonly setup?: string;
    readonly resume?: string;
    readonly desktopResume?: string;
  };
}) => {
  const leases = input.leases ?? [];
  return SourceWorkspaceServiceLive.pipe(
    Layer.provide(
      Layer.merge(
        Layer.succeed(
          SourceWorkspaceRepository,
          SourceWorkspaceRepository.of({
            findByThreadId: () =>
              Effect.succeed({
                actorUserId: "user-116",
                ...(input.source === undefined
                  ? {}
                  : { snapshot: input.source }),
                ...(input.intent === undefined ? {} : { intent: input.intent }),
                ...(input.source === undefined || input.anonymous === true
                  ? {}
                  : { authority }),
                privateSubmodules: input.privateSubmodules ?? [],
                ...(input.orbScripts === undefined
                  ? {}
                  : { orbScripts: input.orbScripts }),
              }),
            finalizeAnonymous: (sourceIntent, finalization) => {
              input.timeline?.push("finalize");
              input.finalizations?.push({ sourceIntent, finalization });
              return Schema.decodeUnknownEffect(
                Schema.toType(ThreadSourceSnapshot),
              )({
                version: 2,
                threadId: sourceIntent.threadId,
                projectId: sourceIntent.projectId,
                bindingRevision: sourceIntent.bindingRevision,
                provider: sourceIntent.provider,
                repositoryName: sourceIntent.repositoryName,
                cloneUrl: sourceIntent.cloneUrl,
                defaultBranch: finalization.defaultBranch,
                sourceRevision: finalization.sourceRevision,
                initialRef: finalization.initialRef,
                capturedAt: finalization.capturedAt,
              });
            },
          }),
        ),
        Layer.succeed(
          SourceRuntimeBroker,
          SourceRuntimeBroker.of({
            withCommandEnvironment: (
              _read,
              _request,
              callback,
              targetProviderRepositoryId,
            ) => {
              const next = `${token}-${leases.length + 1}`;
              leases.push(next);
              input.leaseTargets?.push(targetProviderRepositoryId);
              return callback({ GH_TOKEN: next });
            },
          }),
        ),
      ),
    ),
  );
};

/** The Thread as activation's target read found it. */
const activationRead = {
  read: sourceThreadRead(
    { threadId, ownerUserId: "user-1", projectId: "project-1" },
    true,
  ),
  reread: async () =>
    sourceThreadRead(
      { threadId, ownerUserId: "user-1", projectId: "project-1" },
      true,
    ),
};

const activate = (
  preparation: WorkspacePreparation,
  layer: ReturnType<typeof serviceLayer>,
  options?: SourceWorkspaceActivationOptions,
  onPreparationPhase?: (phase: string) => Effect.Effect<void>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* SourceWorkspaceService).activate(
        activationRead,
        preparation,
        onPreparationPhase,
        options,
      );
    }).pipe(Effect.provide(layer)),
  );

const prepare = (
  preparation: WorkspacePreparation,
  layer: ReturnType<typeof serviceLayer>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* SourceWorkspaceService).prepare(
        activationRead,
        preparation,
      );
    }).pipe(Effect.provide(layer)),
  );

describe("SourceWorkspaceService", () => {
  it("uses one asset check, then initializes and runs merged hooks with a fresh callback token", async () => {
    const leases: string[] = [];
    const fake = makeSandbox([10]);
    await expect(
      activate(fake.preparation, serviceLayer({ source: snapshot, leases })),
    ).resolves.toBe(SOURCE_WORKSPACE_CWD);
    expect(leases).toEqual([`${token}-1`]);
    expect(
      fake.calls.find(({ command }) =>
        command.includes("DX_ASSET_HELPER_DIGEST"),
      ),
    ).toMatchObject({
      cwd: SCRATCH_WORKSPACE_CWD,
      timeoutMs: 680_000,
    });
    expect(fake.calls[0]?.environment?.DX_ASSET_ACTION_TIMEOUT_MS).toBe(
      "660000",
    );
    const actions = fake.calls
      .map(({ command }) => command.split(" ").at(-1))
      .filter((action) =>
        ["snapshot", "initialize", "hooks"].includes(action ?? ""),
      );
    expect(actions).toEqual(["initialize", "hooks"]);
    expect(fake.commands.run).toHaveBeenCalledTimes(3);
    expect(fake.files.write).not.toHaveBeenCalled();
    const network = fake.calls.find(({ command }) =>
      command.endsWith(" initialize"),
    );
    expect(network?.environment?.GH_TOKEN).toBe(`${token}-1`);
    expect(
      fake.calls
        .filter(({ command }) => !command.endsWith(" initialize"))
        .every(({ environment }) => environment?.GH_TOKEN === undefined),
    ).toBe(true);
    expect(
      JSON.stringify(fake.calls.map(({ command }) => command)),
    ).not.toContain(token);
    expect(JSON.stringify(fake.files.write.mock.calls)).not.toContain(token);
  });

  // Ways the Orb-start read could hand out a stale credential: a Thread
  // archived or deleted between that read and the clone still gets a clone
  // credential, or its provider is asked. Activation re-reads the Thread
  // right before each credential (`ActivationThread.reread`).
  it.each<
    readonly [string, string, () => Promise<SourceThreadRead | undefined>]
  >([
    // Its row reads inactive.
    [
      "archived",
      "SourceControlAccessDenied",
      async () => sourceThreadRead(activationRead.read.thread, false),
    ],
    // Its row is gone.
    ["deleted", "SourceControlAccessDenied", async () => undefined],
    // The re-read itself fails: no credential on a guess.
    [
      "unread",
      "PersistenceUnavailable",
      async () => {
        throw new Error("D1 unavailable");
      },
    ],
  ])(
    "gives a Thread %s after its Orb-start read no clone credential",
    async (_state, tag, rereadThread) => {
      const leases: string[] = [];
      const fake = makeSandbox([10]);
      const reread = vi.fn(rereadThread);
      const failure = await Effect.runPromise(
        Effect.gen(function* () {
          return yield* (yield* SourceWorkspaceService).activate(
            { read: activationRead.read, reread },
            fake.preparation,
          );
        }).pipe(
          Effect.provide(serviceLayer({ source: snapshot, leases })),
          Effect.flip,
        ),
      );
      expect(failure).toMatchObject({ _tag: tag });
      expect(reread).toHaveBeenCalledOnce();
      expect(leases).toEqual([]);
      expect(
        fake.calls.some(({ command }) => command.endsWith(" initialize")),
      ).toBe(false);
    },
  );

  it("re-reads the Thread once per credential, right before it is handed out", async () => {
    const leases: string[] = [];
    const fake = makeSandbox([10]);
    const reread = vi.fn(activationRead.reread);
    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* (yield* SourceWorkspaceService).activate(
            { read: activationRead.read, reread },
            fake.preparation,
          );
        }).pipe(Effect.provide(serviceLayer({ source: snapshot, leases }))),
      ),
    ).resolves.toBe(SOURCE_WORKSPACE_CWD);
    expect(leases).toEqual([`${token}-1`]);
    expect(reread).toHaveBeenCalledOnce();
  });

  it("installs the source assets only after the one-command digest check reports drift", async () => {
    const fake = makeSandbox([0], { assetState: "stale" });

    await expect(
      activate(fake.preparation, serviceLayer({ source: snapshot })),
    ).resolves.toBe(SOURCE_WORKSPACE_CWD);

    expect(fake.commands.run).toHaveBeenCalledTimes(5);
    expect(fake.files.write).toHaveBeenCalledTimes(2);
    expect(
      fake.calls.filter(({ command }) => command.includes(" prepare ")),
    ).toHaveLength(1);
    expect(
      fake.calls.filter(({ command }) => command.includes(" finalize ")),
    ).toHaveLength(1);
    expect(
      fake.calls
        .filter(({ command }) => command.includes("source-control.lock"))
        .every(({ command }) =>
          command.includes(
            "if test -L /home/user/.local/state/dx || { test -e /home/user/.local/state/dx && ! test -d /home/user/.local/state/dx; }; then exit 1; fi\ninstall -d -m 0700 /home/user/.local/state/dx\nflock -x",
          ),
        ),
    ).toBe(true);
  });

  it("maps a rejected template tool check to an actionable template error", async () => {
    const fake = makeSandbox([], { missingTool: "git" });

    await expect(
      activate(fake.preparation, serviceLayer({ source: bitbucketSnapshot })),
    ).rejects.toMatchObject({
      _tag: "SourceRuntimeToolUnavailable",
      tool: "git",
      action: "update-orb-template",
    });
  });

  it("retries an asset-verification transport failure as a platform failure, not template drift", async () => {
    const fake = makeSandbox([], { rejectedAssetVerification: true });

    const cause = await activate(
      fake.preparation,
      serviceLayer({ source: snapshot }),
    ).catch((error: unknown) => error);
    expect(cause).toMatchObject({
      _tag: "SourceWorkspaceInitializationFailed",
    });
    // The container object restarted under the exec: Flue retries the run.
    expect(
      classifyRunFailure({ message: (cause as Error).message }),
    ).toMatchObject({ class: "platform", retryable: true });
  });

  it("finalizes anonymous default HEAD before source setup without minting a token", async () => {
    const finalizations: Array<unknown> = [];
    const leases: string[] = [];
    const timeline: string[] = [];
    const fake = makeSandbox([0], { timeline });

    await expect(
      activate(
        fake.preparation,
        serviceLayer({
          intent,
          anonymous: true,
          finalizations,
          leases,
          timeline,
        }),
      ),
    ).resolves.toBe(SOURCE_WORKSPACE_CWD);

    expect(leases).toEqual([]);
    expect(finalizations).toHaveLength(1);
    expect(finalizations[0]).toMatchObject({
      sourceIntent: intent,
      finalization: {
        sourceRevision: snapshot.sourceRevision,
        defaultBranch: "main",
        initialRef: "refs/heads/main",
      },
    });
    expect(timeline).toEqual([
      "initialize-anonymous",
      "finalize",
      "snapshot",
      "hooks",
    ]);
    expect(
      fake.calls.every(
        ({ environment }) => environment?.GH_TOKEN === undefined,
      ),
    ).toBe(true);
  });

  const encoded = (body: string) =>
    Buffer.from(body, "utf8").toString("base64");
  const orbScripts = {
    preClone: "echo pré-clone\n",
    setup: "echo setup\n",
  };

  it("runs the project's pre-clone script before an absent checkout clones, and sends each script only where it runs", async () => {
    const timeline: string[] = [];
    const fake = makeSandbox([10], { timeline });

    await expect(
      activate(
        fake.preparation,
        serviceLayer({ source: snapshot, timeline, orbScripts }),
      ),
    ).resolves.toBe(SOURCE_WORKSPACE_CWD);

    expect(timeline).toEqual(["activate", "pre-clone", "initialize", "hooks"]);
    const preClone = fake.calls.filter(
      ({ environment }) => environment?.DX_PRE_CLONE_SCRIPT !== undefined,
    );
    expect(preClone).toHaveLength(1);
    expect(preClone[0]?.command.endsWith(" pre-clone")).toBe(true);
    expect(preClone[0]?.environment?.DX_PRE_CLONE_SCRIPT).toBe(
      encoded(orbScripts.preClone),
    );
    expect(preClone[0]?.environment?.GH_TOKEN).toBeUndefined();
    const setup = fake.calls.filter(
      ({ environment }) =>
        environment?.DX_SETUP_SCRIPT === encoded(orbScripts.setup),
    );
    expect(
      setup.map(({ command, environment }) =>
        command.includes("DX_ASSET_HELPER_DIGEST")
          ? environment?.DX_ASSET_ACTION
          : command.split(" ").at(-1),
      ),
    ).toEqual(["activate", "hooks"]);
  });

  it("runs pre-clone before an anonymous clone and before a clone without hooks, never for an existing checkout", async () => {
    const anonymousTimeline: string[] = [];
    const anonymous = makeSandbox([0], { timeline: anonymousTimeline });
    await activate(
      anonymous.preparation,
      serviceLayer({
        intent,
        anonymous: true,
        timeline: anonymousTimeline,
        orbScripts,
      }),
    );
    expect(anonymousTimeline).toEqual([
      "pre-clone",
      "initialize-anonymous",
      "finalize",
      "snapshot",
      "hooks",
    ]);

    const preparedTimeline: string[] = [];
    const prepared = makeSandbox([10], { timeline: preparedTimeline });
    await prepare(
      prepared.preparation,
      serviceLayer({
        source: snapshot,
        timeline: preparedTimeline,
        orbScripts,
      }),
    );
    expect(preparedTimeline).toEqual([
      "snapshot",
      "pre-clone",
      "initialize",
      "mark-provisioned",
    ]);

    const existingTimeline: string[] = [];
    const existing = makeSandbox([0], { timeline: existingTimeline });
    await activate(
      existing.preparation,
      serviceLayer({
        source: snapshot,
        timeline: existingTimeline,
        orbScripts,
      }),
    );
    expect(existingTimeline).toEqual(["activate"]);
    expect(
      existing.calls.some(
        ({ environment }) => environment?.DX_PRE_CLONE_SCRIPT !== undefined,
      ),
    ).toBe(false);
  });

  it("sends the project's resume and Desktop resume scripts, or their removal, with every source command", async () => {
    const resume = "pnpm install --frozen-lockfile\n";
    const desktopResume = '/opt/dx/desktop/chromium "http://localhost:3000"\n';
    const withScript = makeSandbox([10]);
    await activate(
      withScript.preparation,
      serviceLayer({ source: snapshot, orbScripts: { resume, desktopResume } }),
    );
    const sourceCommands = (calls: typeof withScript.calls) =>
      calls.filter(({ environment }) => environment?.DX_THREAD_ID === threadId);
    expect(sourceCommands(withScript.calls).length).toBeGreaterThanOrEqual(3);
    for (const { environment } of sourceCommands(withScript.calls)) {
      expect(environment?.DX_RESUME_SYNC).toBe("true");
      expect(environment?.DX_RESUME_SCRIPT).toBe(encoded(resume));
      expect(environment?.DX_DESKTOP_RESUME_SYNC).toBe("true");
      expect(environment?.DX_DESKTOP_RESUME_SCRIPT).toBe(
        encoded(desktopResume),
      );
    }

    // A project without the script clears a copy an earlier Orb start left.
    const without = makeSandbox([0]);
    await prepare(without.preparation, serviceLayer({ source: snapshot }));
    expect(sourceCommands(without.calls).length).toBeGreaterThanOrEqual(1);
    for (const { environment } of sourceCommands(without.calls)) {
      expect(environment?.DX_RESUME_SYNC).toBe("true");
      expect(environment?.DX_RESUME_SCRIPT).toBe("");
      expect(environment?.DX_DESKTOP_RESUME_SYNC).toBe("true");
      expect(environment?.DX_DESKTOP_RESUME_SCRIPT).toBe("");
    }
  });

  it("stops preparation without cloning when the pre-clone script fails, and says why without retrying", async () => {
    const timeline: string[] = [];
    const fake = makeSandbox([10], {
      timeline,
      preCloneResult: {
        status: "failed",
        exitCode: 7,
        // A token-shaped value the script printed, assembled so the release
        // leak scan does not mistake the fixture for a real token.
        output: `curl: (6) Could not resolve host: proxy.internal\nGH_TOKEN=${["ghp", "abcdefghijklmnopqrstuvwxyz0123"].join("_")}\n`,
      },
    });

    const cause = await activate(
      fake.preparation,
      serviceLayer({ source: snapshot, timeline, orbScripts }),
    ).catch((error: unknown) => error);

    expect(timeline).toEqual(["activate", "pre-clone"]);
    expect(cause).toMatchObject({
      _tag: "SourceWorkspaceInitializationFailed",
    });
    const failure = classifyRunFailure({ message: (cause as Error).message });
    expect(failure).toMatchObject({
      class: "internal",
      code: "PRE_CLONE_SCRIPT_FAILED",
      retryable: false,
    });
    expect(failure.message).toContain("exited with code 7");
    expect(failure.message).toContain("Could not resolve host: proxy.internal");
    expect(failure.message).not.toContain("ghp_abcdefghij");

    const timedOut = makeSandbox([10], {
      preCloneResult: { status: "failed", timedOut: true, output: "" },
    });
    const timeout = await activate(
      timedOut.preparation,
      serviceLayer({ source: snapshot, orbScripts }),
    ).catch((error: unknown) => error);
    expect(
      classifyRunFailure({ message: (timeout as Error).message }).message,
    ).toContain("did not finish within 5 minutes");
  });

  it("clones an anonymous repository when optional provider tools are absent", async () => {
    const finalizations: Array<unknown> = [];
    const leases: string[] = [];
    const fake = makeSandbox([0], { missingTool: "git-lfs" });

    await expect(
      activate(
        fake.preparation,
        serviceLayer({
          intent: publicGitIntent,
          anonymous: true,
          finalizations,
          leases,
        }),
      ),
    ).resolves.toBe(SOURCE_WORKSPACE_CWD);

    expect(leases).toEqual([]);
    expect(finalizations).toHaveLength(1);
    expect(finalizations[0]).toMatchObject({ sourceIntent: publicGitIntent });
    expect(
      fake.calls.find(({ command }) =>
        command.endsWith(" initialize-anonymous"),
      )?.environment,
    ).not.toHaveProperty("GH_TOKEN");
  });

  it("does not finalize or run hooks after an anonymous clone failure", async () => {
    const finalizations: Array<unknown> = [];
    const leases: string[] = [];
    const timeline: string[] = [];
    const fake = makeSandbox([0], {
      timeline,
      actionExitCodes: { "initialize-anonymous": 40 },
    });

    await expect(
      activate(
        fake.preparation,
        serviceLayer({
          intent,
          anonymous: true,
          finalizations,
          leases,
          timeline,
        }),
      ),
    ).rejects.toMatchObject({ _tag: "SourceWorkspaceInitializationFailed" });

    expect(timeline).toEqual(["initialize-anonymous"]);
    expect(finalizations).toEqual([]);
    expect(leases).toEqual([]);
    expect(
      fake.calls.every(
        ({ environment }) => environment?.GH_TOKEN === undefined,
      ),
    ).toBe(true);
  });

  it("prepares the exact source without running hooks before dxd", async () => {
    const fake = makeSandbox([0]);
    await expect(
      prepare(fake.preparation, serviceLayer({ source: snapshot })),
    ).resolves.toBe(SOURCE_WORKSPACE_CWD);
    const actions = fake.calls.map(({ command }) => command.split(" ").at(-1));
    expect(actions).not.toContain("hooks");
    expect(actions.at(-1)).toBe("mark-provisioned");
  });

  it("leaves provisioning open when preparation defers a full-history unshallow", async () => {
    const fake = makeSandbox([0], { shallow: true, fullHistoryNeeded: true });
    await expect(
      prepare(fake.preparation, serviceLayer({ source: snapshot })),
    ).resolves.toBe(SOURCE_WORKSPACE_CWD);
    const actions = fake.calls.map(({ command }) => command.split(" ").at(-1));
    expect(actions).not.toContain("mark-provisioned");
  });

  it("warms a matching checkout in one verified Worker-to-guest call without a lease", async () => {
    const leases: string[] = [];
    const timeline: string[] = [];
    const fake = makeSandbox([0], { timeline });
    await activate(
      fake.preparation,
      serviceLayer({ source: snapshot, leases }),
      undefined,
      (phase) => Effect.sync(() => timeline.push(phase)),
    );
    expect(leases).toEqual([]);
    expect(
      fake.calls.some(({ command }) => command.endsWith(" initialize")),
    ).toBe(false);
    expect(fake.commands.run).toHaveBeenCalledTimes(1);
    expect(fake.files.write).not.toHaveBeenCalled();
    expect(timeline).toEqual(["running-setup", "activate"]);
  });

  it("initializes only selected GitHub submodules and leaves the rest to the user", async () => {
    const leases: string[] = [];
    const fake = makeSandbox([0], {
      modules: JSON.stringify([
        {
          key: "public",
          path: "vendor/public",
          repositoryName: "owner/public",
        },
      ]),
    });

    await expect(
      activate(fake.preparation, serviceLayer({ source: snapshot, leases })),
    ).resolves.toBe(SOURCE_WORKSPACE_CWD);

    expect(leases).toEqual([]);
    expect(
      fake.calls.some(({ command }) => command.endsWith(" submodule")),
    ).toBe(false);
  });

  it("activates the workspace when repository setup or resume fails", async () => {
    for (const hooks of [30, 31]) {
      const fake = makeSandbox([0], { actionExitCodes: { hooks } });
      await expect(
        activate(fake.preparation, serviceLayer({ source: snapshot })),
      ).resolves.toBe(SOURCE_WORKSPACE_CWD);
      expect(fake.calls).toHaveLength(1);
    }
  });

  it("logs the exit code and a redacted stderr tail when the hooks program fails, as a retryable platform failure", async () => {
    const logged = vi
      .spyOn(sourceControlLogger, "error")
      .mockImplementation(() => {});
    try {
      const fake = makeSandbox([10], {
        hooksResult: {
          stdout: "",
          stderr: `${"x".repeat(5_000)}\nfatal: https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz0123456789@github.com/owner/repository.git\nflock: failed to get lock`,
          exitCode: 1,
        },
      });
      const cause = await activate(
        fake.preparation,
        serviceLayer({ source: snapshot }),
      ).catch((error: unknown) => error);
      expect(cause).toMatchObject({
        _tag: "SourceWorkspaceInitializationFailed",
      });
      expect(
        classifyRunFailure({ message: (cause as Error).message }),
      ).toMatchObject({ class: "platform", retryable: true });
      const calls = logged.mock.calls as unknown as ReadonlyArray<
        readonly [string, Record<string, unknown>]
      >;
      const activation = calls.find(
        ([message]) => message === "Source workspace activation failed.",
      )?.[1];
      expect(activation).toMatchObject({
        stage: "run-hooks",
        exitCode: 1,
      });
      const tail = String(activation?.stderrTail);
      expect(tail).toContain("flock: failed to get lock");
      expect(tail).not.toContain("ghs_abcdefghijklmnopqrstuvwxyz0123456789");
      expect(tail.length).toBeLessThanOrEqual(2_000);
    } finally {
      logged.mockRestore();
    }
  });

  it("logs the program's failure kind when it reports the checkout failed", async () => {
    const logged = vi
      .spyOn(sourceControlLogger, "error")
      .mockImplementation(() => {});
    try {
      const fake = makeSandbox([40], {
        operationStderr: "initialization:128",
      });
      await expect(
        activate(fake.preparation, serviceLayer({ source: snapshot })),
      ).rejects.toMatchObject({ _tag: "SourceWorkspaceInitializationFailed" });
      const calls = logged.mock.calls as unknown as ReadonlyArray<
        readonly [string, Record<string, unknown>]
      >;
      expect(
        calls.find(
          ([message]) => message === "Source workspace activation failed.",
        )?.[1],
      ).toMatchObject({
        stage: "read-checkout-state",
        exitCode: 0,
        stderrTail: "initialization:128",
      });
    } finally {
      logged.mockRestore();
    }
  });

  it("uses separate exact-repository leases for a selected submodule and root LFS", async () => {
    const leases: string[] = [];
    const leaseTargets: Array<string | undefined> = [];
    const fake = makeSandbox([10], {
      modules: JSON.stringify([
        {
          key: "private",
          path: "vendor/private",
          repositoryName: "owner/private",
        },
      ]),
      lfs: true,
    });
    await activate(
      fake.preparation,
      serviceLayer({
        source: snapshot,
        leases,
        leaseTargets,
        privateSubmodules: [
          {
            providerRepositoryId: "8116",
            repositoryName: "owner/private",
          },
        ],
      }),
    );
    expect(leases).toEqual([`${token}-1`, `${token}-2`, `${token}-3`]);
    expect(leaseTargets).toEqual([undefined, "8116", undefined]);
    const networkActions = fake.calls
      .filter(({ environment }) => environment?.GH_TOKEN !== undefined)
      .map(({ command }) => command.split(" ").at(-1));
    expect(networkActions).toEqual(["initialize", "submodule", "lfs"]);
    expect(
      fake.calls
        .filter(({ command }) => / hooks$/.test(command))
        .every(({ environment }) => environment?.GH_TOKEN === undefined),
    ).toBe(true);
  });

  it("unshallows declared hook history through a scoped fetch lease", async () => {
    const leases: string[] = [];
    const timeline: string[] = [];
    const fake = makeSandbox([0], {
      shallow: true,
      fullHistoryNeeded: true,
      timeline,
    });

    await activate(
      fake.preparation,
      serviceLayer({ source: snapshot, leases }),
    );

    expect(timeline).toEqual(["activate", "unshallow", "hooks"]);
    expect(leases).toEqual([`${token}-1`]);
    expect(
      fake.calls.find(({ command }) => command.endsWith(" unshallow"))
        ?.environment?.GH_TOKEN,
    ).toBe(`${token}-1`);
    expect(
      fake.calls.find(({ command }) => command.endsWith(" hooks"))?.environment
        ?.GH_TOKEN,
    ).toBeUndefined();
  });

  it("unshallows a declared public source hook without a credential lease", async () => {
    const leases: string[] = [];
    const timeline: string[] = [];
    const fake = makeSandbox([0], {
      shallow: true,
      fullHistoryNeeded: true,
      timeline,
    });

    await activate(
      fake.preparation,
      serviceLayer({ source: snapshot, anonymous: true, leases }),
    );

    expect(timeline).toEqual(["activate", "unshallow-anonymous", "hooks"]);
    expect(leases).toEqual([]);
    expect(
      fake.calls.find(({ command }) => command.endsWith(" unshallow-anonymous"))
        ?.environment?.GH_TOKEN,
    ).toBeUndefined();
  });

  it("leaves anonymous LFS pointers to the user instead of failing activation", async () => {
    const leases: string[] = [];
    const fake = makeSandbox([0], { lfs: true });

    await expect(
      activate(
        fake.preparation,
        serviceLayer({ source: snapshot, anonymous: true, leases }),
      ),
    ).resolves.toBe(SOURCE_WORKSPACE_CWD);

    expect(leases).toEqual([]);
    expect(fake.calls.some(({ command }) => command.endsWith(" lfs"))).toBe(
      false,
    );
  });

  it("leaves Bitbucket submodules to the user without minting a checkout lease", async () => {
    const leases: string[] = [];
    const fake = makeSandbox([0], {
      modules: JSON.stringify([
        {
          key: "private",
          path: "vendor/private",
          repositoryName: "owner/private",
        },
      ]),
    });

    await expect(
      activate(
        fake.preparation,
        serviceLayer({
          source: bitbucketSnapshot,
          leases,
          privateSubmodules: [
            {
              providerRepositoryId: "8116",
              repositoryName: "owner/private",
            },
          ],
        }),
      ),
    ).resolves.toBe(SOURCE_WORKSPACE_CWD);

    expect(leases).toEqual([]);
    expect(
      fake.calls.some(({ command }) => command.endsWith(" submodule")),
    ).toBe(false);
  });

  it("fails a full workspace disk as WORKSPACE_DISK_FULL, never as a conflict", async () => {
    const GIB_KIB = 1_048_576;
    // The guard's reading and the setup program's verdict on a full disk.
    const fullDisk = (availableKib: number) =>
      workspacePreparationFor({
        commands: {
          run: async () => ({
            stdout: JSON.stringify({
              assets: "fresh",
              tools: [{ tool: "git", status: "ok", version: "2.47.0" }],
              operation: {
                stdout: JSON.stringify({
                  checkout: {
                    status: "disk-full",
                    modules: [],
                    lfsNeeded: false,
                    shallow: false,
                    fullHistoryNeeded: false,
                  },
                }),
                stderr: "disk-full",
                exitCode: 0,
              },
            }),
            stderr: `dx-disk ${20 * GIB_KIB} ${availableKib} 1\n`,
            exitCode: 0,
          }),
        },
        files: { write: async () => undefined },
      });
    for (const availableKib of [262_144, 4_096]) {
      const readings: unknown[] = [];
      const cause = await activate(
        fullDisk(availableKib),
        serviceLayer({ source: snapshot }),
        {
          disk: {
            reserve: true,
            onReading: (reading) => readings.push(reading),
          },
        },
      ).catch((error: unknown) => error);
      expect(cause).not.toBeInstanceOf(SourceWorkspaceConflict);
      expect(
        classifyRunFailure({ message: (cause as Error).message }),
      ).toMatchObject({
        code: "WORKSPACE_DISK_FULL",
        retryable: false,
        message: expect.stringMatching(/^Workspace disk is full/),
      });
      expect(readings).toEqual([
        {
          totalBytes: 20 * 1024 ** 3,
          availableBytes: availableKib * 1024,
          full: true,
        },
      ]);
    }
  });

  it("fails a read-only disk at install-programs as WORKSPACE_READ_ONLY, never as a lost command to retry", async () => {
    // thr_cf588b7a's Orb: its btrfs root went read-only, so writing the
    // credential helper failed on every activation.
    const fake = makeSandbox([0], { assetState: "stale" });
    fake.files.write.mockImplementation(async () => {
      throw new Error(
        "Orb container writeFile failed: sh: 1: cannot create /home/user/.local/libexec/dx-git-credential.440f85f1.tmp: Read-only file system",
      );
    });

    const cause = await activate(
      fake.preparation,
      serviceLayer({ source: snapshot }),
    ).catch((error: unknown) => error);

    expect(
      classifyRunFailure({ message: (cause as Error).message }),
    ).toMatchObject({
      code: "WORKSPACE_READ_ONLY",
      retryable: false,
      message: expect.stringMatching(/^The Orb's disk is failing/),
    });
  });

  it("fails a read-only disk reported by a source command's stderr as WORKSPACE_READ_ONLY", async () => {
    const readOnly = workspacePreparationFor({
      commands: {
        run: async () => ({
          stdout: "",
          stderr:
            "install: cannot create directory '/home/user/.local/state/dx': Read-only file system",
          exitCode: 1,
        }),
      },
      files: { write: async () => undefined },
    });
    for (const source of [snapshot, undefined]) {
      const cause = await activate(
        readOnly,
        serviceLayer(source === undefined ? {} : { source }),
      ).catch((error: unknown) => error);
      expect(
        classifyRunFailure({ message: (cause as Error).message }),
      ).toMatchObject({ code: "WORKSPACE_READ_ONLY", retryable: false });
    }
  });

  it("leaves an identity conflict untouched and does not mint", async () => {
    const leases: string[] = [];
    const fake = makeSandbox([20]);
    await expect(
      activate(fake.preparation, serviceLayer({ source: snapshot, leases })),
    ).rejects.toBeInstanceOf(SourceWorkspaceConflict);
    expect(leases).toEqual([]);
  });
});
