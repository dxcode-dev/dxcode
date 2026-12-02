import { env } from "cloudflare:test";
import { ProjectRepository, type ThreadId, ThreadRepository } from "@dx/domain";
import type { Sandbox, SandboxFactory } from "@flue/runtime";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import {
  authorizeCommandWithChangesLease,
  withCommandActivity,
  withThreadChanges,
} from "../../src/execution/activation.js";
import type { WorkspaceActivity } from "../../src/execution/activity.js";
import { commandEnvironmentRevision } from "../../src/execution/command-preflight.js";
import type { DxdChangesRefresh } from "../../src/execution/dxd/protocol.js";
import type { Bindings } from "../../src/http/types.js";
import { muteSpanLogRecords } from "../../src/observability/tracing.js";
import { createShellTools } from "../../src/plugins/execution/shell/tools.js";
import { resolveExecutionEnvironment } from "../../src/settings/environment-variables/execution.js";
import { withExecutionEnvironment } from "../../src/settings/environment-variables/sandbox.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { makeThreadChangesRepository } from "../../src/thread-changes/repository-d1.js";
import { publishThreadChangesResidentCandidate } from "../../src/thread-changes/resident-publisher.js";
import { countD1Calls, summarizeD1Calls } from "./d1-call-counter.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/*
 * One `shell_command` makes two Orb commands: one starts the agent's
 * command in the background and returns its pid, one waits for it and reads
 * its output. Both share one Changes mutation lease and one settle (a
 * release, its reads, and one Changes refresh), so the lease covers the
 * background command from its start to the end of the wait, and the call
 * takes one lease instead of two.
 *
 * What this pins, through the sandbox decorators the agent's commands run
 * through (`withCommandActivity` over `withThreadChanges` over
 * `withExecutionEnvironment`) on real D1, with a stand-in Orb that runs the
 * shell tool's scripts:
 * - D1 statements, round trips, and rows read for one shell_command, which
 *   can fall but not rise.
 * - Changes captures what the command wrote once the call ends, and no
 *   capture publishes while the command runs.
 * - The wait is still authorized on its own: an archived Thread's is
 *   refused.
 * - A call stopped while it waits releases the lease once the stop ends.
 *
 * `withSourceRuntimeAdmission`, which production adds between the activity
 * and Changes decorators, makes no D1 call for an agent's command, so it is
 * left out.
 */

muteSpanLogRecords();

const pause = (ms: number) => new Promise((settle) => setTimeout(settle, ms));
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const hex = (text: string) =>
  [...new TextEncoder().encode(text)]
    .map((byte) => ` ${byte.toString(16).padStart(2, "0")}`)
    .join("");
const sha256 = async (text: string) =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** What an agent command does on the stand-in Orb, given its files. */
type Program = (
  files: Map<string, string>,
  stopped: AbortSignal,
) => Promise<{ readonly output: string; readonly exitCode: number }>;

const seed = async (projectId: string, threadId: ThreadId) => {
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(
        project(projectId, "owner-a", "Shell lease"),
      );
      yield* (yield* ThreadRepository).insert(
        thread(threadId, projectId, "owner-a"),
      );
    }),
  );
  await env.DB.prepare(
    `INSERT INTO thread_source_snapshot (
     thread_id, project_id, binding_revision, provider,
     repository_full_name, clone_url, default_branch,
     initial_ref, initial_commit_sha, created_at
   ) VALUES (?, ?, 1, 'github', 'example-org/example-repo',
     'https://github.com/example-org/example-repo.git', 'main', ?, ?, ?)`,
  )
    .bind(
      threadId,
      projectId,
      "a".repeat(40),
      "a".repeat(40),
      "2026-11-01T12:00:00.000Z",
    )
    .run();
};

const leasesOf = (threadId: ThreadId) =>
  env.DB.prepare(
    "SELECT count(*) AS count FROM thread_changes_mutation_lease WHERE thread_id = ?",
  )
    .bind(threadId)
    .first<number>("count");

/**
 * A Thread's sandbox as the agent's commands get it, over a stand-in Orb
 * that runs the shell tool's start, wait, and stop scripts, and a resident
 * capturer that models dxd: each Changes refresh publishes a capture of the
 * files through Core's resident publisher.
 */
const harness = async (threadId: ThreadId) => {
  const counter = countD1Calls(env.DB);
  const captureCounter = countD1Calls(env.DB);
  const bindings: Bindings = {
    DB: counter.db,
    DX_ENV: "local",
    DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  };
  const files = new Map<string, string>();
  const programs = new Map<string, Program>();
  const running = new Map<
    number,
    {
      readonly done: Promise<void>;
      readonly stop: AbortController;
      output: string;
      exitCode?: number;
    }
  >();
  const starts = new Map<string, number>();
  const execs: Array<"start" | "wait" | "stop"> = [];
  let nextPid = 4100;
  let inFlight = 0;

  const exec = async (
    command: string,
    options?: { readonly signal?: AbortSignal },
  ) => {
    inFlight += 1;
    try {
      if (command.includes("nohup setsid bash")) {
        execs.push("start");
        const state = /state="\$root\/(start\.[0-9a-f-]+)"/.exec(command)?.[1];
        const program = [...programs].find(([text]) =>
          command.includes(quote(quote(text)).slice(1, -1)),
        );
        if (state === undefined || program === undefined)
          return { stdout: "", stderr: "unknown start", exitCode: 1 };
        if (starts.has(state))
          return {
            stdout: "",
            stderr: "Stopped before the command started.",
            exitCode: 1,
          };
        const pid = nextPid++;
        starts.set(state, pid);
        const stop = new AbortController();
        const entry: {
          done: Promise<void>;
          stop: AbortController;
          output: string;
          exitCode?: number;
        } = { done: Promise.resolve(), stop, output: "" };
        entry.done = program[1](files, stop.signal).then(
          ({ output, exitCode }) => {
            entry.output = output;
            entry.exitCode = exitCode;
          },
          () => {
            entry.exitCode = 143;
          },
        );
        running.set(pid, entry);
        return { stdout: String(pid), stderr: "", exitCode: 0 };
      }
      if (command.includes(': > "$state/stop"')) {
        execs.push("stop");
        const state = /state="\$root\/(start\.[0-9a-f-]+)"/.exec(command)?.[1];
        const pid = state === undefined ? undefined : starts.get(state);
        if (state !== undefined && pid === undefined) starts.set(state, 0);
        const entry = pid === undefined ? undefined : running.get(pid);
        entry?.stop.abort();
        await entry?.done;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      const pid = Number(/^pid=(\d+)$/m.exec(command)?.[1]);
      const entry = running.get(pid);
      if (entry === undefined)
        return {
          stdout: "",
          stderr: `Unknown shell process pid: ${pid}`,
          exitCode: 1,
        };
      execs.push("wait");
      const wait = Number(
        /deadline=\$\(\( \$\(now_ms\) \+ (\d+) \)\)/.exec(command)?.[1],
      );
      const signal = options?.signal;
      await Promise.race([
        entry.done,
        pause(wait),
        new Promise((_, reject) => {
          if (signal?.aborted) reject(signal.reason);
          signal?.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
      ]);
      const finished = entry.exitCode !== undefined;
      return {
        stdout: `${pid}\n${finished ? "false" : "true"}\n${entry.exitCode ?? ""}\n0\n0\n\n${hex(finished ? entry.output : "")}\n`,
        stderr: "",
        exitCode: 0,
      };
    } finally {
      inFlight -= 1;
    }
  };
  const orb = {
    cwd: "/home/user/workspace/repo",
    exec,
    resolvePath: (path: string) => path,
  } as unknown as Sandbox;

  // dxd: each refresh captures the files and sends Core its candidate.
  const repository = makeThreadChangesRepository(env.DB);
  const published = new Map<string, string>();
  const capturing = new Set<Promise<unknown>>();
  let refreshes = 0;
  const residentRefresh = async (refresh: DxdChangesRefresh) => {
    refreshes += 1;
    const snapshot = JSON.stringify(
      [...files].sort(([a], [b]) => a.localeCompare(b)),
    );
    const capture = (async () => {
      const fingerprint = await sha256(snapshot);
      published.set(fingerprint, snapshot);
      // dxd sends a candidate again while another capture holds the lease.
      for (let attempt = 0; ; attempt += 1) {
        const outcome = await publishThreadChangesResidentCandidate({
          db: captureCounter.db,
          bucket: env.DX_STORAGE,
          threadId,
          candidate: {
            type: "changes-candidate",
            token: refresh.token,
            outcome:
              refresh.expectedFingerprint === fingerprint
                ? { kind: "unchanged", fingerprint }
                : {
                    kind: "complete",
                    capture: {
                      fingerprint,
                      baseline: "a".repeat(40),
                      head: "a".repeat(40),
                      branch: "main",
                      upstreamLabel: null,
                      ahead: 0,
                      commits: [],
                      ranges: [
                        {
                          range: { kind: "all" },
                          truncated: false,
                          summary: {
                            additions: files.size,
                            deletions: 0,
                            files: files.size,
                          },
                          files: [...files].map(([path, content]) => ({
                            path,
                            status: "added",
                            additions: 1,
                            deletions: 0,
                            binary: false,
                            truncated: false,
                            patch: `@@ -0,0 +1 @@\n+${content}\n`,
                          })),
                        },
                      ],
                    },
                  },
          },
        });
        if (outcome !== "busy" || attempt === 20) return outcome;
        await pause(10);
      }
    })();
    capturing.add(capture);
    void capture.finally(() => capturing.delete(capture));
    return true;
  };

  const settlements: Array<Promise<unknown>> = [];
  const changed = withThreadChanges(
    withExecutionEnvironment(
      { createSandbox: async () => orb } satisfies SandboxFactory,
      (id) => Effect.runPromise(resolveExecutionEnvironment(bindings, id)),
      (id) =>
        commandEnvironmentRevision(
          bindings,
          Schema.decodeUnknownSync(Schema.String)(id) as ThreadId,
        ),
    ),
    {
      db: counter.db,
      bucket: env.DX_STORAGE,
      threadId,
      residentRefresh,
      waitUntil: (settlement) => settlements.push(settlement),
    },
  );
  const sandbox = await withCommandActivity(
    changed,
    () =>
      ({
        runCommand: (_timeoutMs: number, run: () => Promise<unknown>) => run(),
      }) as unknown as WorkspaceActivity,
    60_000,
    authorizeCommandWithChangesLease(counter.db, threadId),
  ).createSandbox({ id: threadId });
  const [shellCommand] = createShellTools(sandbox);
  if (shellCommand === undefined) throw new Error("Expected shell_command.");

  /** Everything the Durable Object keeps alive after a result. */
  const settled = async () => {
    for (;;) {
      await pause(5);
      if (inFlight > 0) continue;
      const pending = [...settlements, ...capturing];
      settlements.length = 0;
      if (pending.length === 0 && (await leasesOf(threadId)) === 0) return;
      await Promise.all(pending);
    }
  };
  const run = (
    text: string,
    program: Program,
    options: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    } = {},
  ) => {
    programs.set(text, program);
    return shellCommand.execute(
      `call-${crypto.randomUUID()}`,
      {
        command: text,
        ...(options.timeoutMs === undefined
          ? {}
          : { timeout_ms: options.timeoutMs }),
      },
      options.signal,
    );
  };
  return {
    counter,
    captureCounter,
    files,
    execs,
    published,
    repository,
    settled,
    run,
    refreshes: () => refreshes,
  };
};

const rowsRead = (calls: ReturnType<typeof countD1Calls>["calls"]) =>
  calls.reduce((sum, call) => sum + (call.rowsRead ?? 0), 0);

describe("shell_command's Changes lease in workerd with real D1", () => {
  it("takes one lease and one settle for a command's start and wait, and Changes shows what it wrote", async () => {
    const projectId = "prj_00000000-0000-4000-8000-000000002850";
    const threadId = "thr_00000000-0000-4000-8000-000000002850" as ThreadId;
    await seed(projectId, threadId);
    const shell = await harness(threadId);
    // The first command also syncs Changes and resolves the environment.
    await shell.run("true", async () => ({ output: "", exitCode: 0 }));
    await shell.settled();

    shell.counter.reset();
    shell.captureCounter.reset();
    const before = await shell.repository.read(threadId);
    const refreshesBefore = shell.refreshes();
    let leasesWhileWriting: number | null | undefined;
    const result = await shell.run("build", async (files) => {
      // The background command writes after its start returned.
      await pause(30);
      leasesWhileWriting = await leasesOf(threadId);
      files.set("out.txt", "built");
      return { output: "built\n", exitCode: 0 };
    });
    expect(result.content[0]).toMatchObject({
      text: "<output>built\n</output>\n<exitCode>0</exitCode>",
    });
    await shell.settled();
    const after = await shell.repository.read(threadId);
    const command = summarizeD1Calls(shell.counter.calls);
    const capture = summarizeD1Calls(shell.captureCounter.calls);
    const measured = {
      leases:
        (after?.mutationGeneration ?? 0) - (before?.mutationGeneration ?? 0),
      refreshes: shell.refreshes() - refreshesBefore,
      command: {
        statements: command.statements,
        roundTrips: command.roundTrips,
        rowsRead: rowsRead(shell.counter.calls),
      },
      capture: {
        statements: capture.statements,
        roundTrips: capture.roundTrips,
        rowsRead: rowsRead(shell.captureCounter.calls),
      },
    };
    console.info("one shell_command", JSON.stringify(measured));
    expect(shell.execs.slice(-2)).toEqual(["start", "wait"]);

    // The lease covered the background command's write.
    expect(leasesWhileWriting).toBe(1);
    // Changes ends on what the command wrote, with nothing left dirty.
    expect(after).toMatchObject({
      activeMutations: 0,
      latestCaptureGeneration: after?.mutationGeneration,
    });
    expect(after?.dirtySince).toBeUndefined();
    expect(shell.published.get(after?.latestFingerprint ?? "")).toBe(
      JSON.stringify([["out.txt", "built"]]),
    );

    // Recorded on 2026-12-02; each can fall, none may rise.
    expect(measured.leases).toBe(1);
    expect(measured.refreshes).toBe(1);
    // Before, each of the two commands took its own lease and settle: 2
    // leases, 2 refreshes, 26 statements in 4 round trips reading 42 rows,
    // and 13 statements in 5 round trips for the two captures.
    expect(measured.command.roundTrips).toBeLessThanOrEqual(3);
    // Then 16 statements reading 29 rows, and 7 for the capture, until the
    // Changes batches stopped re-reading the source and deleting expired
    // leases, and upserted the state row.
    expect(measured.command.statements).toBeLessThanOrEqual(11);
    expect(measured.command.rowsRead).toBeLessThanOrEqual(26);
    expect(measured.capture.roundTrips).toBeLessThanOrEqual(3);
    expect(measured.capture.statements).toBeLessThanOrEqual(5);
  });

  it("refuses the wait of an archived Thread, and releases the start's lease", async () => {
    const projectId = "prj_00000000-0000-4000-8000-000000002851";
    const threadId = "thr_00000000-0000-4000-8000-000000002851" as ThreadId;
    await seed(projectId, threadId);
    const shell = await harness(threadId);
    await shell.run("true", async () => ({ output: "", exitCode: 0 }));
    await shell.settled();

    const result = await shell.run("archive", async (files) => {
      await env.DB.prepare(
        "UPDATE threads SET lifecycle_state = 'archived' WHERE id = ?",
      )
        .bind(threadId)
        .run();
      files.set("late.txt", "late");
      return { output: "", exitCode: 0 };
    });
    // The wait never reached the Orb; the agent hears the command may
    // still run.
    expect(shell.execs.slice(-1)).toEqual(["start"]);
    expect(result.details).toMatchObject({ running: true });
    await shell.settled();
    expect(await leasesOf(threadId)).toBe(0);
    expect(await shell.repository.read(threadId)).toMatchObject({
      activeMutations: 0,
    });
  });

  it("releases the lease of a call stopped while it waits", async () => {
    const projectId = "prj_00000000-0000-4000-8000-000000002852";
    const threadId = "thr_00000000-0000-4000-8000-000000002852" as ThreadId;
    await seed(projectId, threadId);
    const shell = await harness(threadId);
    await shell.run("true", async () => ({ output: "", exitCode: 0 }));
    await shell.settled();

    const before = await shell.repository.read(threadId);
    const execs = shell.execs.length;
    const turn = new AbortController();
    const call = shell.run(
      "serve",
      async (files, stopped) => {
        files.set("server.log", "listening");
        await new Promise((resolve) =>
          stopped.addEventListener("abort", resolve, { once: true }),
        );
        throw new Error("terminated");
      },
      { timeoutMs: 60_000, signal: turn.signal },
    );
    await vi.waitFor(() =>
      expect(shell.execs.slice(execs)).toEqual(["start", "wait"]),
    );
    expect(await leasesOf(threadId)).toBe(1);
    turn.abort(new Error("Stopped."));
    await expect(call).rejects.toThrow("Stopped with the turn.");
    await shell.settled();
    expect(shell.execs.slice(-3)).toEqual(["start", "wait", "stop"]);
    const after = await shell.repository.read(threadId);
    expect(await leasesOf(threadId)).toBe(0);
    expect(after).toMatchObject({
      activeMutations: 0,
      latestCaptureGeneration: after?.mutationGeneration,
    });
    expect(after?.dirtySince).toBeUndefined();
    expect(shell.published.get(after?.latestFingerprint ?? "")).toBe(
      JSON.stringify([["server.log", "listening"]]),
    );
    // The start, the wait, and the stop shared the call's one lease.
    expect(
      (after?.mutationGeneration ?? 0) - (before?.mutationGeneration ?? 0),
    ).toBe(1);
  });
});
