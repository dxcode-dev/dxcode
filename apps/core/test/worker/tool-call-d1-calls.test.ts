import { env } from "cloudflare:test";
import { ProjectRepository, type ThreadId, ThreadRepository } from "@dx/domain";
import type { Sandbox, SandboxFactory } from "@flue/runtime";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeRun } from "../../src/claude-code/workspace-run.js";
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
import { createFileTools } from "../../src/plugins/execution/files/tools.js";
import { createShellTools } from "../../src/plugins/execution/shell/tools.js";
import { resolveExecutionEnvironment } from "../../src/settings/environment-variables/execution.js";
import { withExecutionEnvironment } from "../../src/settings/environment-variables/sandbox.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { publishThreadChangesResidentCandidate } from "../../src/thread-changes/resident-publisher.js";
import { countD1Calls, type D1Call } from "./d1-call-counter.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/*
 * Where an agent's tool call spends D1 (L8 in
 * wiki/research/d1-query-cost-2026-12.md). In production after
 * v0.2.229, each tool call ran the environment revision read 8.0 times, took
 * 3.5 Changes mutation leases, and read thread_changes_state 10.1 times.
 *
 * Each tool the agent's workspace mounts (executionWorkspaceTools: the shell
 * and file tools; Flue's own read, write, and edit are not mounted) runs
 * here once, through the sandbox decorators activation composes
 * (`withCommandActivity` over `withThreadChanges` over
 * `withExecutionEnvironment`) on real D1. So does one Claude Code tool call,
 * whose run reads and writes the same decorated sandbox, and a minute of a
 * Claude Code run that polls while Claude works. A stand-in Orb runs the
 * shell tool's scripts and holds files; a stand-in dxd publishes a capture
 * through Core's resident publisher on each Changes refresh, as production
 * does.
 *
 * Each call is counted from its start until everything it left running has
 * settled (the lease's release, the refresh, the capture), after the
 * model's turn between calls: the clock moves 10 s before each agent tool
 * call, past the environment memo (5 s) and the authorization's revision
 * hand-off (2 s). Claude Code's calls arrive while its run is polled every
 * 250 ms.
 *
 * Counts can fall but not rise. DX_RECORD_D1_CALLS=<name> writes them to
 * artifacts/tool-call-d1-calls/<name>.json:
 *
 *   DX_RECORD_D1_CALLS=after pnpm exec vitest run \
 *     --config vitest.worker.config.ts test/worker/tool-call-d1-calls.test.ts -u
 *
 * Left out: `withSourceRuntimeAdmission` (no D1 call for an agent command),
 * the Orb start's own authorization and environment read (once a turn), and
 * the Thread's terminal Durable Object, whose revision read on wake runs
 * only when the object starts again with a live daemon socket.
 */

declare const __DX_RECORD_D1_CALLS__: string;

muteSpanLogRecords();

const REPO = "/home/user/workspace/repo";
const CLAUDE_STATE = "/home/user/.local/state/dx-claude-code";
/** A model call between two agent tool calls. */
const MODEL_TURN_MS = 10_000;
/** Claude Code's run is read this often while Claude works. */
const CLAUDE_POLL_MS = 250;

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

/** The statements production's query analytics named, by their text. */
const KINDS = {
  revision: (sql: string) => sql.includes("participating_scope"),
  lifecycle: (sql: string) => sql.startsWith("SELECT lifecycle_state"),
  mutationLease: (sql: string) =>
    sql.startsWith("INSERT INTO thread_changes_mutation_lease"),
  captureLease: (sql: string) =>
    sql.startsWith("INSERT INTO thread_changes_capture_lease"),
  changesStateRead: (sql: string) =>
    sql.startsWith("SELECT state.*") &&
    sql.includes("FROM thread_changes_state AS state"),
} as const;

const tally = (calls: ReadonlyArray<D1Call>) => {
  const count = (kind: keyof typeof KINDS) =>
    calls.reduce(
      (sum, call) => sum + call.sql.filter((sql) => KINDS[kind](sql)).length,
      0,
    );
  return {
    revisionReads: count("revision"),
    // A revision read in no authorization batch: an environment check that
    // found no fresh revision to reuse.
    revisionReadsOutsideAuthorization: calls.reduce(
      (sum, call) =>
        call.sql.some(KINDS.lifecycle)
          ? sum
          : sum + call.sql.filter(KINDS.revision).length,
      0,
    ),
    lifecycleReads: count("lifecycle"),
    mutationLeases: count("mutationLease"),
    captureLeases: count("captureLease"),
    changesStateReads: count("changesStateRead"),
    statements: calls.reduce((sum, call) => sum + call.sql.length, 0),
    roundTrips: calls.length,
  };
};
type Tally = ReturnType<typeof tally>;

const seed = async (projectId: string, threadId: ThreadId) => {
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(
        project(projectId, "owner-a", "Tool call counts"),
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
    "SELECT count(*) AS count FROM thread_changes_mutation_lease WHERE thread_id = ? AND expires_at > ?",
  )
    .bind(threadId, Date.now())
    .first<number>("count");

/** What an agent command does on the stand-in Orb, given its files. */
type Program = (
  files: Map<string, string>,
  stopped: AbortSignal,
) => Promise<{ readonly output: string; readonly exitCode: number }>;

/**
 * A Thread's sandbox as the agent's tools and Claude Code get it, over a
 * stand-in Orb and a stand-in dxd whose Changes refresh publishes a capture
 * of the repository's files.
 */
const harness = async (threadId: ThreadId) => {
  const counter = countD1Calls(env.DB);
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
      done: Promise<void>;
      readonly stop: AbortController;
      output: string;
      exitCode?: number;
    }
  >();
  const starts = new Map<string, number>();
  let nextPid = 5100;
  let inFlight = 0;
  const missing = (path: string) =>
    Object.assign(new Error(`No such file: ${path}`), { code: "ENOENT" });
  const children = (path: string) => {
    const prefix = `${path.replace(/\/$/, "")}/`;
    return [
      ...new Set(
        [...files.keys()]
          .filter((key) => key.startsWith(prefix))
          .map((key) => key.slice(prefix.length).split("/")[0] ?? ""),
      ),
    ];
  };
  const tracked =
    <A extends unknown[], R>(operation: (...args: A) => Promise<R>) =>
    async (...args: A) => {
      inFlight += 1;
      try {
        return await operation(...args);
      } finally {
        inFlight -= 1;
      }
    };

  const exec = async (
    command: string,
    options?: { readonly signal?: AbortSignal },
  ) => {
    if (command.includes("nohup setsid bash")) {
      const state = /state="\$root\/(start\.[0-9a-f-]+)"/.exec(command)?.[1];
      const program = [...programs].find(([text]) =>
        command.includes(quote(quote(text)).slice(1, -1)),
      );
      if (state === undefined || program === undefined)
        return { stdout: "", stderr: "unknown start", exitCode: 1 };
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
      const state = /state="\$root\/(start\.[0-9a-f-]+)"/.exec(command)?.[1];
      const pid = state === undefined ? undefined : starts.get(state);
      const entry = pid === undefined ? undefined : running.get(pid);
      entry?.stop.abort();
      await entry?.done;
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    const pid = Number(/^pid=(\d+)$/m.exec(command)?.[1]);
    const entry = running.get(pid);
    if (entry === undefined) return { stdout: "", stderr: "", exitCode: 0 };
    if (command.includes('kill -TERM -- "-$pid"')) {
      entry.stop.abort();
      await entry.done;
      entry.exitCode ??= 137;
    }
    const wait = Number(
      /deadline=\$\(\( \$\(now_ms\) \+ (\d+) \)\)/.exec(command)?.[1],
    );
    const signal = options?.signal;
    await Promise.race([
      entry.done,
      pause(Math.min(wait, 100)),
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
  };
  const orb: Sandbox = {
    cwd: REPO,
    resolvePath: (path) => path,
    exec: tracked(exec),
    readFile: tracked(async (path: string) => {
      const file = files.get(path);
      if (file === undefined) throw missing(path);
      return file;
    }),
    readFileBuffer: tracked(async (path: string) => {
      const file = files.get(path);
      if (file === undefined) throw missing(path);
      return new TextEncoder().encode(file);
    }),
    readdir: tracked(async (path: string) => children(path)),
    stat: tracked(async (path: string) => ({
      isFile: files.has(path),
      isDirectory: !files.has(path),
      isSymbolicLink: false,
      size: files.get(path)?.length ?? 0,
      mtime: new Date(),
    })),
    exists: tracked(
      async (path: string) => files.has(path) || children(path).length > 0,
    ),
    writeFile: tracked(async (path: string, content: string | Uint8Array) => {
      files.set(
        path,
        typeof content === "string"
          ? content
          : new TextDecoder().decode(content),
      );
    }),
    mkdir: tracked(async () => {}),
    rm: tracked(async (path: string) => {
      files.delete(path);
    }),
  };

  // dxd: each refresh captures the repository's files and sends Core its
  // candidate, through the same counted D1.
  const published = new Map<string, string>();
  const capturing = new Set<Promise<unknown>>();
  const residentRefresh = async (refresh: DxdChangesRefresh) => {
    const repository = [...files]
      .filter(([path]) => path.startsWith(`${REPO}/`))
      .sort(([a], [b]) => a.localeCompare(b));
    const snapshot = JSON.stringify(repository);
    const capture = (async () => {
      const fingerprint = await sha256(snapshot);
      published.set(fingerprint, snapshot);
      for (let attempt = 0; ; attempt += 1) {
        const outcome = await publishThreadChangesResidentCandidate({
          db: counter.db,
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
                            additions: repository.length,
                            deletions: 0,
                            files: repository.length,
                          },
                          files: repository.map(([path, content]) => ({
                            path: path.slice(REPO.length + 1),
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
  let opened: Sandbox | undefined;
  const tools = new Map<string, ReturnType<typeof createShellTools>[number]>();
  /** Opens the sandbox as a turn does: Changes syncs once. */
  const open = async () => {
    opened = await withCommandActivity(
      changed,
      () =>
        ({
          runCommand: (_timeoutMs: number, run: () => Promise<unknown>) =>
            run(),
        }) as unknown as WorkspaceActivity,
      60_000,
      authorizeCommandWithChangesLease(counter.db, threadId),
    ).createSandbox({ id: threadId });
    // The tools activation mounts (executionWorkspaceTools), by name.
    for (const tool of [
      ...createShellTools(opened),
      ...createFileTools(opened),
    ])
      tools.set(tool.name, tool);
    return opened;
  };

  /** Everything the Durable Object keeps alive after a result. */
  const settled = async () => {
    let quiet = 0;
    while (quiet < 3) {
      await pause(5);
      const pending = [...settlements, ...capturing];
      settlements.length = 0;
      if (
        inFlight > 0 ||
        counter.calls.some((call) => Number.isNaN(call.endedAt)) ||
        pending.length > 0 ||
        (await leasesOf(threadId)) !== 0
      ) {
        quiet = 0;
        await Promise.all(pending);
        continue;
      }
      quiet += 1;
    }
  };
  const call = async (name: string, input: Record<string, unknown>) => {
    const tool = tools.get(name);
    if (tool === undefined) throw new Error(`Expected ${name}.`);
    return tool.execute(`call-${crypto.randomUUID()}`, input as never);
  };
  return {
    counter,
    files,
    programs,
    published,
    open,
    settled,
    call,
    /** One measured unit of work, from its start until it settles. */
    measure: async (work: () => Promise<unknown>) => {
      await settled();
      counter.reset();
      await work();
      await settled();
      return tally(counter.calls);
    },
  };
};

const results: Record<string, Tally> = {};

/**
 * Recorded on 2026-12-04; each can fall, none may rise. In order: revision
 * reads (of them, outside an authorization), authorizations, mutation
 * leases, capture leases, thread_changes_state reads, statements, round
 * trips. The fix L8 names aims at one revision read and at most one
 * mutation lease per tool call.
 */
const pinned = (
  revisionReads: number,
  revisionReadsOutsideAuthorization: number,
  lifecycleReads: number,
  mutationLeases: number,
  captureLeases: number,
  changesStateReads: number,
  statements: number,
  roundTrips: number,
): Tally => ({
  revisionReads,
  revisionReadsOutsideAuthorization,
  lifecycleReads,
  mutationLeases,
  captureLeases,
  changesStateReads,
  statements,
  roundTrips,
});
const PINNED: Record<string, Tally> = {
  "sandbox opened, then the turn's first shell_command": pinned(
    3,
    1,
    2,
    2,
    2,
    6,
    31,
    11,
  ),
  "shell_command that writes a file": pinned(2, 0, 2, 1, 1, 3, 14, 6),
  "shell_command that only reads": pinned(2, 0, 2, 1, 1, 3, 14, 6),
  "shell_command left running": pinned(2, 0, 2, 1, 1, 3, 14, 6),
  shell_command_status: pinned(2, 1, 1, 1, 1, 3, 13, 6),
  shell_command_kill: pinned(2, 1, 1, 1, 1, 3, 13, 6),
  create_file: pinned(2, 0, 2, 1, 1, 3, 14, 6),
  edit_file: pinned(2, 1, 1, 1, 1, 3, 13, 6),
  "Claude Code Read": pinned(0, 0, 0, 0, 0, 0, 0, 0),
  "Claude Code Bash": pinned(1, 0, 1, 1, 1, 3, 12, 5),
  "Claude Code Bash, gated and observed by a plugin": pinned(
    3,
    0,
    3,
    3,
    4,
    10,
    38,
    15,
  ),
  "Claude Code Read, gated and observed by a plugin": pinned(
    2,
    0,
    2,
    2,
    2,
    6,
    24,
    10,
  ),
  "Claude Code run, one minute of polling": pinned(12, 10, 2, 2, 2, 6, 34, 20),
};

const pin = (name: string, measured: Tally) => {
  results[name] = measured;
  const limit = PINNED[name];
  if (limit === undefined) throw new Error(`No pinned counts for ${name}.`);
  for (const key of Object.keys(limit) as Array<keyof Tally>)
    expect(measured[key], `${name}: ${key}`).toBeLessThanOrEqual(limit[key]);
};

afterEach(() => {
  vi.useRealTimers();
});

describe("D1 per tool call, by tool, in workerd with real D1", () => {
  it("counts each agent workspace tool once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const projectId = "prj_00000000-0000-4000-8000-000000000180";
    const threadId = "thr_00000000-0000-4000-8000-000000000180" as ThreadId;
    await seed(projectId, threadId);
    const h = await harness(threadId);
    const next = () => vi.setSystemTime(Date.now() + MODEL_TURN_MS);
    const shell = (command: string, program: Program, timeoutMs?: number) => {
      h.programs.set(command, program);
      return h.call("shell_command", {
        command,
        ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
      });
    };

    // Once a turn: the sandbox opens (Changes syncs, the environment
    // resolves), and the first call runs.
    pin(
      "sandbox opened, then the turn's first shell_command",
      await h.measure(async () => {
        await h.open();
        await shell("true", async () => ({ output: "", exitCode: 0 }));
      }),
    );

    next();
    pin(
      "shell_command that writes a file",
      await h.measure(async () => {
        const result = await shell("build", async (files) => {
          await pause(20);
          files.set(`${REPO}/out.txt`, "built");
          return { output: "built\n", exitCode: 0 };
        });
        expect(result.content[0]).toMatchObject({
          text: "<output>built\n</output>\n<exitCode>0</exitCode>",
        });
      }),
    );
    expect(h.published.size).toBeGreaterThan(0);

    next();
    pin(
      "shell_command that only reads",
      await h.measure(() =>
        shell("cat out.txt", async (files) => ({
          output: files.get(`${REPO}/out.txt`) ?? "",
          exitCode: 0,
        })),
      ),
    );

    // A command left running: the call returns its pid.
    let finish = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    next();
    let pid = 0;
    pin(
      "shell_command left running",
      await h.measure(async () => {
        const result = await shell(
          "serve",
          async () => {
            await finished;
            return { output: "served\n", exitCode: 0 };
          },
          0,
        );
        expect(result.details).toMatchObject({ running: true });
        pid = (result.details as { pid: number }).pid;
      }),
    );

    next();
    pin(
      "shell_command_status",
      await h.measure(async () => {
        finish();
        const result = await h.call("shell_command_status", { pid });
        expect(result.details).toMatchObject({ running: false, exitCode: 0 });
      }),
    );

    next();
    await shell(
      "watch",
      (_files, stopped) => {
        return new Promise((_, reject) =>
          stopped.addEventListener("abort", () => reject(new Error("killed")), {
            once: true,
          }),
        );
      },
      0,
    ).then((result) => {
      pid = (result.details as { pid: number }).pid;
    });
    await h.settled();
    next();
    pin(
      "shell_command_kill",
      await h.measure(async () => {
        const result = await h.call("shell_command_kill", { pid });
        expect(result.details).toMatchObject({ running: false });
      }),
    );

    next();
    pin(
      "create_file",
      await h.measure(() =>
        h.call("create_file", {
          path: `${REPO}/docs/notes.md`,
          content: "first\n",
        }),
      ),
    );
    expect(h.files.get(`${REPO}/docs/notes.md`)).toBe("first\n");

    next();
    pin(
      "edit_file",
      await h.measure(() =>
        h.call("edit_file", {
          path: `${REPO}/docs/notes.md`,
          old_str: "first",
          new_str: "second",
        }),
      ),
    );
    expect(h.files.get(`${REPO}/docs/notes.md`)).toBe("second\n");
  });

  it("counts one Claude Code tool call, and a minute of its run's polling", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const projectId = "prj_00000000-0000-4000-8000-000000000181";
    const threadId = "thr_00000000-0000-4000-8000-000000000181" as ThreadId;
    await seed(projectId, threadId);
    const h = await harness(threadId);
    const sandbox = await h.open();
    // The turn already opened the sandbox and ran a command.
    h.programs.set("true", async () => ({ output: "", exitCode: 0 }));
    await h.call("shell_command", { command: "true" });
    await h.settled();

    const key = "t1-l8.0";
    const dir = `${CLAUDE_STATE}/runs/${key}`;
    const chunk = `${dir}/c000000`;
    const beat = () =>
      h.files.set(`${dir}/alive`, `${Math.floor(Date.now() / 1000)}\n`);
    h.files.set(`${dir}/pid`, "4242\n");
    beat();
    h.files.set(
      chunk,
      `${JSON.stringify({ type: "system", subtype: "init", session_id: "session-l8" })}\n`,
    );
    // A Thread with a plugin that gates and observes Claude's tool calls.
    const run = new ClaudeCodeRun(
      key,
      sandbox,
      0,
      undefined,
      () => async () => ({ decision: "allow" }),
      () => async () => ({ replace: false }),
    );
    await run.poll();
    await h.settled();

    const print = (lines: ReadonlyArray<unknown>) =>
      h.files.set(
        chunk,
        `${h.files.get(chunk) ?? ""}${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
      );
    /** The bridge asks dx's plugins before Claude runs the call. */
    const asked = (id: string, name: string, input: unknown) =>
      print([
        {
          type: "dx_hook",
          tool_use_id: id,
          tool_name: name,
          tool_input: input,
        },
      ]);
    /** Claude ran the call; a gated call also asks about its result. */
    const ran = (id: string, name: string, input: unknown, gated: boolean) =>
      print([
        {
          type: "user",
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
          },
        },
        ...(gated
          ? [
              {
                type: "dx_hook_result",
                tool_use_id: id,
                tool_name: name,
                tool_input: input,
                tool_response: { stdout: "ok" },
              },
            ]
          : []),
      ]);
    /** What the mirror tool does (claude-code/tools.ts): wait, then sync. */
    const mirror = async (id: string, mutating: boolean) => {
      await run.waitFor(() => run.stream.toolResults.has(id));
      if (mutating) await run.syncChanges();
    };
    const answered = (path: string) =>
      vi.waitFor(() => expect(h.files.has(path)).toBe(true));

    vi.setSystemTime(Date.now() + CLAUDE_POLL_MS);
    pin(
      "Claude Code Read",
      await h.measure(async () => {
        ran("toolu_l8read", "Read", { file_path: "a.ts" }, false);
        await mirror("toolu_l8read", false);
      }),
    );

    vi.setSystemTime(Date.now() + CLAUDE_POLL_MS);
    pin(
      "Claude Code Bash",
      await h.measure(async () => {
        ran("toolu_l8bash", "Bash", { command: "ls" }, false);
        await mirror("toolu_l8bash", true);
      }),
    );

    vi.setSystemTime(Date.now() + CLAUDE_POLL_MS);
    pin(
      "Claude Code Bash, gated and observed by a plugin",
      await h.measure(async () => {
        const input = { command: "ls" };
        asked("toolu_l8gated", "Bash", input);
        await run.poll();
        await answered(`${CLAUDE_STATE}/mcp/hooks/toolu_l8gated.json`);
        await h.settled();
        vi.setSystemTime(Date.now() + CLAUDE_POLL_MS);
        ran("toolu_l8gated", "Bash", input, true);
        await mirror("toolu_l8gated", true);
        await answered(`${CLAUDE_STATE}/mcp/hooks/toolu_l8gated.result.json`);
      }),
    );

    vi.setSystemTime(Date.now() + CLAUDE_POLL_MS);
    pin(
      "Claude Code Read, gated and observed by a plugin",
      await h.measure(async () => {
        const input = { file_path: "a.ts" };
        asked("toolu_l8gatedread", "Read", input);
        await run.poll();
        await answered(`${CLAUDE_STATE}/mcp/hooks/toolu_l8gatedread.json`);
        await h.settled();
        vi.setSystemTime(Date.now() + CLAUDE_POLL_MS);
        ran("toolu_l8gatedread", "Read", input, true);
        await mirror("toolu_l8gatedread", false);
        await answered(
          `${CLAUDE_STATE}/mcp/hooks/toolu_l8gatedread.result.json`,
        );
      }),
    );

    // Claude works on one call for a minute: dx reads its run every 250 ms.
    pin(
      "Claude Code run, one minute of polling",
      await h.measure(async () => {
        for (let poll = 0; poll < 60_000 / CLAUDE_POLL_MS; poll += 1) {
          vi.setSystemTime(Date.now() + CLAUDE_POLL_MS);
          if (poll % 20 === 0) beat();
          await run.poll();
        }
      }),
    );
    expect(run.exited).toBe(false);
  });
});

describe("Recording", () => {
  it("records the counts when asked", async () => {
    if (__DX_RECORD_D1_CALLS__ === "") return;
    await expect(
      `${JSON.stringify(
        {
          source:
            "apps/core/test/worker/tool-call-d1-calls.test.ts (local workerd, real D1)",
          notes: [
            "One tool call of each kind, through withCommandActivity over withThreadChanges over withExecutionEnvironment, counted from its start until its lease, refresh, and capture settled.",
            "The clock moves 10 s (a model call) before each agent tool call, and 250 ms (one poll) before each Claude Code call.",
            "revisionReads: statements reading the environment revision (participating_scope); revisionReadsOutsideAuthorization: those not batched with an authorization.",
            "lifecycleReads: authorizations (SELECT lifecycle_state … FROM threads).",
            "mutationLeases / captureLeases: INSERT INTO thread_changes_mutation_lease / thread_changes_capture_lease.",
            "changesStateReads: SELECT state.* … FROM thread_changes_state.",
            "Claude Code calls run with the run already polling; the gated call has a plugin answering PreToolUse and PostToolUse.",
          ],
          perToolCall: results,
        },
        null,
        2,
      )}\n`,
    ).toMatchFileSnapshot(
      `../../../../artifacts/tool-call-d1-calls/${__DX_RECORD_D1_CALLS__}.json`,
    );
  });
});
